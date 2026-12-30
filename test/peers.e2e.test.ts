import { afterEach, beforeAll, expect, test } from "bun:test";
import path from "node:path";

import { Pan } from "../src/core/pan.ts";
import { createPeers } from "../src/native/peers.ts";
import type { Config, Peers } from "../src/types.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";
import {
  ALIAS,
  calls,
  eventually,
  forwards,
  machine,
  type Machine,
  noSshSurvives,
  setNetwork,
  setupSsh,
  sshPath,
  stopMachines,
} from "./two-machines.ts";

const ROOT = path.join(import.meta.dir, "..");
const HOSTS = [ALIAS];
const laptops: Laptop[] = [];

/** The pan here: its sessions have MCP tokens, and its peers dial through the fake ssh. */
class Laptop {
  readonly world;
  readonly pan: Pan;
  readonly peers: Peers;

  constructor(extra: Partial<Config> = {}) {
    const { world, drivers } = fakeDrivers();
    this.world = world;
    this.pan = new Pan({
      config: testConfig(tempHome(), { remoteHosts: HOSTS, ...extra }),
      drivers,
      bridge: (token) => ({ url: "", headers: { token }, instructions: "" }),
    });
    this.pan.subscribe((event) => {
      // A quoted PERMIT in an update makes the fake parent ask too.
      if (
        event.type === "prompt" &&
        this.received(event.prompt.sessionId).at(-1)?.startsWith("[")
      ) {
        void this.pan.answer({
          sessionId: event.prompt.sessionId,
          promptId: event.prompt.id,
          optionId: "allow",
        });
      }
    });
    this.peers = createPeers(HOSTS, this.pan, { ssh: sshPath() });
    laptops.push(this);
  }

  async session(text = "FAST parent", parentId?: string) {
    const { sessions } = await this.pan.start({
      agents: [{ profile: "claude" }],
      cwd: "/work",
      text,
      ...(parentId ? { parentId } : {}),
    });
    return { id: sessions[0]!.id, self: `bridge:${this.lastToken()}` };
  }

  lastToken() {
    return this.world.opened.at(-1)?.bridge?.headers["token"] ?? "";
  }

  received(id: string) {
    return this.world.sent.filter((m) => `${m.provider}:${m.nativeId}` === id).map((m) => m.text);
  }

  updates(id: string) {
    return this.received(id).filter((text) => text.startsWith("[pan] worker update:"));
  }

  async updated(id: string, count: number) {
    await eventually(() => this.updates(id).length >= count, `update ${count}`);
    await Bun.sleep(150);
    expect(this.updates(id)).toHaveLength(count);
    return this.updates(id).at(-1)!;
  }

  async stop() {
    this.peers.dispose();
    await this.pan.dispose();
  }
}

async function startRemote(laptop: Laptop, home: Machine, self: string, text: string) {
  const api = await laptop.peers.api(ALIAS);
  const { sessions } = await api.start({
    agents: [{ profile: "codex" }],
    cwd: home.checkout,
    text,
    parentId: self,
  });
  return { api, id: sessions[0]!.id };
}

/** The link drops and nothing reconnects until the network is back up. */
async function cut() {
  await setNetwork({ down: true });
  process.kill(forwards().at(-1)!.pid, "SIGKILL");
}

beforeAll(setupSsh);

afterEach(async () => {
  for (const laptop of laptops.splice(0)) await laptop.stop();
  await stopMachines();
  await noSshSurvives();
});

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
  await api.send({ ids: [id], text: "PERMIT second", callerId: self });
  expect(await laptop.updated(parent, 2)).toContain("waiting on user prompt: Bash: rm -rf build");
  await home.pan.answer({ sessionId: id, promptId: "p1", optionId: "allow" });
  expect(await laptop.updated(parent, 3)).toContain("codex heard: PERMIT second (allow)");

  await api.send({ ids: [id], text: "CRASH", callerId: self });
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
  await expect(
    a.api.send({ ids: [a.id, b.id], text: "FAST more", callerId: self }),
  ).rejects.toThrow(new RegExp(`^${a.id}: send failed$`, "u"));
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

test("a compaction there delays the result but doesn't replace or repeat it", async () => {
  const home = await machine();
  await home.pan.settings({ compactAt: 80 });
  home.agents.world.compaction.ms = 100;
  const laptop = new Laptop();
  const { id: parent, self } = await laptop.session();
  await startRemote(laptop, home, self, "FULL job");
  expect(await laptop.updated(parent, 1)).toContain("(codex, idle)\ncodex heard: FULL job");
}, 30_000);

test("an update queued for a busy parent shows the state at delivery, without prompts answered by then", async () => {
  const home = await machine();
  const laptop = new Laptop();
  const { id: parent, self } = await laptop.session();
  const { api, id } = await startRemote(laptop, home, self, "FAST warm up");
  await laptop.updated(parent, 1);
  await api.send({ ids: [id], text: "PERMIT_SLOW ask", callerId: self });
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
  await api.send({ ids: [id], text: "FAST quick", callerId: self });
  await Bun.sleep(100);
  await api.send({ ids: [id], text: "SLOW next", callerId: self });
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
  await api.send({ ids: [id], text: "SLOW during", callerId: self });
  await cut();
  await eventually(
    async () => (await home.pan.detail(id)).session.state === "idle",
    "the turn to end",
  );
  await expect(api.send({ ids: [id], text: "x", callerId: self })).rejects.toThrow("not sent");
  await setNetwork({ down: false });
  expect(await laptop.updated(parent, 2)).toContain("codex heard: SLOW during");

  await api.send({ ids: [id], text: "PERMIT cut short", callerId: self });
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
  await startRemote(laptop, home, self, "PERMIT waiting");
  await laptop.updated(parent, 1);
  await home.stop();
  await home.start(99);
  const lost = await laptop.updated(parent, 2);
  expect(lost).toContain("(codex, error)\nerror: connection lost");
  expect(lost).toContain("incompatible protocol");
  await expect(laptop.peers.api(ALIAS)).rejects.toThrow("incompatible protocol");
  await home.stop();
  await home.start();
  const api = await laptop.peers.api(ALIAS);
  expect(await api.sessions()).toHaveLength(1);
}, 30_000);

test("an idle connection that drops isn't redialed until the next call", async () => {
  await machine();
  const laptop = new Laptop();
  await laptop.peers.api(ALIAS);
  const dialed = calls().length;
  process.kill(forwards().at(-1)!.pid, "SIGKILL");
  await Bun.sleep(400);
  expect(calls()).toHaveLength(dialed);
  expect(await (await laptop.peers.api(ALIAS)).sessions()).toEqual([]);
}, 30_000);

test("wait returns the result instead of an update; a timeout, a message and an interrupt leave it owed", async () => {
  const home = await machine();
  const laptop = new Laptop();
  const { id: parent, self } = await laptop.session();
  const { api, id } = await startRemote(laptop, home, self, "SLOW one");
  const wait = async (timeoutSec: number, signal?: AbortSignal) =>
    api.wait({ ids: [id], callerId: self, timeoutSec }, signal);
  const done = await wait(5);
  expect(done).toMatchObject({
    timedOut: false,
    entries: [{ id, reply: "codex heard: SLOW one" }],
  });
  await Bun.sleep(150);
  expect(laptop.updates(parent)).toEqual([]);

  await api.send({ ids: [id], text: "SLOW two", callerId: self });
  expect(await wait(0.05)).toMatchObject({ timedOut: true, entries: [{ state: "running" }] });
  expect(await laptop.updated(parent, 1)).toContain("codex heard: SLOW two");

  await laptop.pan.send({ ids: [parent], text: "PERMIT parent" });
  await api.send({ ids: [id], text: "SLOW three", callerId: self });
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
  await api.send({ ids: [id], text: "FAST queued", callerId: self });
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
  await api.send({ ids: [id], text: "FAST queued", callerId: self });
  await Bun.sleep(100);
  await api.release(id);
  await Bun.sleep(500);
  expect(laptop.updates(parent)).toHaveLength(1);

  await api.send({ ids: [id], text: "PERMIT again", callerId: self });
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

test("a panchestrator and its workers are refused, as are unknown hosts and callers, without ssh", async () => {
  const home = await machine();
  const laptop = new Laptop();
  const orch = await laptop.pan.orchestrate({ cwd: "/work", text: "FAST boss" });
  const boss = `bridge:${laptop.lastToken()}`;
  const worker = await laptop.session("FAST worker", orch.id);
  const before = calls().length;
  await expect(laptop.peers.api("elsewhere")).rejects.toThrow(
    `"elsewhere" is not a configured remote host (${ALIAS})`,
  );
  expect(calls()).toHaveLength(before);
  const api = await laptop.peers.api(ALIAS);
  const req = { agents: [{ profile: "codex" }], cwd: home.checkout, text: "FAST no" };
  for (const parentId of [boss, worker.self]) {
    await expect(api.start({ ...req, parentId })).rejects.toThrow("panchestrator");
    await expect(api.send({ ids: ["codex:x"], text: "no", callerId: parentId })).rejects.toThrow(
      "panchestrator",
    );
  }
  await expect(api.start(req)).rejects.toThrow("needs the session here");
  expect(home.agents.world.opened).toEqual([]);
}, 30_000);

test("callers share one dial: one may cancel, a failed one is dialed again", async () => {
  await machine();
  const laptop = new Laptop();
  await setNetwork({ down: true });
  const failed = await Promise.allSettled([laptop.peers.api(ALIAS), laptop.peers.api(ALIAS)]);
  expect(failed.map((r) => r.status)).toEqual(["rejected", "rejected"]);
  await setNetwork({ down: false });
  const before = calls().length;
  const cancel = new AbortController();
  const cancelled = laptop.peers.api(ALIAS, cancel.signal);
  const kept = laptop.peers.api(ALIAS);
  cancel.abort(new Error("caller left"));
  await expect(cancelled).rejects.toThrow("caller left");
  expect(await (await kept).sessions()).toEqual([]);
  await laptop.peers.api(ALIAS);
  expect(calls()).toHaveLength(before + 2);
}, 30_000);

test("disposing during a dial or with work owed leaves no ssh and refuses new calls", async () => {
  const home = await machine();
  const dialing = new Laptop();
  const before = calls().length;
  const dial = dialing.peers.api(ALIAS);
  dial.catch(() => {});
  await eventually(() => calls().length > before, "ssh to start");
  dialing.peers.dispose();
  await expect(dial).rejects.toThrow(ALIAS);
  await expect(dialing.peers.api(ALIAS)).rejects.toThrow("shutting down");
  await noSshSurvives();

  const busy = new Laptop();
  const { self } = await busy.session();
  const { api, id } = await startRemote(busy, home, self, "PERMIT owed");
  const gone = AbortSignal.abort(new Error("gone"));
  await expect(api.wait({ ids: [id], callerId: self }, gone)).rejects.toThrow("gone");
  busy.peers.dispose();
  await noSshSurvives();
}, 30_000);

/** In its own process, whose PATH holds no ssh but the fake one. */
test("the host dials its configured remoteHosts and stops them on shutdown", async () => {
  await machine();
  const script = `
    import { startHost, stopHost } from "${ROOT}/src/cli/host.ts";
    import { testConfig } from "${ROOT}/test/fake-driver.ts";
    const host = startHost(testConfig(${JSON.stringify(tempHome())}, { remoteHosts: ["${ALIAS}"] }));
    const api = await host.peers.api("${ALIAS}");
    console.log(JSON.stringify(await api.sessions()));
    await stopHost(host);
    process.exit(0);`;
  const proc = Bun.spawn([process.execPath, "-e", script], {
    env: { PATH: path.dirname(sshPath()) },
    stdout: "pipe",
    stderr: "inherit",
  });
  expect(await new Response(proc.stdout).text()).toBe("[]\n");
  expect(await proc.exited).toBe(0);
  expect(forwards()).not.toEqual([]);
}, 30_000);
