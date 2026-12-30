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

/** What the parent was told of remote sessions, one text for each, oldest first. */
function told(laptop: Laptop, parent: string) {
  return laptop.updates(parent).flatMap((text) => text.split(`\n## ${ALIAS}/`).slice(1));
}

/** Waits for `count` of them, and that no more come. */
async function toldOf(laptop: Laptop, parent: string, count: number) {
  await eventually(() => told(laptop, parent).length >= count, `result ${count}`);
  await Bun.sleep(300);
  expect(told(laptop, parent)).toHaveLength(count);
  return told(laptop, parent);
}

async function idleHere(laptop: Laptop, id: string) {
  await eventually(async () => {
    const { session } = await laptop.pan.detail(id);
    return session.state === "idle";
  }, "the parent to finish");
}

const ROOT = path.join(import.meta.dir, "..");

beforeAll(setupSsh);

afterEach(stopAll);

test("a remote session runs with its starter's permissions and reports every turn, whoever asked for it, once", async () => {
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
  expect(await laptop.updated(parent, 2)).toContain("codex heard: FAST from someone there");
  await api.send({ ids: [id], text: "PERMIT second" });
  expect(await laptop.updated(parent, 3)).toContain("waiting on user prompt: Bash: rm -rf build");
  await home.pan.answer({ sessionId: id, promptId: "p1", optionId: "allow" });
  expect(await laptop.updated(parent, 4)).toContain("codex heard: PERMIT second (allow)");

  const report = home.agents.world.sinks.get(id)!;
  report({ type: "turn", phase: "started", error: null });
  report({ type: "turn", phase: "ended", error: "overloaded" });
  expect(await laptop.updated(parent, 5)).toContain("(codex, error)\nerror: overloaded");
  await api.send({ ids: [id], text: "CRASH" });
  expect(await laptop.updated(parent, 6)).toContain("error: crashed");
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

test("a failed message brings nobody else's answer; everyone who follows a session is told", async () => {
  const home = await machine();
  const laptop = new Laptop();
  const [first, second] = [await laptop.session(), await laptop.session()];
  const theirs = await home.pan.start({
    agents: [{ profile: "codex" }],
    cwd: home.checkout,
    text: "FAST theirs",
  });
  const { id } = theirs.sessions[0]!;
  const send = home.pan.send.bind(home.pan);
  home.pan.send = async (req) => {
    await Bun.sleep(150);
    if (!req.text.includes("REFUSED")) return send(req);
    await Bun.sleep(150);
    throw new Error("refused there");
  };
  const a = await laptop.peers.api(ALIAS, first.self);
  const b = await laptop.peers.api(ALIAS, second.self);
  const refused = a.send({ ids: [id], text: "REFUSED" });
  refused.catch(() => {});
  await b.send({ ids: [id], text: "FAST for second" });
  await expect(refused).rejects.toThrow("refused there");
  expect(await toldOf(laptop, second.id, 1)).toEqual([expect.stringContaining("FAST for second")]);
  await toldOf(laptop, first.id, 0);
  expect(await b.wait({ ids: [id], timeoutSec: 0.5 })).toMatchObject({ timedOut: false });

  await a.send({ ids: [id], text: "FAST for both" });
  for (const [parent, count] of [[first.id, 1] as const, [second.id, 2] as const]) {
    expect((await toldOf(laptop, parent, count)).at(-1)).toContain("\ncodex heard: FAST for both");
  }
  await a.send({ ids: [id], text: "PERMIT for both" });
  await toldOf(laptop, second.id, 3);
  await a.release(id);
  expect((await toldOf(laptop, second.id, 4))[3]).toContain(
    "(codex, closed)\nerror: session process exited",
  );
  expect((await toldOf(laptop, first.id, 2))[1]).toContain("waiting on user");
}, 30_000);

test("a busy parent gets every result it missed, as sessions stand then, without answered prompts", async () => {
  const home = await machine();
  const laptop = new Laptop();
  const { id: parent, self } = await laptop.session();
  const { api, id } = await startRemote(laptop, home, self, "FAST warm up");
  await toldOf(laptop, parent, 1);
  await idleHere(laptop, parent);
  await laptop.pan.send({ ids: [parent], text: "PERMIT busy" });
  const asked = async () => (await home.pan.pending()).length === 1;
  await api.send({ ids: [id], text: "PERMIT mine" });
  await eventually(asked, "the prompt");
  await home.pan.answer({ sessionId: id, promptId: "p1", optionId: "allow" });
  await Bun.sleep(50);
  await home.pan.send({ ids: [id], text: "FAST theirs" });
  await api.send({ ids: [id], text: "PERMIT next" });
  await eventually(asked, "the next prompt");
  const options = [{ id: "allow", label: "Allow", kind: "allow" as const }];
  const prompt = {
    id: "gone",
    kind: "permission" as const,
    title: "Answered",
    detail: "",
    options,
  };
  const report = home.agents.world.sinks.get(id)!;
  report({ type: "prompt", prompt: { ...prompt, at: 1 } });
  report({ type: "prompt_resolved", promptId: "gone" });
  await Bun.sleep(100);
  await laptop.pan.answer({ sessionId: parent, promptId: "p1", optionId: "allow" });
  const missed = (await toldOf(laptop, parent, 4)).slice(1);
  expect(missed[0]).toContain("(codex, waiting)\ncodex heard: PERMIT mine (allow)");
  expect(missed[1]).toContain("(codex, waiting)\ncodex heard: FAST theirs");
  expect(missed[2]).toContain("(codex, waiting)\nwaiting on user prompt: Bash");
}, 30_000);

test("what a session did before its start returned, or while it was read, is reported once", async () => {
  const home = await machine();
  const start = home.pan.start.bind(home.pan);
  home.pan.start = async (req) => {
    const result = await start(req);
    await Bun.sleep(200);
    return result;
  };
  const detail = home.pan.detail.bind(home.pan);
  let stopped = "";
  home.pan.detail = async (...args) => {
    await Bun.sleep(200);
    if (stopped === "next") {
      stopped = args[0];
      await home.pan.interrupt(stopped);
    }
    return detail(...args);
  };
  const laptop = new Laptop();
  const { id: parent, self } = await laptop.session();
  await Promise.all(
    ["FAST over", "PERMIT open", "SLOW read"].map((text) => startRemote(laptop, home, self, text)),
  );
  const { api, id } = await startRemote(laptop, home, self, "FAST waited");
  expect((await api.wait({ ids: [id] })).entries[0]!.reply).toBe("codex heard: FAST waited");
  const all = (await toldOf(laptop, parent, 3)).join("\n");
  expect(all).toContain("codex heard: FAST over");
  expect(all).toContain("waiting on user prompt: Bash: rm -rf build");
  expect(all).toContain("codex heard: SLOW read");

  stopped = "next";
  await startRemote(laptop, home, self, "PERMIT_SLOW stopped");
  expect((await toldOf(laptop, parent, 4))[3]).toContain("(codex, error)\nerror: interrupted");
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

  const theirs = await home.pan.start({
    agents: [{ profile: "claude" }],
    cwd: home.checkout,
    text: "FAST theirs",
  });
  const ids = [theirs.sessions[0]!.id];
  await home.pan.release(ids[0]!);
  const send = home.pan.send.bind(home.pan);
  home.pan.send = async (req) => {
    await cut();
    await Bun.sleep(100);
    await send(req);
  };
  await expect(api.send({ ids, text: "FAST unsure" })).rejects.toThrow("delivery unknown");
  home.pan.send = send;
  await Bun.sleep(200);
  await setNetwork({ down: false });
  expect(await laptop.updated(parent, 3)).toContain("claude heard: FAST unsure");

  await api.send({ ids: [id], text: "PERMIT cut short" });
  await laptop.updated(parent, 4);
  await home.stop();
  await home.start();
  expect(await laptop.updated(parent, 5)).toContain(
    `## ${ALIAS}/${id} (codex, idle)\nerror: session process exited`,
  );
}, 30_000);

test("a permanent disconnect tells the parent, and the next call dials again", async () => {
  const home = await machine();
  const laptop = new Laptop();
  const { id: parent, self } = await laptop.session();
  const first = await laptop.peers.api(ALIAS, self);
  const agents = [{ profile: "work" }];
  const { sessions } = await first.start({ agents, cwd: home.checkout, text: "PERMIT waiting" });
  const { id } = sessions[0]!;
  await laptop.updated(parent, 1);
  await idleHere(laptop, parent);
  await laptop.pan.send({ ids: [parent], text: "PERMIT busy" });
  const info = home.pan.hostInfo.bind(home.pan);
  home.pan.hostInfo = async () => ({ ...(await info()), protocol: 99 });
  await cut();
  await setNetwork({ down: false });
  await eventually(async () => {
    const [dial] = await Promise.allSettled([laptop.peers.api(ALIAS, self)]);
    return dial.status === "rejected" && String(dial.reason).includes("incompatible protocol");
  }, "the permanent disconnect");
  home.pan.hostInfo = info;
  const again = await laptop.peers.api(ALIAS, self);
  await again.send({ ids: [id], text: "FAST more", delivery: "queue" });
  await laptop.pan.answer({ sessionId: parent, promptId: "p1", optionId: "allow" });
  const [, lost] = await toldOf(laptop, parent, 2);
  expect(lost).toContain("(work, error)\nerror: connection lost");
  expect(lost).toContain("incompatible protocol");
  await home.pan.answer({ sessionId: id, promptId: "p1", optionId: "allow" });
  const answers = (await toldOf(laptop, parent, 4)).slice(2);
  expect(answers[0]).toContain("claude heard: PERMIT waiting (allow)");
  expect(answers[1]).toContain("claude heard: FAST more");
}, 30_000);

test("ssh is retried while a session is followed, and no longer once it or its parent is gone", async () => {
  const home = await machine();
  const laptop = new Laptop();
  const { id: parent, self } = await laptop.session();
  const dialsIn = async (ms: number) => {
    await Bun.sleep(100);
    const before = calls().length;
    await Bun.sleep(ms);
    return calls().length - before;
  };
  const theirs = await home.pan.start({
    agents: [{ profile: "codex" }],
    cwd: home.checkout,
    text: "PERMIT theirs",
  });
  const ids = [theirs.sessions[0]!.id];
  const asks = async () => (await home.pan.pending()).length === 1;
  await eventually(asks, "the first prompt");
  await home.pan.interrupt(ids[0]!);
  const api = await laptop.peers.api(ALIAS, self);
  expect(await api.wait({ ids })).toEqual(await home.pan.wait({ ids }));
  await home.pan.send({ ids, text: "PERMIT theirs" });
  await eventually(asks, "the prompt");
  home.agents.world.failNextSend.add(ids[0]!);
  await expect(api.send({ ids, text: "refused" })).rejects.toThrow("send failed");
  const waiting = api.wait({ ids });
  waiting.catch(() => {});
  await Bun.sleep(50);
  await cut();
  await expect(waiting).rejects.toThrow(`connection to ${ALIAS} lost`);
  expect(await dialsIn(700)).toBe(0);

  await setNetwork({ down: false });
  await startRemote(laptop, home, self, "FAST followed");
  await toldOf(laptop, parent, 1);
  await cut();
  expect(await dialsIn(700)).toBeGreaterThan(0);
  await laptop.pan.release(parent);
  expect(await dialsIn(1200)).toBe(0);

  await setNetwork({ down: false });
  const next = await laptop.session();
  const { id } = await startRemote(laptop, home, next.self, "FAST followed");
  await toldOf(laptop, next.id, 1);
  await home.pan.release(id);
  await Bun.sleep(50);
  await cut();
  expect(await dialsIn(700)).toBe(0);
  await toldOf(laptop, next.id, 1);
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
  await home.pan.send({ ids: [id], text: "FAST theirs" });
  await api.send({ ids: [id], text: "FAST queued" });
  await Bun.sleep(50);
  expect(await wait(5)).toMatchObject({ entries: [{ reply: "codex heard: FAST queued" }] });
  expect((await toldOf(laptop, parent, 3))[2]).toContain("codex heard: FAST theirs");
}, 30_000);

test("releasing a remote session drops what its parent wasn't told; released there, it reports", async () => {
  const home = await machine();
  const laptop = new Laptop();
  const { id: parent, self } = await laptop.session();
  const { api, id } = await startRemote(laptop, home, self, "PERMIT one");
  await toldOf(laptop, parent, 1);
  await api.release(id);
  await toldOf(laptop, parent, 1);
  await expect(api.release(id)).rejects.toThrow("not attached");

  await laptop.pan.send({ ids: [parent], text: "SLOW busy" });
  await api.send({ ids: [id], text: "FAST queued" });
  await home.pan.send({ ids: [id], text: "FAST from someone there" });
  await Bun.sleep(50);
  await api.release(id);
  await Bun.sleep(400);
  await toldOf(laptop, parent, 1);

  await api.send({ ids: [id], text: "PERMIT again" });
  await toldOf(laptop, parent, 2);
  await home.pan.release(id);
  expect((await toldOf(laptop, parent, 3))[2]).toContain("(codex, closed)");
}, 30_000);

test("work sent while a release finishes is answered", async () => {
  const home = await machine();
  const laptop = new Laptop();
  const { id: parent, self } = await laptop.session();
  const { api, id } = await startRemote(laptop, home, self, "FAST first");
  await toldOf(laptop, parent, 1);
  const release = home.pan.release.bind(home.pan);
  home.pan.release = async (target) => {
    await release(target);
    await Bun.sleep(300);
  };
  const released = api.release(id);
  await Bun.sleep(5);
  await api.send({ ids: [id], text: "FAST again" });
  await released;
  expect((await toldOf(laptop, parent, 2))[1]).toContain("codex heard: FAST again");
}, 30_000);

test("a session released there with results untold is followed no further, but they arrive", async () => {
  const home = await machine();
  const laptop = new Laptop();
  const { id: parent, self } = await laptop.session();
  await laptop.pan.send({ ids: [parent], text: "PERMIT busy" });
  const { id } = await startRemote(laptop, home, self, "FAST mine");
  await home.pan.release(id);
  await home.pan.send({ ids: [id], text: "FAST stranger" });
  await Bun.sleep(100);
  await cut();
  await Bun.sleep(100);
  const before = calls().length;
  await Bun.sleep(700);
  expect(calls()).toHaveLength(before);
  await setNetwork({ down: false });
  const again = await laptop.peers.api(ALIAS, self);
  await again.send({ ids: [id], text: "FAST again" });
  expect((await again.wait({ ids: [id] })).entries[0]!.reply).toBe("codex heard: FAST again");
  await laptop.pan.answer({ sessionId: parent, promptId: "p1", optionId: "allow" });
  const [result] = await toldOf(laptop, parent, 1);
  expect(result).toContain("(codex, closed)\ncodex heard: FAST mine");
}, 30_000);

test("calls made while a gap is read lose no answer and tell none twice", async () => {
  const home = await machine();
  const laptop = new Laptop();
  const { id: parent, self } = await laptop.session();
  const { api, id } = await startRemote(laptop, home, self, "FAST a");
  const asked = await startRemote(laptop, home, self, "FAST b");
  await toldOf(laptop, parent, 2);
  await cut();
  await home.pan.send({ ids: [id], text: "FAST missed" });
  await overflow(home);
  const detail = home.pan.detail.bind(home.pan);
  home.pan.detail = async (...args) => {
    await Bun.sleep(500);
    return detail(...args);
  };
  await setNetwork({ down: false });
  await eventually(async () => {
    const [listed] = await Promise.allSettled([api.sessions()]);
    return listed.status === "fulfilled";
  }, "the connection");
  const waiting = api.wait({ ids: [id] });
  await api.send({ ids: [asked.id], text: "FAST one" });
  await api.send({ ids: [asked.id], text: "FAST two" });
  expect((await waiting).entries[0]!.reply).toBe("codex heard: FAST missed");
  const all = (await toldOf(laptop, parent, 4)).slice(2).join("\n");
  expect(all).toContain("codex heard: FAST one");
  expect(all).toContain("codex heard: FAST two");
}, 30_000);

test("first messages that overlap, and a start another session got ahead of, bring every answer", async () => {
  const home = await machine();
  const laptop = new Laptop();
  const [first, second] = [await laptop.session(), await laptop.session()];
  const theirs = await home.pan.start({
    agents: [{ profile: "codex" }],
    cwd: home.checkout,
    text: "FAST theirs",
  });
  const ids = [theirs.sessions[0]!.id];
  const send = home.pan.send.bind(home.pan);
  home.pan.send = async (req) => {
    await send(req);
    await Bun.sleep(200);
  };
  const a = await laptop.peers.api(ALIAS, first.self);
  const b = await laptop.peers.api(ALIAS, second.self);
  const one = a.send({ ids, text: "FAST one" });
  await Bun.sleep(100);
  await Promise.all([one, a.send({ ids, text: "FAST two" })]);
  const both = (await toldOf(laptop, first.id, 2)).join("\n");
  expect(both).toContain("codex heard: FAST one");
  expect(both).toContain("codex heard: FAST two");

  const start = home.pan.start.bind(home.pan);
  home.pan.start = async (req) => {
    const result = await start(req);
    await b.send({ ids: result.sessions.map(({ id }) => id), text: "FAST hello" });
    return result;
  };
  await startRemote(laptop, home, first.self, "FAST started");
  expect((await toldOf(laptop, first.id, 3))[2]).toContain("codex heard: FAST hello");
  expect(await toldOf(laptop, second.id, 1)).toEqual([expect.stringContaining("FAST hello")]);
}, 30_000);

test("a wait that takes the last local result leaves the remote ones to arrive", async () => {
  const home = await machine();
  const laptop = new Laptop();
  const { id: parent, self } = await laptop.session();
  const { id: worker } = await laptop.session("PERMIT here", parent);
  const { id } = await startRemote(laptop, home, self, "PERMIT there");
  await toldOf(laptop, parent, 1);
  await idleHere(laptop, parent);
  await home.pan.answer({ sessionId: id, promptId: "p1", optionId: "allow" });
  await Bun.sleep(15);
  await laptop.pan.answer({ sessionId: worker, promptId: "p1", optionId: "allow" });
  const { entries } = await laptop.pan.wait({ ids: [worker], callerId: parent });
  expect(entries[0]!.reply).toBe("claude heard: PERMIT here (allow)");
  expect((await toldOf(laptop, parent, 2))[1]).toContain("codex heard: PERMIT there (allow)");
}, 30_000);

/** The updates a session on `machine` got. */
function updatesOn({ agents }: Machine, id: string) {
  const sent = agents.world.sent.filter((m) => id === `${m.provider}:${m.nativeId}`);
  return sent.map((m) => m.text).filter((text) => text.startsWith("[pan] worker update:"));
}

/** A session on one machine and the worker it started on another, each within the other's reach. */
async function starterAndWorker(task: string) {
  const [office, home] = [await machine("office"), await machine()];
  const [there, back] = [office.reach(ALIAS), home.reach("office")];
  const agents = [{ profile: "claude" }];
  const started = await office.pan.start({ agents, cwd: office.checkout, text: "FAST boss" });
  const boss = started.sessions[0]!.id;
  const api = await there.api(ALIAS, boss);
  const { sessions } = await api.start({ agents, cwd: home.checkout, text: task });
  const worker = sessions[0]!.id;
  const local = async (text: string) => {
    const result = await home.pan.start({ agents, cwd: home.checkout, text, parentId: worker });
    return result.sessions[0]!.id;
  };
  const ask = async (id: string, text: string) => {
    const reply = await back.api("office", id);
    await reply.send({ ids: [boss], text });
  };
  const toBoss = () => updatesOn(office, boss);
  /** Waits until the starter hears no more, or fails. */
  const quiet = async () => {
    await Bun.sleep(1500);
    const count = toBoss().length;
    await Bun.sleep(1000);
    expect(toBoss()).toHaveLength(count);
    return toBoss();
  };
  return { office, home, boss, worker, local, ask, toBoss, quiet };
}

test("a worker that asks its starter and finishes on the answer is heard, and then both fall quiet", async () => {
  const { office, home, boss, worker, local, ask, toBoss, quiet } =
    await starterAndWorker("SLOW VERBATIM task");
  await ask(worker, "FAST question");
  const told = await quiet();
  expect(told[0]).toContain("\nclaude heard: SLOW VERBATIM task");
  expect(told[1]).toMatch(/^\[pan\] worker update: \(automatic turn \d\)\n/u);
  expect(told[1]).toContain("\nclaude heard: [pan] worker update:");
  expect(told.join("\n")).not.toContain("automatic turn 4)");
  expect(updatesOn(home, worker).join("\n")).toContain("\nclaude heard: FAST question");

  await cut();
  const last = `[pan] worker update: (automatic turn 3)\n\n## office/${boss} (claude, idle)\nthanks\n\n## claude:quoted (claude, idle)\nquoted`;
  await home.pan.send({ ids: [worker], text: last });
  await overflow(home);
  await setNetwork({ down: false });
  expect(await quiet()).toHaveLength(told.length);
  await home.pan.send({ ids: [worker], text: "FAST more" });
  await eventually(() => toBoss().length === told.length + 1, "the next result");

  await quiet();
  await home.pan.send({ ids: [worker], text: "SLOW hold" });
  const chain2 = `[pan] worker update: (automatic turn 2)\n\n## home/${worker} (claude, idle)\nhi`;
  await office.pan.send({ ids: [boss], text: chain2 });
  await local("FAST VERBATIM leaf");
  await eventually(
    () => toBoss().some((u) => u.includes("FAST VERBATIM leaf")),
    "a new result beside an old chain",
  );
  expect(
    updatesOn(home, worker).some(
      (u) =>
        u.startsWith("[pan] worker update:\n") &&
        u.includes(`## office/${boss}`) &&
        u.includes("FAST VERBATIM leaf"),
    ),
  ).toBe(true);
}, 30_000);

test("a ring of three sessions over two machines falls quiet", async () => {
  const { home, worker, local, ask, quiet } = await starterAndWorker("FAST task");
  const leaf = await local("SLOW leaf");
  await ask(leaf, "FAST question");
  const told = await quiet();
  expect(told.join("\n")).toContain("automatic turn 3)");
  expect(told.join("\n")).not.toContain("automatic turn 4)");
  expect(updatesOn(home, worker).join("\n")).toContain(`## ${leaf} (claude, idle)\n`);
}, 30_000);

test("a worker woken again and again by its own workers reports every turn", async () => {
  const { local, toBoss } = await starterAndWorker("FAST task");
  await eventually(() => toBoss().length === 1, "the first result");
  for (let count = 2; count <= 7; count += 1) {
    await local(`FAST leaf ${count}`);
    await eventually(() => toBoss().length === count, `result ${count}`);
  }
  for (const update of toBoss().slice(1)) {
    expect(update).toContain("[pan] worker update: (automatic turn 1)\n\n");
    expect(update).toContain("(claude, idle)\nclaude heard: [pan] worker update:");
  }
}, 30_000);

test("an aborted wait hands on every result it held", async () => {
  const home = await machine();
  const laptop = new Laptop();
  const { id: parent, self } = await laptop.session();
  const theirs = await home.pan.start({
    agents: [{ profile: "claude" }],
    cwd: home.checkout,
    text: "PERMIT never answered",
  });
  await eventually(async () => (await home.pan.pending()).length === 1, "the prompt");
  const { api, id } = await startRemote(laptop, home, self, "SLOW first");
  const gone = new AbortController();
  const waiting = api.wait({ ids: [id, theirs.sessions[0]!.id] }, gone.signal);
  waiting.catch(() => {});
  await Bun.sleep(350);
  await api.send({ ids: [id], text: "FAST second" });
  await Bun.sleep(100);
  expect(told(laptop, parent)).toEqual([]);
  gone.abort(new Error("stream gone"));
  await expect(waiting).rejects.toThrow("stream gone");
  const [first, second] = await toldOf(laptop, parent, 2);
  expect(first).toContain("codex heard: SLOW first");
  expect(second).toContain("codex heard: FAST second");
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
  await dialing.session("SLOW here", caller.id);
  const before = calls().length;
  const dial = dialing.peers.api(ALIAS, caller.self);
  dial.catch(() => {});
  await eventually(() => calls().length > before, "ssh to start");
  process.kill(calls().at(-1)!.pid, "SIGSTOP");
  expect(await dialing.updated(caller.id, 1)).toContain("claude heard: SLOW here");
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
  "turns that end while disconnected are reported (events lost: %p)",
  async (lost) => {
    const home = await machine();
    const laptop = new Laptop();
    const { id: parent, self } = await laptop.session();
    const { id } = await startRemote(laptop, home, self, "SLOW original");
    await home.pan.send({ ids: [id], text: "SLOW unrelated", delivery: "queue" });
    const nested = await startRemote(laptop, home, self, "FAST middle");
    const quiet = await startRemote(laptop, home, self, "FAST quiet");
    const failed = await startRemote(laptop, home, self, "FAST refused");
    await eventually(() => told(laptop, parent).length === 3, "the first results");
    await cut();
    const report = home.agents.world.sinks.get(failed.id)!;
    report({ type: "turn", phase: "started", error: null });
    report({ type: "turn", phase: "ended", error: "rejected" });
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
    const missed = (await toldOf(laptop, parent, lost ? 6 : 7)).slice(3).join("\n");
    expect(missed).toContain(`${failed.id} (codex, error)\nerror: rejected`);
    expect(missed.includes("codex heard: SLOW original")).toBe(!lost);
    expect(missed).toContain("codex heard: SLOW unrelated");
    expect(missed).toContain("codex heard: [pan] worker update:");
    expect(missed).not.toContain(quiet.id);
  },
  30_000,
);

test.each([
  ["over", 5],
  ["still running", 4000],
])(
  "a missed result is told without the compaction after it, %s on reconnect",
  async (_, ms) => {
    const home = await machine();
    await home.pan.settings({ compactAt: 80 });
    const { world } = home.agents;
    world.compaction.ms = ms;
    const laptop = new Laptop();
    const { id: parent, self } = await laptop.session();
    const { id } = await startRemote(laptop, home, self, "SLOW FULL original");
    await cut();
    await eventually(() => world.sent.some((m) => m.text === "/compact"), "the compaction");
    if (ms < 100) await idleThere(home, id, 2);
    await overflow(home);
    await setNetwork({ down: false });
    const [result] = await toldOf(laptop, parent, 1);
    expect(result).toContain("(codex, idle)\ncodex heard: SLOW FULL original");
    const { session } = await home.pan.detail(id);
    expect(session.state).toBe(ms < 100 ? "idle" : "running");
  },
  30_000,
);

test("a failure after a compaction doesn't bring the old answer back after a gap", async () => {
  const home = await machine();
  await home.pan.settings({ compactAt: 80 });
  const laptop = new Laptop();
  const { id: parent, self } = await laptop.session();
  const { id } = await startRemote(laptop, home, self, "SLOW FULL original");
  await toldOf(laptop, parent, 1);
  await idleThere(home, id, 2);
  const report = home.agents.world.sinks.get(id)!;
  report({ type: "turn", phase: "started", error: null });
  report({ type: "turn", phase: "ended", error: "rejected" });
  await toldOf(laptop, parent, 2);
  await cut();
  await overflow(home);
  await setNetwork({ down: false });
  await Bun.sleep(700);
  await toldOf(laptop, parent, 2);
}, 30_000);

test("prompts answered while disconnected aren't reported, one still open is, once; a wait ends", async () => {
  const home = await machine();
  const laptop = new Laptop();
  const { id: parent, self } = await laptop.session();
  const answered = await startRemote(laptop, home, self, "FAST a");
  const open = await startRemote(laptop, home, self, "FAST b");
  const missed = await startRemote(laptop, home, self, "FAST c");
  await toldOf(laptop, parent, 3);
  await idleHere(laptop, parent);
  await laptop.pan.send({ ids: [parent], text: "SLOW busy" });
  const { api } = answered;
  await api.send({ ids: [answered.id, open.id], text: "PERMIT ask" });
  await api.send({ ids: [missed.id], text: "SLOW PERMIT later" });
  await eventually(async () => (await home.pan.pending()).length === 2, "both prompts");
  const waiting = api.wait({ ids: [open.id, missed.id], mode: "any" });
  waiting.catch(() => {});
  await Bun.sleep(50);
  await cut();
  await expect(waiting).rejects.toThrow(
    new RegExp(`connection to ${ALIAS} lost.*started or messaged.*updates`, "u"),
  );
  await home.pan.answer({ sessionId: answered.id, promptId: "p1", optionId: "allow" });
  await eventually(async () => (await home.pan.pending()).length === 2, "the missed prompt");
  await home.pan.answer({ sessionId: missed.id, promptId: "p1", optionId: "allow" });
  await Bun.sleep(300);
  expect(told(laptop, parent)).toHaveLength(3);
  await setNetwork({ down: false });
  const all = (await toldOf(laptop, parent, 6)).slice(3).join("\n");
  expect(all).toContain("codex heard: PERMIT ask (allow)");
  expect(all).toContain("codex heard: SLOW PERMIT later (allow)");
  expect(all).toContain(`${open.id} (codex, waiting)\nwaiting on user prompt`);
}, 30_000);

test("prompts whose events were lost are reported once, and the answers after them", async () => {
  const home = await machine();
  showLate(home);
  const theirs = await home.pan.start({
    agents: [{ profile: "codex" }],
    cwd: home.checkout,
    text: "FAST theirs",
  });
  const laptop = new Laptop();
  const { id: parent, self } = await laptop.session();
  const { api, id } = await startRemote(laptop, home, self, "LATE PERMIT mine");
  const ids = [id, theirs.sessions[0]!.id];
  await api.send({ ids: [ids[1]!], text: "LATE PERMIT mine" });
  await cut();
  await eventually(async () => (await home.pan.pending()).length === 2, "the prompts");
  await overflow(home);
  await setNetwork({ down: false });
  await toldOf(laptop, parent, 2);
  for (const sessionId of ids) {
    await home.pan.answer({ sessionId, promptId: "p1", optionId: "allow" });
  }
  const results = (await toldOf(laptop, parent, 4)).slice(2);
  for (const result of results) expect(result).toContain("codex heard: LATE PERMIT mine");
}, 30_000);

test("after a restart there, sessions with anything new are reported as cut, and no others", async () => {
  const home = await machine();
  const { codex } = home.agents.drivers;
  const { history } = codex;
  // As from Claude and agy, whose saved texts get new ids with every read.
  codex.history = async (...args) =>
    (await history(...args)).map((item) => ({ ...item, id: crypto.randomUUID() }));
  const laptop = new Laptop();
  const { id: parent, self } = await laptop.session();
  const quiet = await startRemote(laptop, home, self, "FAST quiet");
  const later = await startRemote(laptop, home, self, "FAST before");
  const running = await startRemote(laptop, home, self, "SLOW original");
  await home.pan.send({ ids: [running.id], text: "SLOW unrelated", delivery: "queue" });
  await eventually(() => told(laptop, parent).length === 2, "the first results");
  await cut();
  await home.pan.send({ ids: [later.id], text: "FAST after" });
  await idleThere(home, running.id, 2);
  await home.stop();
  await home.start();
  await setNetwork({ down: false });
  const all = (await toldOf(laptop, parent, 4)).slice(2).join("\n");
  const cutShort = "(codex, idle)\nerror: session process exited; its reply may be incomplete";
  expect(all).toContain(`${later.id} ${cutShort}\n\ncodex heard: FAST after`);
  expect(all).toContain(`${running.id} ${cutShort}\n\ncodex heard: SLOW unrelated`);
  expect(all).not.toContain(quiet.id);
}, 30_000);

test("only followed sessions are kept in memory, until they are gone", async () => {
  const home = await machine();
  const laptop = new Laptop();
  const { id: parent, self } = await laptop.session();
  const { id } = await startRemote(laptop, home, self, "FAST followed");
  await toldOf(laptop, parent, 1);
  const followed = mirrors();
  const others = await home.pan.start({
    agents: Array.from({ length: 5 }, () => ({ profile: "codex" })),
    cwd: home.checkout,
    text: "FAST unrelated",
  });
  await Bun.sleep(100);
  expect(mirrors()).toBe(followed);
  for (const session of [id, ...others.sessions.map((other) => other.id)]) {
    await home.pan.release(session);
  }
  await eventually(() => mirrors() === followed - 1, "its mirror to go");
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

/** The remote sessions this process holds in memory. */
function mirrors() {
  Bun.gc(true);
  const { nodes, nodeClassNames } = Bun.generateHeapSnapshot();
  const name = nodeClassNames.indexOf("PeerSession");
  return nodes.filter((value, at) => at % 4 === 2 && value === name).length;
}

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
