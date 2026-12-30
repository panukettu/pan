import { afterEach, beforeAll, expect, test } from "bun:test";

import { toolItem } from "../src/core/items.ts";
import type { Pan } from "../src/core/pan.ts";
import type { DriverEvent, WaitRequest, WaitResult } from "../src/types.ts";
import type { FakeWorld } from "./fake-driver.ts";
import { ALIAS, eventually, Laptop, machine, setupSsh, stopAll } from "./two-machines.ts";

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

async function idle({ there }: Side, id: string) {
  await eventually(async () => {
    const { session } = await there.detail(id);
    return session.state === "idle";
  }, `${id} to finish`);
  await Bun.sleep(100);
}

async function child({ there, cwd }: Side, parentId: string, text: string) {
  const result = await there.start({ agents: [{ profile: "claude" }], cwd, text, parentId });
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

test("a turn someone else queued doesn't replace the answer", async () => {
  const updates = await both(async ({ there, start }) => {
    const id = await start("SLOW original");
    await there.send({ ids: [id], text: "SLOW unrelated", delivery: "queue" });
  });
  expect(updates).toEqual([
    expect.stringContaining("(codex, running)\ncodex heard: SLOW original"),
  ]);
}, 30_000);

test("work sent while a turn runs, or joined by someone else, is answered", async () => {
  const updates = await both(async (side) => {
    const id = await side.start("SLOW one");
    await side.ask(id, "SLOW two");
    await Bun.sleep(700);
    await side.ask(id, "SLOW three");
    await side.there.send({ ids: [id], text: "FAST joins" });
  });
  expect(updates.at(0)).toContain("codex heard: SLOW two");
  expect(updates.join("\n")).toContain("codex heard: SLOW three");
}, 30_000);

test("a worker's answers stay owed while its own worker runs, not after", async () => {
  const updates = await both(async (side) => {
    const id = await side.start("FAST middle");
    await Bun.sleep(150);
    await child(side, id, "SLOW leaf");
    await side.there.send({ ids: [id], text: "FAST hello" });
    await Bun.sleep(900);
    await side.there.send({ ids: [id], text: "FAST only for them" });
  });
  expect(updates).toHaveLength(3);
  expect(updates[1]).toContain("codex heard: FAST hello");
  expect(updates[2]).toContain("codex heard: [pan] worker update:");
}, 30_000);

test("a message queued with a nested result leaves both answers owed", async () => {
  const updates = await both(async (side) => {
    const id = await side.start("SLOW middle");
    await child(side, id, "FAST leaf");
    await side.there.send({ ids: [id], text: "SLOW hello", delivery: "queue" });
  });
  expect(updates[0]).toContain("codex heard: SLOW middle");
  expect(updates.at(-1)).toContain("codex heard: [pan] worker update:");
}, 30_000);

test("a worker that waited for its own worker owes nothing for later messages of others", async () => {
  const updates = await both(async (side) => {
    const id = await side.start("SLOW middle");
    const leaf = await child(side, id, "FAST leaf");
    await side.there.wait({ ids: [leaf], callerId: id });
    const call = { id: "w1", name: "mcp__pan__wait_sessions", action: "other" as const, input: {} };
    emit(side, id, { type: "item", item: toolItem({ ...call, status: "done" }) });
    await idle(side, id);
    await side.there.send({ ids: [id], text: "FAST only for them" });
  });
  expect(updates).toEqual([expect.stringContaining("codex heard: SLOW middle")]);
}, 30_000);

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

test("a result comes when its turn ends, before the compaction that follows", async () => {
  await both(async (side) => {
    await side.there.settings({ compactAt: 80 });
    side.world.compaction.ms = 600;
    await side.start("FULL job");
    await Bun.sleep(300);
    expect(side.updates().map(plain)).toEqual([
      expect.stringContaining("(codex, idle)\ncodex heard: FULL job"),
    ]);
  });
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

test("a failed message leaves the answer to a nested result owed", async () => {
  const updates = await both(async (side) => {
    const id = await side.start("FAST middle");
    await child(side, id, "SLOW leaf");
    await expect(side.ask(id, "BADSEND")).rejects.toThrow("send failed");
    await expect(side.there.send({ ids: [id], text: "BADSEND" })).rejects.toThrow("send failed");
  });
  expect(updates.at(-1)).toContain("codex heard: [pan] worker update:");
}, 30_000);
