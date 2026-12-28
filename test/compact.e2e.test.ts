import { afterAll, expect, test } from "bun:test";

import { Pan } from "../src/core/pan.ts";
import type { PanEvent } from "../src/types.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";
import { until } from "./fakes/harness.ts";

const { world, drivers } = fakeDrivers();
const pan = new Pan({ config: testConfig(tempHome(), { compactAt: 80 }), drivers });
const events: PanEvent[] = [];
pan.subscribe((event) => events.push(event));

afterAll(async () => {
  await pan.dispose();
});

async function start(text: string, parentId?: string) {
  const { sessions } = await pan.start({
    agents: [{ profile: "claude" }],
    cwd: "/work",
    text,
    ...(parentId ? { parentId } : {}),
  });
  return sessions[0]!.id;
}

function sent(id: string) {
  return world.sent.filter((s) => `${s.provider}:${s.nativeId}` === id).map((s) => s.text);
}

function turnsEnded(id: string) {
  return events.filter((e) => e.type === "turn" && e.phase === "ended" && e.sessionId === id)
    .length;
}

test("a turn ending above compactAt compacts before queued messages, one below doesn't", async () => {
  const id = await start("FULL PERMIT");
  await until(() => events.some((e) => e.type === "prompt" && e.prompt.sessionId === id));
  await pan.send({ ids: [id], text: "next", delivery: "queue" });
  await pan.answer({ sessionId: id, promptId: "p1", optionId: "allow" });
  await until(() => turnsEnded(id) === 3);
  await pan.send({ ids: [id], text: "FULL again" });
  await until(() => turnsEnded(id) === 5);
  expect(sent(id)).toEqual(["FULL PERMIT", "/compact", "next", "FULL again", "/compact"]);
});

test("off, a full context is left alone", async () => {
  await pan.settings({ compactAt: null });
  const id = await start("FULL");
  await pan.wait({ ids: [id] });
  await pan.settings({ compactAt: 80 });
  expect(sent(id)).toEqual(["FULL"]);
});

test("a context still full after compacting isn't compacted every turn", async () => {
  world.alwaysFull = true;
  const id = await start("one");
  await until(() => turnsEnded(id) === 2);
  await pan.send({ ids: [id], text: "two" });
  await until(() => turnsEnded(id) === 3);
  await Bun.sleep(30);
  world.alwaysFull = false;
  expect(sent(id)).toEqual(["one", "/compact", "two"]);
});

async function compacting(id: string) {
  await until(() => sent(id).includes("/compact"));
}

function updates(id: string) {
  return sent(id).filter((text) => text.startsWith("[pan] worker update:"));
}

test("a worker's parent gets its own reply once, as idle, while it still compacts", async () => {
  world.compaction.ms = 150;
  const parent = await start("hello");
  const worker = await start("FULL work", parent);
  await until(() => updates(parent).length === 1);
  expect(turnsEnded(worker)).toBe(1);
  expect(updates(parent)[0]).toContain("(claude, idle)\nclaude heard: FULL work");
  const { entries } = await pan.wait({ ids: [worker] });
  expect(turnsEnded(worker)).toBe(2);
  expect(entries[0]).toMatchObject({ state: "idle", reply: "claude heard: FULL work" });
  await Bun.sleep(300);
  expect(updates(parent)).toHaveLength(1);
});

test("a user's message sent while a worker compacts waits, and its reply isn't the parent's", async () => {
  const parent = await start("hello");
  const worker = await start("FULL one", parent);
  await compacting(worker);
  await pan.send({ ids: [worker], text: "two" });
  expect(turnsEnded(worker)).toBe(2);
  await until(() => turnsEnded(worker) === 3);
  await Bun.sleep(300);
  expect(updates(parent)).toHaveLength(1);
  expect(updates(parent)[0]).toContain("FULL one");
});

test("a failed compaction keeps the turn's result and lets queued messages run", async () => {
  world.compaction = { ms: 50, error: "too long", ackMs: 0 };
  const id = await start("FULL done");
  await compacting(id);
  const { entries } = await pan.wait({ ids: [id] });
  expect(entries[0]).toMatchObject({
    state: "idle",
    error: null,
    reply: "claude heard: FULL done",
  });
  const { items } = await pan.detail(id);
  expect(items.at(-1)).toMatchObject({ kind: "notice", text: "compacting failed: too long" });
  const queued = await start("FULL done");
  await compacting(queued);
  await pan.send({ ids: [queued], text: "next", delivery: "queue" });
  await until(() => sent(queued).includes("next"));
  world.compaction = { ms: 150, error: null, ackMs: 0 };
});

test("an interrupt while compacting keeps held messages from running", async () => {
  const id = await start("FULL");
  await compacting(id);
  const held = Promise.allSettled([pan.send({ ids: [id], text: "held" })]);
  await Bun.sleep(5);
  await pan.interrupt(id);
  expect((await held)[0]).toMatchObject({
    status: "rejected",
    reason: { message: expect.stringContaining("not sent: interrupted") },
  });
  expect(sent(id)).toEqual(["FULL", "/compact"]);
  expect((await pan.detail(id)).session.state).toBe("idle");
  await pan.send({ ids: [id], text: "after" });
  await until(() => sent(id).includes("after"));
});

interface TurnEnd {
  error?: string;
  interrupted?: boolean;
  windowTokens?: null;
  then?: (id: string) => unknown;
}

async function endFull({ error, interrupted, windowTokens, then }: TurnEnd) {
  const id = await start("FULL PERMIT");
  await until(() => events.some((e) => e.type === "prompt" && e.prompt.sessionId === id));
  const sink = world.sinks.get(id)!;
  const window = windowTokens === null ? null : 200_000;
  sink({ type: "meta", context: { usedTokens: 180_000, windowTokens: window } });
  sink({
    type: "turn",
    phase: "ended",
    error: error ?? null,
    ...(interrupted ? { interrupted } : {}),
  });
  await then?.(id);
  await Bun.sleep(30);
  expect(sent(id)).toEqual(["FULL PERMIT"]);
  expect(turnsEnded(id)).toBe(1);
}

test("a turn that fails, is interrupted or has no known window isn't followed by one", async () => {
  await endFull({ error: "boom" });
  await endFull({ interrupted: true });
  await endFull({ windowTokens: null });
});

test("an interrupt, release or exit just as a turn ends stops the compaction before it starts", async () => {
  await endFull({ then: async (id) => pan.interrupt(id) });
  await endFull({ then: async (id) => pan.release(id) });
  await endFull({ then: (id) => world.sinks.get(id)!({ type: "exit", error: "crashed" }) });
});

test("releasing a session as it starts to compact refuses a held message", async () => {
  let held: Promise<PromiseSettledResult<void>[]> | undefined;
  await endFull({
    then: async (id) => {
      held = Promise.allSettled([pan.send({ ids: [id], text: "held" })]);
      await pan.release(id);
    },
  });
  expect((await held)?.[0]).toMatchObject({
    status: "rejected",
    reason: { message: expect.stringContaining("not sent") },
  });
});

test("a worker released while compacting has finished its work, not failed", async () => {
  const parent = await start("hello");
  const worker = await start("FULL work", parent);
  await compacting(worker);
  await pan.release(worker);
  const { entries } = await pan.wait({ ids: [worker] });
  expect(entries[0]).toMatchObject({ error: null, reply: "claude heard: FULL work" });
  expect(
    events.filter((e) => e.type === "turn" && e.sessionId === worker && e.error !== null),
  ).toEqual([]);
});

test("a compaction that ends before it is acknowledged leaves nothing owed to the parent", async () => {
  const parent = await start("hello");
  world.compaction.ackMs = 60;
  const worker = await start("FULL one", parent);
  await compacting(worker);
  await pan.send({ ids: [worker], text: "two" });
  world.compaction.ackMs = 0;
  await until(() => sent(worker).includes("two"));
  await Bun.sleep(400);
  expect(updates(parent)).toHaveLength(1);
});

test("a process that dies while compacting refuses held messages", async () => {
  const id = await start("FULL");
  await compacting(id);
  const held = Promise.allSettled([pan.send({ ids: [id], text: "held" })]);
  await Bun.sleep(5);
  world.sinks.get(id)!({ type: "exit", error: "crashed" });
  expect((await held)[0]).toMatchObject({
    status: "rejected",
    reason: { message: expect.stringContaining("not sent: crashed") },
  });
});

test("the reply survives compacting twice in a row", async () => {
  world.compaction.ms = 5;
  const id = await start("FULL");
  await until(() => turnsEnded(id) === 2);
  await pan.runCommand({ id, name: "compact" });
  await until(() => turnsEnded(id) === 3);
  expect((await pan.wait({ ids: [id] })).entries[0]?.reply).toBe("claude heard: FULL");
});

test("an interrupted compaction does not stop later turns from compacting", async () => {
  world.compaction.ms = 150;
  const id = await start("FULL one");
  await compacting(id);
  await pan.interrupt(id);
  await until(() => turnsEnded(id) === 2);
  world.compaction.ms = 5;
  await pan.send({ ids: [id], text: "FULL two" });
  await until(() => turnsEnded(id) === 4);
  expect(sent(id)).toEqual(["FULL one", "/compact", "FULL two", "/compact"]);
});

test("lowering compactAt below a session's post-compaction use compacts again", async () => {
  world.compaction.ms = 5;
  world.alwaysFull = true;
  try {
    const id = await start("one");
    await until(() => turnsEnded(id) === 2);
    await pan.settings({ compactAt: 60 });
    await pan.send({ ids: [id], text: "two" });
    await until(() => turnsEnded(id) === 4);
    expect(sent(id)).toEqual(["one", "/compact", "two", "/compact"]);
  } finally {
    world.alwaysFull = false;
    await pan.settings({ compactAt: 80 });
  }
});

test("raising compactAt re-arms compaction once context drops below the new threshold", async () => {
  world.compaction.ms = 5;
  world.alwaysFull = true;
  try {
    const id = await start("one");
    await until(() => turnsEnded(id) === 2);
    await pan.settings({ compactAt: 90 });
    world.sinks.get(id)!({
      type: "meta",
      context: { usedTokens: 85_000, windowTokens: 100_000 },
    });
    await pan.send({ ids: [id], text: "two" });
    await until(() => turnsEnded(id) === 4);
    expect(sent(id)).toEqual(["one", "/compact", "two", "/compact"]);
  } finally {
    world.alwaysFull = false;
    await pan.settings({ compactAt: 80 });
  }
});

test("runCommand waits for an active auto-compaction before running", async () => {
  world.compaction.ms = 120;
  const id = await start("FULL");
  await compacting(id);
  const running = pan.runCommand({ id, name: "review" });
  await Bun.sleep(20);
  expect(sent(id)).toEqual(["FULL", "/compact"]);
  await running;
  expect(turnsEnded(id)).toBe(2);
  await until(() => turnsEnded(id) === 3);
  expect(sent(id)).toEqual(["FULL", "/compact", "/review"]);
});

test("compactAt and manual compaction renew compact replies and preserve the need to cancel", async () => {
  world.compaction = { ms: 5, error: null, ackMs: 0 };
  await pan.settings({ compactAt: 80 });
  const id = await start("FAST hello");
  const ids = [id];
  await pan.send({ ids, text: "FAST FULL initial", agentOutput: "compact" });
  await until(() => turnsEnded(id) === 3);
  await pan.send({ ids, text: "FAST after automatic", agentOutput: "compact" });
  expect(sent(id).at(-1)).toContain("ISO 24495");
  await pan.runCommand({ id, name: "compact" });
  await until(() => turnsEnded(id) === 5);
  await pan.send({ ids, text: "FAST after manual", agentOutput: "compact" });
  expect(sent(id).at(-1)).toContain("ISO 24495");
  await pan.runCommand({ id, name: "compact" });
  await until(() => turnsEnded(id) === 7);
  await pan.release(id);
  await pan.send({ ids, text: "FAST normal", agentOutput: "default" });
  expect(sent(id).at(-1)).toContain("Stop applying");
});
