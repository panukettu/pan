import { afterEach, beforeAll, expect, test } from "bun:test";

import type { Pan } from "../src/core/pan.ts";
import type { DriverEvent, WaitRequest, WaitResult } from "../src/types.ts";
import type { FakeWorld } from "./fake-driver.ts";
import { ALIAS, Laptop, machine, setupSsh, stopAll } from "./two-machines.ts";

type WaitSpec = Pick<WaitRequest, "ids" | "mode" | "timeoutSec">;

/** A parent here and the pan its workers run on: this one, or the other machine's. */
interface Side {
  there: Pan;
  world: FakeWorld;
  cwd: string;
  start: (text: string) => Promise<string>;
  ask: (id: string, text: string) => Promise<void>;
  wait: (spec: WaitSpec, signal?: AbortSignal) => Promise<WaitResult>;
  release: (id: string) => Promise<void>;
  /** keeps the parent in a turn while `steps` run */
  busy: <T>(steps: () => Promise<T>) => Promise<T>;
  updates: () => string[];
}

type Steps = (side: Side) => Promise<unknown>;

async function local(): Promise<Side> {
  const { pan, world, ...laptop } = await parentOn();
  return {
    ...laptop,
    there: pan,
    world,
    cwd: "/work",
    start: async (text) => {
      const agents = [{ profile: "codex" }];
      const result = await pan.start({ agents, cwd: "/work", text, parentId: laptop.id });
      return result.sessions[0]!.id;
    },
    ask: async (id, text) => pan.send({ ids: [id], text, callerId: laptop.id }),
    wait: async (spec, signal) => pan.wait({ ...spec, callerId: laptop.id }, signal),
    release: async (id) => pan.release(id),
  };
}

async function remote(): Promise<Side> {
  const home = await machine();
  const { peers, self, ...laptop } = await parentOn();
  const api = await peers.api(ALIAS, self);
  return {
    ...laptop,
    there: home.pan,
    world: home.agents.world,
    cwd: home.checkout,
    start: async (text) => {
      const agents = [{ profile: "codex" }];
      const result = await api.start({ agents, cwd: home.checkout, text });
      return result.sessions[0]!.id;
    },
    ask: async (id, text) => api.send({ ids: [id], text }),
    wait: async (spec, signal) => api.wait(spec, signal),
    release: async (id) => api.release(id),
  };
}

async function parentOn() {
  const laptop = new Laptop();
  const { id, self } = await laptop.session();
  return {
    id,
    self,
    pan: laptop.pan,
    peers: laptop.peers,
    world: laptop.world,
    updates: () => laptop.updates(id),
    busy: async <T>(steps: () => Promise<T>) => {
      await laptop.pan.send({ ids: [id], text: "PERMIT" });
      const result = await steps();
      const prompts = await laptop.pan.pending();
      const mine = prompts.find((p) => p.sessionId === id)!;
      await laptop.pan.answer({ sessionId: id, promptId: mine.id, optionId: "allow" });
      return result;
    },
  };
}

/** Without what differs by nature: the host and each session's own id. */
function plain(text: string) {
  return text
    .replaceAll(`${ALIAS}/`, "")
    .replaceAll(/(?<provider>claude|codex):[\w-]*/gu, "$<provider>:ID");
}

/** Waits until nothing more comes: longer than the slowest fake turn and a batch of updates. */
async function settled({ updates }: Side) {
  let seen = -1;
  while (updates().length !== seen) {
    seen = updates().length;
    await Bun.sleep(500);
  }
  return updates().map(plain);
}

async function run(side: Side, steps: Steps) {
  const result = await steps(side);
  return { result, updates: await settled(side) };
}

/** The updates the parent got, the same for a worker here and one on the other machine. */
async function both(steps: Steps) {
  const [here, there] = await Promise.all([run(await local(), steps), run(await remote(), steps)]);
  expect(there).toEqual(here);
  return here.updates;
}

async function unrelated({ there, cwd }: Side, text: string) {
  const result = await there.start({ agents: [{ profile: "claude" }], cwd, text });
  return result.sessions[0]!.id;
}

function emit({ world }: Side, id: string, event: DriverEvent) {
  world.sinks.get(id)!(event);
}

function permission(id: string): DriverEvent {
  const options = [{ id: "allow", label: "Allow", kind: "allow" as const }];
  const prompt = { id, kind: "permission" as const, title: "Bash", detail: "ls", options, at: 1 };
  return { type: "prompt", prompt };
}

beforeAll(setupSsh);
afterEach(stopAll);

test("each prompt is reported once, alike or not, and a reply after them", async () => {
  const updates = await both(async (side) => {
    const id = await side.start("SLOW asks");
    emit(side, id, permission("one"));
    await Bun.sleep(150);
    emit(side, id, permission("two"));
    await Bun.sleep(100);
    emit(side, id, { type: "prompt_resolved", promptId: "one" });
    emit(side, id, { type: "prompt_resolved", promptId: "two" });
  });
  expect(updates).toHaveLength(3);
  expect(updates[1]).toContain("waiting on user prompt: Bash: ls");
  expect(updates[2]).toContain("codex heard: SLOW asks");
}, 30_000);

test("steps, a crash, an idle exit and an interrupt read the same", async () => {
  const updates = await both(async (side) => {
    const id = await side.start("STEPS job");
    await Bun.sleep(150);
    emit(side, id, { type: "exit", error: null });
    await Bun.sleep(100);
    await side.ask(id, "CRASH");
    await Bun.sleep(150);
    await side.ask(id, "SLOW stopped");
    await side.there.interrupt(id);
  });
  expect(updates[0]).toContain("codex heard: STEPS job\n\npart two");
  expect(updates[1]).toContain("(codex, error)\nerror: crashed");
  expect(updates[2]).toContain("error: interrupted");
}, 30_000);

test("wait hands over only what settled; the rest comes as updates", async () => {
  const updates = await both(async (side) => {
    const quick = await side.start("SLOW quick");
    await Bun.sleep(150);
    const slow = await side.start("SLOW slow");
    const waits = await side.busy(async () => {
      const any = await side.wait({ ids: [quick, slow], mode: "any", timeoutSec: 5 });
      await side.ask(quick, "FAST again");
      return [any, await side.wait({ ids: [quick, slow], timeoutSec: 0.05 })];
    });
    return waits.map(({ entries, ...how }) => ({
      ...how,
      entries: entries.map(({ id: _, ...entry }) => entry),
    }));
  });
  expect(updates).toEqual([expect.stringContaining("codex heard: SLOW slow")]);
}, 30_000);

test("a result comes when its turn ends; a wait goes on through the compaction that follows", async () => {
  const { updates } = await run(await remote(), async (side) => {
    await side.there.settings({ compactAt: 80 });
    side.world.compaction.ms = 600;
    const id = await side.start("SLOW FULL one");
    expect(await side.wait({ ids: [id], timeoutSec: 0.5 })).toMatchObject({
      timedOut: true,
      entries: [{ state: "running" }],
    });
    await Bun.sleep(1000);
    await side.ask(id, "FULL two");
  });
  expect(updates).toEqual([
    expect.stringContaining("(codex, idle)\ncodex heard: SLOW FULL one"),
    expect.stringContaining("(codex, idle)\ncodex heard: FULL two"),
  ]);
}, 30_000);

test("while a wait reads a slow history, a result or a prompt ends it, and a later one is an update", async () => {
  const updates = await both(async (side) => {
    const other = await unrelated(side, "FAST other");
    await Bun.sleep(100);
    await side.there.release(other);
    const { claude } = side.there["drivers"];
    const { history } = claude;
    claude.history = async (...args) => {
      await Bun.sleep(400);
      return history(...args);
    };
    const id = await side.start("SLOW first");
    const first = await side.busy(async () => {
      const waiting = side.wait({ ids: [id, other], timeoutSec: 5 });
      await Bun.sleep(400);
      await side.ask(id, "FAST second");
      return waiting;
    });
    await Bun.sleep(300);
    const second = await side.busy(async () => {
      await side.ask(id, "SLOW PERMIT third");
      return side.wait({ ids: [id, other], timeoutSec: 0.6 });
    });
    return [first, second].map(({ entries, ...how }) => ({
      ...how,
      replies: entries.map((e) => [e.reply, e.prompt]),
    }));
  });
  expect(updates).toEqual([expect.stringContaining("codex heard: FAST second")]);
}, 30_000);
