import { afterEach, beforeAll, expect, test } from "bun:test";
import path from "node:path";

import { tempHome } from "./fake-driver.ts";
import {
  ALIAS,
  calls,
  cut,
  eventually,
  forwards,
  Laptop,
  machine,
  type Machine,
  noSshSurvives,
  setNetwork,
  setupSsh,
  sshPath,
  startRemote,
  stopAll,
} from "./two-machines.ts";

const ROOT = path.join(import.meta.dir, "..");

beforeAll(setupSsh);

afterEach(stopAll);

test("a remote session runs with its starter's permissions and reports each turn asked for, once", async () => {
  const home = await machine();
  const laptop = new Laptop({ permissions: "auto" });
  const { id: parent, self } = await laptop.session();
  const before = calls().length;
  const { api, id } = await startRemote(laptop, home, self, "FAST first job");
  expect(home.agents.world.opened.at(-1)).toMatchObject({
    cwd: home.checkout,
    permissions: "auto",
  });
  expect((await home.pan.detail(id)).session.parentId).toBeNull();
  const first = await laptop.updated(parent, 1);
  expect(first).toContain(`## ${ALIAS}/${id} (codex, idle)\ncodex heard: FAST first job`);

  await home.pan.send({ ids: [id], text: "FAST from someone there" });
  await laptop.updated(parent, 1);
  await api.send({ ids: [id], text: "PERMIT second" });
  expect(await laptop.updated(parent, 2)).toContain("waiting on user prompt: Bash: rm -rf build");
  await home.pan.answer({ sessionId: id, promptId: "p1", optionId: "allow" });
  expect(await laptop.updated(parent, 3)).toContain("codex heard: PERMIT second (allow)");

  await api.send({ ids: [id], text: "CRASH" });
  expect(await laptop.updated(parent, 4)).toContain("error: crashed");
  expect(calls()).toHaveLength(before + 2);
}, 30_000);

test("a failed send names only the sessions it failed for; the others still report", async () => {
  const home = await machine();
  const laptop = new Laptop();
  const { id: parent, self } = await laptop.session();
  const a = await startRemote(laptop, home, self, "FAST a");
  const b = await startRemote(laptop, home, self, "FAST b");
  await eventually(() => laptop.updates(parent).join("\n").includes("FAST b"), "both results");
  const known = laptop.updates(parent).length;
  home.agents.world.failNextSend.add(a.id);
  await expect(a.api.send({ ids: [a.id, b.id], text: "FAST more" })).rejects.toThrow(
    new RegExp(`^${a.id}: send failed$`, "u"),
  );
  expect(await laptop.updated(parent, known + 1)).toContain(`${ALIAS}/${b.id}`);
}, 30_000);

test("a remote worker woken by its own worker reports its final answer too", async () => {
  const home = await machine();
  const laptop = new Laptop();
  const { id: parent, self } = await laptop.session();
  const { id } = await startRemote(laptop, home, self, "FAST middle");
  await laptop.updated(parent, 1);
  await home.pan.start({
    agents: [{ profile: "claude" }],
    cwd: home.checkout,
    text: "FAST leaf",
    parentId: id,
  });
  expect(await laptop.updated(parent, 2)).toContain("codex heard: [pan] worker update:");
}, 30_000);

test("an update queued for a busy parent shows the state at delivery, without prompts answered by then", async () => {
  const home = await machine();
  const laptop = new Laptop();
  const { id: parent, self } = await laptop.session();
  const { api, id } = await startRemote(laptop, home, self, "FAST warm up");
  await laptop.updated(parent, 1);
  await api.send({ ids: [id], text: "PERMIT_SLOW ask" });
  while ((await home.pan.pending()).length === 0) await Bun.sleep(2);
  await Bun.sleep(20);
  await home.pan.answer({ sessionId: id, promptId: "p1", optionId: "allow" });
  const answered = await laptop.updated(parent, 2);
  expect(answered).toContain("PERMIT_SLOW ask (allow)");
  expect(answered).not.toContain("waiting on user prompt");

  await eventually(async () => {
    const { session } = await laptop.pan.detail(parent);
    return session.state === "idle";
  }, "the parent to finish");
  await laptop.pan.send({ ids: [parent], text: "SLOW busy" });
  await api.send({ ids: [id], text: "FAST quick" });
  await Bun.sleep(100);
  await api.send({ ids: [id], text: "SLOW next" });
  await eventually(() => laptop.updates(parent).length === 3, "the queued update");
  expect(laptop.updates(parent)[2]).toContain("(codex, running)\ncodex heard: FAST quick");
  expect(await laptop.updated(parent, 4)).toContain("(codex, idle)\ncodex heard: SLOW next");
}, 30_000);

test("a dropped connection loses no result and sends none twice; a restarted pan says the turn was cut", async () => {
  const home = await machine();
  const laptop = new Laptop();
  const { id: parent, self } = await laptop.session();
  const { api, id } = await startRemote(laptop, home, self, "FAST before");
  await laptop.updated(parent, 1);
  await api.send({ ids: [id], text: "SLOW during" });
  await cut();
  await eventually(
    async () => (await home.pan.detail(id)).session.state === "idle",
    "the turn to end",
  );
  await expect(api.send({ ids: [id], text: "x" })).rejects.toThrow("not sent");
  await setNetwork({ down: false });
  expect(await laptop.updated(parent, 2)).toContain("codex heard: SLOW during");

  await api.send({ ids: [id], text: "PERMIT cut short" });
  await laptop.updated(parent, 3);
  await home.stop();
  await home.start();
  expect(await laptop.updated(parent, 4)).toContain(
    `## ${ALIAS}/${id} (codex, closed)\nerror: session process exited`,
  );
}, 30_000);

test("a permanent disconnect tells the parent, and the next call dials again", async () => {
  const home = await machine();
  const laptop = new Laptop();
  const { id: parent, self } = await laptop.session();
  const first = await laptop.peers.api(ALIAS, self);
  await first.start({ agents: [{ profile: "work" }], cwd: home.checkout, text: "PERMIT waiting" });
  await laptop.updated(parent, 1);
  await home.stop();
  await home.start(99);
  const lost = await laptop.updated(parent, 2);
  expect(lost).toContain("(work, error)\nerror: connection lost");
  expect(lost).toContain("incompatible protocol");
  await expect(laptop.peers.api(ALIAS, self)).rejects.toThrow("incompatible protocol");
  await home.stop();
  await home.start();
  const api = await laptop.peers.api(ALIAS, self);
  expect(await api.sessions()).toHaveLength(1);
}, 30_000);

test("an idle connection that drops isn't redialed until the next call", async () => {
  await machine();
  const laptop = new Laptop();
  const { self } = await laptop.session();
  await laptop.peers.api(ALIAS, self);
  const dialed = calls().length;
  process.kill(forwards().at(-1)!.pid, "SIGKILL");
  await Bun.sleep(400);
  expect(calls()).toHaveLength(dialed);
  expect(await (await laptop.peers.api(ALIAS, self)).sessions()).toEqual([]);
}, 30_000);

test("wait returns the result instead of an update; a timeout, a message and an interrupt leave it owed", async () => {
  const home = await machine();
  const laptop = new Laptop();
  const { id: parent, self } = await laptop.session();
  const { api, id } = await startRemote(laptop, home, self, "SLOW one");
  const wait = async (timeoutSec: number, signal?: AbortSignal) =>
    api.wait({ ids: [id], timeoutSec }, signal);
  const done = await wait(5);
  expect(done).toMatchObject({
    timedOut: false,
    entries: [{ id, reply: "codex heard: SLOW one" }],
  });
  await Bun.sleep(150);
  expect(laptop.updates(parent)).toEqual([]);

  await api.send({ ids: [id], text: "SLOW two" });
  expect(await wait(0.05)).toMatchObject({ timedOut: true, entries: [{ state: "running" }] });
  expect(await laptop.updated(parent, 1)).toContain("codex heard: SLOW two");

  await laptop.pan.send({ ids: [parent], text: "PERMIT parent" });
  await api.send({ ids: [id], text: "SLOW three" });
  const woken = wait(5);
  await Bun.sleep(50);
  await laptop.pan.send({ ids: [parent], text: "FAST news", delivery: "queue" });
  expect(await woken).toMatchObject({ interrupted: true, entries: [{ id, state: "running" }] });

  const gone = new AbortController();
  const aborted = wait(5, gone.signal);
  gone.abort(new Error("stream gone"));
  await expect(aborted).rejects.toThrow("stream gone");

  const stopped = wait(5);
  stopped.catch(() => {});
  await Bun.sleep(20);
  await laptop.pan.interrupt(parent);
  await expect(stopped).rejects.toThrow("cancelled with the asking turn");
  expect(await laptop.updated(parent, 2)).toContain("codex heard: SLOW three");

  await laptop.pan.send({ ids: [parent], text: "SLOW busy" });
  await api.send({ ids: [id], text: "FAST queued" });
  await Bun.sleep(50);
  expect(await wait(5)).toMatchObject({ entries: [{ reply: "codex heard: FAST queued" }] });
  await Bun.sleep(450);
  expect(laptop.updates(parent)).toHaveLength(2);
}, 30_000);

test("releasing a remote session drops what it owed; released there, it reports", async () => {
  const home = await machine();
  const laptop = new Laptop();
  const { id: parent, self } = await laptop.session();
  const { api, id } = await startRemote(laptop, home, self, "PERMIT one");
  await laptop.updated(parent, 1);
  await api.release(id);
  await Bun.sleep(200);
  expect(laptop.updates(parent)).toHaveLength(1);
  await expect(api.release(id)).rejects.toThrow("not attached");

  await laptop.pan.send({ ids: [parent], text: "SLOW busy" });
  await api.send({ ids: [id], text: "FAST queued" });
  await Bun.sleep(100);
  await api.release(id);
  await Bun.sleep(500);
  expect(laptop.updates(parent)).toHaveLength(1);

  await api.send({ ids: [id], text: "PERMIT again" });
  await laptop.updated(parent, 2);
  await home.pan.release(id);
  expect(await laptop.updated(parent, 3)).toContain("(codex, closed)");
}, 30_000);

test("a session here that awaits remote work still owes its own parent", async () => {
  const home = await machine();
  const laptop = new Laptop();
  const { id: top } = await laptop.session("FAST top");
  const { id: middle, self } = await laptop.session("FAST middle", top);
  await laptop.updated(top, 1);
  await startRemote(laptop, home, self, "SLOW leaf");
  await laptop.pan.send({ ids: [middle], text: "FAST user asks" });
  await laptop.updated(middle, 1);
  await eventually(
    () => laptop.updates(top).at(-1)!.includes("claude heard: [pan] worker update:"),
    "the final answer",
  );
  const known = laptop.updates(top).length;
  await laptop.pan.send({ ids: [middle], text: "FAST only for the user" });
  await laptop.updated(top, known);
}, 30_000);

test("a released parent gets nothing, then hears again once resumed", async () => {
  const home = await machine();
  const laptop = new Laptop();
  const { id: parent, self } = await laptop.session();
  const { id } = await startRemote(laptop, home, self, "SLOW while away");
  await laptop.pan.release(parent);
  await eventually(
    async () => (await home.pan.detail(id)).session.state === "idle",
    "the turn to end",
  );
  await Bun.sleep(100);
  await laptop.pan.send({ ids: [parent], text: "FAST back" });
  await laptop.updated(parent, 0);
  const again = await startRemote(laptop, home, `bridge:${laptop.lastToken()}`, "FAST again");
  expect(await laptop.updated(parent, 1)).toContain(again.id);
}, 30_000);

test("callers share one dial: one may cancel, a failed one is dialed again", async () => {
  await machine();
  const laptop = new Laptop();
  const { self } = await laptop.session();
  await setNetwork({ down: true });
  const failed = await Promise.allSettled([
    laptop.peers.api(ALIAS, self),
    laptop.peers.api(ALIAS, self),
  ]);
  expect(failed.map((r) => r.status)).toEqual(["rejected", "rejected"]);
  await setNetwork({ down: false });
  const before = calls().length;
  const cancel = new AbortController();
  const cancelled = laptop.peers.api(ALIAS, self, cancel.signal);
  const kept = laptop.peers.api(ALIAS, self);
  cancel.abort(new Error("caller left"));
  await expect(cancelled).rejects.toThrow("caller left");
  expect(await (await kept).sessions()).toEqual([]);
  await laptop.peers.api(ALIAS, self);
  expect(calls()).toHaveLength(before + 2);
}, 30_000);

test("disposing during a dial or with work owed leaves no ssh and refuses new calls", async () => {
  const home = await machine();
  const dialing = new Laptop();
  const caller = await dialing.session();
  const before = calls().length;
  const dial = dialing.peers.api(ALIAS, caller.self);
  dial.catch(() => {});
  await eventually(() => calls().length > before, "ssh to start");
  dialing.peers.dispose();
  await expect(dial).rejects.toThrow(ALIAS);
  await expect(dialing.peers.api(ALIAS, caller.self)).rejects.toThrow("shutting down");
  await noSshSurvives();

  const busy = new Laptop();
  const { self } = await busy.session();
  const { api, id } = await startRemote(busy, home, self, "PERMIT owed");
  const gone = AbortSignal.abort(new Error("gone"));
  await expect(api.wait({ ids: [id] }, gone)).rejects.toThrow("gone");
  busy.peers.dispose();
  await noSshSurvives();
}, 30_000);

/** More events than the other pan keeps for a client that reconnects. */
async function overflow(home: Machine) {
  const { sessions } = await home.pan.start({
    agents: [{ profile: "claude" }],
    cwd: home.checkout,
    text: "FAST noise",
  });
  const report = home.agents.world.sinks.get(sessions[0]!.id)!;
  for (let i = 0; i < 4200; i += 1) report({ type: "meta", title: `title ${i}` });
}

async function idleThere(home: Machine, id: string, sent: number) {
  const mine = () => home.agents.world.sent.filter((m) => id.endsWith(m.nativeId)).length;
  await eventually(
    async () => mine() === sent && (await home.pan.detail(id)).session.state === "idle",
    "the turns to end",
  );
}

test.each([false, true])(
  "turns that end while disconnected keep their own answers (events lost: %p)",
  async (lost) => {
    const home = await machine();
    const laptop = new Laptop();
    const { id: parent, self } = await laptop.session();
    const { id } = await startRemote(laptop, home, self, "SLOW original");
    await home.pan.send({ ids: [id], text: "SLOW unrelated", delivery: "queue" });
    const nested = await startRemote(laptop, home, self, "FAST middle");
    await laptop.updated(parent, 1);
    await cut();
    await home.pan.start({
      agents: [{ profile: "claude" }],
      cwd: home.checkout,
      text: "FAST leaf",
      parentId: nested.id,
    });
    await idleThere(home, id, 2);
    await idleThere(home, nested.id, 2);
    if (lost) await overflow(home);
    await setNetwork({ down: false });
    const update = await laptop.updated(parent, 2);
    expect(update).toContain("codex heard: SLOW original");
    expect(update).toContain("codex heard: [pan] worker update:");
    expect(update).not.toContain("unrelated");
  },
  30_000,
);

test("a prompt answered while disconnected isn't reported; one still open is, once", async () => {
  const home = await machine();
  const laptop = new Laptop();
  const { id: parent, self } = await laptop.session();
  const answered = await startRemote(laptop, home, self, "FAST a");
  const open = await startRemote(laptop, home, self, "FAST b");
  await eventually(() => laptop.updates(parent).join("\n").includes("FAST b"), "both results");
  await eventually(async () => {
    const { session } = await laptop.pan.detail(parent);
    return session.state === "idle";
  }, "the parent to finish");
  const known = laptop.updates(parent).length;
  await laptop.pan.send({ ids: [parent], text: "SLOW busy" });
  await answered.api.send({ ids: [answered.id, open.id], text: "PERMIT ask" });
  await eventually(async () => (await home.pan.pending()).length === 2, "both prompts");
  await Bun.sleep(50);
  await cut();
  await home.pan.answer({ sessionId: answered.id, promptId: "p1", optionId: "allow" });
  await Bun.sleep(500);
  expect(laptop.updates(parent)).toHaveLength(known);
  await setNetwork({ down: false });
  const update = await laptop.updated(parent, known + 1);
  expect(update).toContain("codex heard: PERMIT ask (allow)");
  expect(update.split("waiting on user prompt")).toHaveLength(2);
}, 30_000);

test("a result that can't be read after a restart is reported as an error", async () => {
  const home = await machine();
  const laptop = new Laptop();
  const { id: parent, self } = await laptop.session();
  const { id } = await startRemote(laptop, home, self, "PERMIT cut");
  await laptop.updated(parent, 1);
  await home.stop();
  home.agents.drivers.codex.history = async () => {
    throw new Error("history is locked");
  };
  await home.start();
  const update = await laptop.updated(parent, 2);
  expect(update).toContain(`## ${ALIAS}/${id} (codex, error)`);
  expect(update).toContain("history is locked");
}, 30_000);

test("work sent while a release finishes is answered", async () => {
  const home = await machine();
  const laptop = new Laptop();
  const { id: parent, self } = await laptop.session();
  const { api, id } = await startRemote(laptop, home, self, "FAST first");
  await laptop.updated(parent, 1);
  const release = home.pan.release.bind(home.pan);
  home.pan.release = async (target) => {
    await release(target);
    await Bun.sleep(300);
  };
  const released = api.release(id);
  await eventually(() => !home.agents.world.alive.has(id), "the process to close");
  await api.send({ ids: [id], text: "FAST again" });
  await released;
  expect(await laptop.updated(parent, 2)).toContain("codex heard: FAST again");
}, 30_000);

test("a release drops a queued result, also once someone else has sent work", async () => {
  const home = await machine();
  const laptop = new Laptop();
  const { id: parent, self } = await laptop.session();
  const { api, id } = await startRemote(laptop, home, self, "FAST first");
  await laptop.updated(parent, 1);
  await laptop.pan.send({ ids: [parent], text: "SLOW busy" });
  await api.send({ ids: [id], text: "FAST queued" });
  await Bun.sleep(50);
  await home.pan.send({ ids: [id], text: "FAST from someone there" });
  await api.release(id);
  await Bun.sleep(400);
  await laptop.updated(parent, 1);
}, 30_000);

test("an aborted wait hands on every result it held and leaves nothing running there", async () => {
  const home = await machine();
  const laptop = new Laptop();
  const { id: parent, self } = await laptop.session();
  const theirs = await home.pan.start({
    agents: [{ profile: "claude" }],
    cwd: home.checkout,
    text: "FAST for them",
  });
  const other = theirs.sessions[0]!.id;
  let open = 0;
  const wait = home.pan.wait.bind(home.pan);
  home.pan.wait = async (...args) => {
    open += 1;
    try {
      return await wait(...args);
    } finally {
      open -= 1;
    }
  };
  const { api, id } = await startRemote(laptop, home, self, "SLOW mine");
  const gone = new AbortController();
  const waiting = api.wait({ ids: [id, other], timeoutSec: 60 }, gone.signal);
  await Bun.sleep(50);
  await api.send({ ids: [other], text: "FAST for us" });
  await Bun.sleep(50);
  expect(laptop.updates(parent)).toEqual([]);
  gone.abort(new Error("stream gone"));
  await expect(waiting).rejects.toThrow("stream gone");
  await eventually(() => open === 0, "the waits there to end", 200);
  expect(await laptop.updated(parent, 2)).toContain("codex heard: SLOW mine");
  expect(laptop.updates(parent)[0]).toContain("claude heard: FAST for us");
}, 30_000);

/** Codex there takes a LATE message at once, but shows it and starts its turn a moment later. */
function showLate(home: Machine) {
  const { codex } = home.agents.drivers;
  const { open } = codex;
  codex.open = async (opts, sink) => {
    const handle = await open(opts, sink);
    const send = handle.send.bind(handle);
    handle.send = async (input) => {
      if (!input.text.includes("LATE")) return send(input);
      setTimeout(() => void send(input), 150);
    };
    return handle;
  };
}

test("a wait on a turn that hasn't begun yet times out and leaves the answer owed", async () => {
  const home = await machine();
  showLate(home);
  const laptop = new Laptop();
  const { id: parent, self } = await laptop.session();
  const { api, id } = await startRemote(laptop, home, self, "FAST first");
  await laptop.updated(parent, 1);
  await api.send({ ids: [id], text: "LATE second" });
  expect(await api.wait({ ids: [id], timeoutSec: 0.05 })).toMatchObject({ timedOut: true });
  expect(await laptop.updated(parent, 2)).toContain("codex heard: LATE second");
}, 30_000);

test.each(["a started session", "a session already there"])(
  "events lost before %s shows its message don't leave it working forever",
  async (which) => {
    const home = await machine();
    showLate(home);
    const { sessions } = await home.pan.start({
      agents: [{ profile: "codex" }],
      cwd: home.checkout,
      text: "FAST theirs",
    });
    const laptop = new Laptop();
    const { id: parent, self } = await laptop.session();
    const api = await laptop.peers.api(ALIAS, self);
    let { id } = sessions[0]!;
    if (which === "a started session") {
      ({ id } = await startRemote(laptop, home, self, "LATE PERMIT mine"));
    } else {
      await api.send({ ids: [id], text: "LATE PERMIT mine" });
    }
    await cut();
    await eventually(async () => (await home.pan.pending()).length === 1, "the prompt");
    await overflow(home);
    await setNetwork({ down: false });
    await laptop.updated(parent, 1);
    await home.pan.answer({ sessionId: id, promptId: "p1", optionId: "allow" });
    expect(await laptop.updated(parent, 2)).toContain("codex heard: LATE PERMIT mine");
    expect(await api.wait({ ids: [id], timeoutSec: 0.5 })).toMatchObject({ timedOut: false });
  },
  30_000,
);

test("ssh isn't retried for sessions that can't report anymore", async () => {
  const home = await machine();
  const laptop = new Laptop();
  const { id: parent, self } = await laptop.session();
  const stopsRetrying = async () => {
    await setNetwork({ down: true });
    process.kill(forwards().at(-1)!.pid, "SIGKILL");
    await Bun.sleep(100);
    const dialed = calls().length;
    await Bun.sleep(700);
    expect(calls()).toHaveLength(dialed);
    await setNetwork({ down: false });
  };
  const waited = await startRemote(laptop, home, self, "SLOW waited");
  const waiting = waited.api.wait({ ids: [waited.id] });
  await Bun.sleep(50);
  await home.pan.release(waited.id);
  expect(await waiting).toMatchObject({ entries: [{ error: "session process exited" }] });
  await stopsRetrying();

  await startRemote(laptop, home, self, "FAST finished");
  await laptop.updated(parent, 1);
  await laptop.pan.release(parent);
  await home.stop();
  const before = forwards().length;
  await home.start();
  await eventually(() => forwards().length > before, "the reconnect");
  await Bun.sleep(300);
  await stopsRetrying();
}, 30_000);

test("a panchestrator, its workers and unknown callers are refused every use, before ssh", async () => {
  const home = await machine();
  const laptop = new Laptop();
  const orch = await laptop.pan.orchestrate({ cwd: "/work", text: "FAST boss" });
  const boss = laptop.lastToken();
  const worker = await laptop.session("FAST worker", orch.id);
  const { self } = await laptop.session();
  const before = calls().length;
  await expect(laptop.peers.api("elsewhere", self)).rejects.toThrow(
    `"elsewhere" is not a configured remote host (${ALIAS})`,
  );
  await expect(laptop.peers.api(ALIAS, "bridge:gone")).rejects.toThrow("no longer attached");
  await expect(laptop.peers.api(ALIAS, "claude:gone")).rejects.toThrow("not attached");
  const target = { session_id: `${ALIAS}/codex:x` };
  const targets = { session_ids: [`${ALIAS}/codex:x`] };
  const uses: [string, object][] = [
    ["start_sessions", { agents: [{ profile: "codex" }], prompt: "x", host: ALIAS, cwd: "~" }],
    ["list_sessions", { host: ALIAS }],
    ["send_to_sessions", { ...targets, text: "x" }],
    ["wait_sessions", targets],
    ["read_session", target],
    ["interrupt_session", target],
    ["release_session", target],
    ["configure_session", { ...target, effort: "high" }],
  ];
  for (const token of [boss, worker.self.slice("bridge:".length)]) {
    for (const [name, args] of uses) {
      expect(await laptop.mcp(token, name, args)).toContain("a panchestrator and its workers");
    }
  }
  expect(calls()).toHaveLength(before);
  expect(home.agents.world.opened).toEqual([]);
}, 30_000);

/** In its own process, whose PATH holds no ssh but the fake one. */
test("the host serves its remoteHosts over /mcp and stops their ssh before it exits", async () => {
  await machine();
  const script = `
    import { startHost, stopHost } from "${ROOT}/src/cli/host.ts";
    import { fakeDrivers, testConfig } from "${ROOT}/test/fake-driver.ts";
    const { world, drivers } = fakeDrivers();
    const host = startHost(testConfig(${JSON.stringify(tempHome())}, { remoteHosts: ["${ALIAS}"] }));
    Object.assign(host.pan["drivers"], drivers);
    await host.pan.start({ agents: [{ profile: "claude" }], cwd: "/work", text: "FAST parent" });
    const { url, headers } = world.opened[0].bridge;
    const params = { name: "list_sessions", arguments: { host: "${ALIAS}" } };
    const response = await fetch(url, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }),
    });
    console.log(await response.text());
    await stopHost(host);
    console.log("stopped");
    await Bun.stdin.text();
    process.exit(0);`;
  const proc = Bun.spawn([process.execPath, "-e", script], {
    env: { PATH: path.dirname(sshPath()) },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  const output: string[] = [];
  const decoder = new TextDecoder();
  for await (const chunk of proc.stdout) {
    output.push(decoder.decode(chunk));
    if (output.join("").includes("stopped")) break;
  }
  expect(output.join("")).toContain('"result"');
  expect(output.join("")).not.toContain("isError");
  expect(forwards()).not.toEqual([]);
  await noSshSurvives();
  expect(proc.exitCode).toBeNull();
  await proc.stdin.end();
  expect(await proc.exited).toBe(0);
}, 30_000);
