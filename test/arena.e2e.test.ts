import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";

import { Pan } from "../src/core/pan.ts";
import type { PanEvent } from "../src/types.ts";
import { arenaRepo, git } from "./arena-fixture.ts";
import { type FakeWorld, fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";
import { until } from "./fakes/harness.ts";

const agents = [
  { profile: "work", model: "fake-opus", effort: "high" },
  { profile: "work", model: "fake-haiku" },
];
const hosts = new Set<Pan>();

afterEach(async () => {
  for (const host of hosts) await host.dispose();
  hosts.clear();
});

function fixture() {
  const { world, drivers } = fakeDrivers();
  const config = testConfig(tempHome(), { worktreeCleanup: { release: true, archive: false } });
  config.experimental = { ...config.experimental, arena: true };
  const pan = new Pan({ config, drivers });
  hosts.add(pan);
  return { pan, world, drivers, config };
}

async function changeEachTree(world: FakeWorld, cwd: string) {
  expect(new Set(world.opened.map((o) => o.cwd)).size).toBe(2);
  for (const { cwd: dir } of world.opened) {
    expect(git(dir, "rev-parse", "HEAD")).toBe(git(cwd, "rev-parse", "HEAD"));
    expect(git(dir, "branch", "--show-current")).not.toMatch(/work|claude|fake/);
    await Bun.write(dir + "/committed", "new\n");
    git(dir, "add", "committed");
    git(dir, "commit", "-qm", "change");
    await Bun.write(dir + "/original", "edited\n");
    await Bun.write(dir + "/staged", "index edit\n");
    git(dir, "add", "staged");
    await Bun.write(dir + "/draft", "draft text\n");
  }
  for (const sink of world.sinks.values()) {
    sink({
      type: "usage",
      usage: {
        source: "claude",
        label: "work",
        windows: [],
        note: null,
        error: null,
        fetchedAt: Date.now(),
      },
    });
  }
}

async function pickAndContinue(next: Pan, id: string, cwd: string, world: FakeWorld) {
  const picked = await next.arena({ action: "pick", id, winner: "B" });
  expect(picked.winner).toBe("B");
  expect(picked.entries.map((e) => e.identity?.model).sort()).toEqual(["fake-haiku", "fake-opus"]);
  const winner = picked.entries[1]!.identity!;
  expect(git(winner.cwd, "branch", "--show-current")).toBe(winner.branch);
  expect(existsSync(picked.entries[0]!.identity!.cwd)).toBe(true);
  expect(git(cwd, "log", "-1", "--format=%s")).toBe("base");
  expect((await next.sessions()).find((s) => s.id === winner.sessionId)?.model).toBe(winner.model!);
  await next.send({ ids: [winner.sessionId!], text: "FAST continue" });
  expect(world.alive).toEqual(new Set([winner.sessionId!]));
  await expect(next.arena({ action: "pick", id, winner: "A" })).rejects.toThrow();
}

test("blind through restart, compare commits, tracked and new files, pick and continue without merging", async () => {
  const { pan, world, drivers, config } = fixture();
  const cwd = await arenaRepo();
  const events: PanEvent[] = [];
  pan.subscribe((event) => events.push(event));
  const run = await pan.arena({ action: "start", cwd, agents, prompt: "FAST STEPS" });
  expect(run.entries.map((e) => e.label)).toEqual(["A", "B"]);
  await changeEachTree(world, cwd);
  expect(await pan.catalog()).toEqual({});
  expect(await pan.sessions()).toEqual([]);
  expect(await pan.groups()).toEqual([]);
  expect(await pan.searchTranscripts({ query: "STEPS" })).toEqual([]);
  expect(JSON.stringify([run, await pan.arenas()])).not.toMatch(
    /work|fake-|high|claude:|sessionId|branch/,
  );
  const hidden = [...world.alive][0]!;
  await expect(pan.detail(hidden)).rejects.toThrow();
  await pan.dispose();
  hosts.delete(pan);
  expect(events).toEqual([]);
  const next = new Pan({ config, drivers });
  hosts.add(next);
  expect(await next.sessions()).toEqual([]);
  expect((await next.arenas())[0]?.id).toBe(run.id);
  const read = await next.arena({ action: "read", id: run.id });
  for (const entry of read.entries) {
    expect(entry.identity).toBeUndefined();
    expect(entry.reply).toContain("part two");
    expect(entry.reply).not.toContain("checking files");
    expect(entry.diff).toContain("+new");
    expect(entry.diff).toContain("-base\n+edited");
    expect(entry.diff).toContain("+draft text");
    expect(entry.diff).toContain("+index edit");
  }
  await pickAndContinue(next, run.id, cwd, world);
});

test("cannot pick early, stop reveals and releases, keeping only dirty or unmerged work", async () => {
  const { pan, world } = fixture();
  const cwd = await arenaRepo();
  const { id } = await pan.arena({ action: "start", cwd, agents, prompt: "SLOW" });
  await expect(pan.arena({ action: "pick", id, winner: "A" })).rejects.toThrow();
  const [dirty, clean] = world.opened;
  await Bun.write(dirty!.cwd + "/save", "unfinished");
  const stopped = await pan.arena({ action: "stop", id });
  expect(stopped.winner).toBeNull();
  expect(stopped.entries.every((e) => e.identity?.profile === "work")).toBe(true);
  expect(world.alive.size).toBe(0);
  expect(existsSync(dirty!.cwd)).toBe(true);
  expect(existsSync(clean!.cwd)).toBe(false);
});

test("failed open stays anonymous while another finishes, no-winner cleans up", async () => {
  const { pan, drivers, world } = fixture();
  drivers.codex.open = async () => {
    throw new Error("codex-secret");
  };
  const cwd = await arenaRepo();
  const run = await pan.arena({
    action: "start",
    cwd,
    agents: [agents[0]!, { profile: "codex" }],
    prompt: "FAST",
  });
  expect(JSON.stringify(run)).not.toContain("codex");
  expect(run.entries.map((e) => e.state).sort()).toEqual(["failed", "idle"]);
  expect(world.alive.size).toBe(1);
  await pan.arena({ action: "pick", id: run.id, winner: null });
  expect(world.alive.size).toBe(0);
  expect(git(cwd, "branch", "--list", "pan/*")).toBe("");
});

test("off refuses calls and a non-repository never runs in place", async () => {
  const { pan, config, world } = fixture();
  const request = { action: "start" as const, cwd: "/tmp", agents, prompt: "FAST" };
  await expect(pan.arena(request)).rejects.toThrow();
  config.experimental.arena = false;
  await expect(pan.arenas()).rejects.toThrow(/disabled/);
  await expect(pan.arena(request)).rejects.toThrow(/disabled/);
  expect(world.opened).toEqual([]);
});

test("permission requests stop the contestant privately without granting access or notifying clients", async () => {
  const { pan, world } = fixture();
  const events: PanEvent[] = [];
  pan.subscribe((event) => events.push(event));
  const cwd = await arenaRepo();
  const { id } = await pan.arena({ action: "start", cwd, agents, prompt: "PERMIT" });
  await Bun.sleep(100);
  expect(world.alive.size).toBe(0);
  expect(await pan.pending()).toEqual([]);
  expect(await pan.sessions()).toEqual([]);
  expect(events).toEqual([]);
  const result = await pan.arena({ action: "read", id });
  expect(result.entries.map((e) => e.state)).toEqual(["stopped", "stopped"]);
  expect(JSON.stringify(result)).not.toContain("Bash");
  await pan.arena({ action: "stop", id });
});

test("a shutdown mid-turn leaves stopped candidates private and protects their worktrees from pruning", async () => {
  const { pan, world, config, drivers } = fixture();
  const cwd = await arenaRepo();
  const { id } = await pan.arena({ action: "start", cwd, agents, prompt: "SLOW" });
  await pan.dispose();
  hosts.delete(pan);
  const next = new Pan({ config, drivers });
  hosts.add(next);
  expect(await next.sessions()).toEqual([]);
  expect((await next.pruneWorktrees()).removed).toEqual([]);
  const result = await next.arena({ action: "read", id });
  expect(result.entries.map((e) => e.state)).toEqual(["stopped", "stopped"]);
  expect(world.opened.every((o) => existsSync(o.cwd))).toBe(true);
  await next.arena({ action: "pick", id, winner: "A" });
});

test("losing clean checkout goes but the unmerged commit stays on its branch", async () => {
  const { pan, world } = fixture();
  const cwd = await arenaRepo();
  const { id } = await pan.arena({ action: "start", cwd, agents, prompt: "FAST" });
  for (const { cwd: dir } of world.opened) {
    await Bun.write(dir + "/committed", "saved\n");
    git(dir, "add", "committed");
    git(dir, "commit", "-qm", "work");
  }
  const report = await pan.arena({ action: "pick", id, winner: "A" });
  const loser = report.entries[1]!.identity!;
  expect(existsSync(loser.cwd)).toBe(false);
  expect(git(cwd, "log", "-1", "--format=%s", loser.branch)).toBe("work");
  expect(existsSync(report.entries[0]!.identity!.cwd)).toBe(true);
});

test("turning arena off stops contestants, publishes sessions and keeps changed work", async () => {
  const { pan, world } = fixture();
  const cwd = await arenaRepo();
  const { id } = await pan.arena({ action: "start", cwd, agents, prompt: "SLOW" });
  const [dirty, clean] = world.opened;
  await Bun.write(dirty!.cwd + "/save", "unfinished");
  const events: PanEvent[] = [];
  pan.subscribe((event) => events.push(event));
  const ids = new Set(world.alive);
  await pan.settings({ "experimental.arena": false });
  expect(world.alive.size).toBe(0);
  expect(events.filter((e) => e.type === "turn")).toEqual([]);
  expect(new Set(events.filter((e) => e.type === "session").map((e) => e.session.id))).toEqual(ids);
  expect(new Set((await pan.sessions()).map((s) => s.id))).toEqual(ids);
  expect(await Bun.file(dirty!.cwd + "/save").text()).toBe("unfinished");
  expect(existsSync(clean!.cwd)).toBe(false);
  await expect(pan.arena({ action: "read", id })).rejects.toThrow(/disabled/);
  await pan.settings({ "experimental.arena": true });
  const report = await pan.arena({ action: "read", id });
  expect(report.revealed).toBe(true);
  expect(report.winner).toBeNull();
  expect(report.entries.every((e) => e.state === "stopped")).toBe(true);
});

test("starting with arena off reveals saved sessions and leaves kept checkouts available to prune", async () => {
  const { pan, config, drivers } = fixture();
  const cwd = await arenaRepo();
  const { id } = await pan.arena({ action: "start", cwd, agents, prompt: "FAST" });
  await pan.dispose();
  hosts.delete(pan);
  config.experimental.arena = false;
  config.worktreeCleanup.release = false;
  const next = new Pan({ config, drivers });
  hosts.add(next);
  expect(await next.sessions()).toHaveLength(2);
  expect((await next.pruneWorktrees()).removed).toHaveLength(2);
  await next.settings({ "experimental.arena": true });
  expect(await next.arenas()).toEqual([]);
  expect((await next.arena({ action: "read", id })).revealed).toBe(true);
});

test("a failed branch deletion cannot block disabling, including another arena still starting", async () => {
  const { pan, world } = fixture();
  const cwd = await arenaRepo();
  const { id } = await pan.arena({ action: "start", cwd, agents, prompt: "FAST" });
  const branch = git(world.opened[0]!.cwd, "branch", "--show-current");
  await Bun.write(cwd + "/.git/refs/heads/" + branch + ".lock", "");
  const starting = pan.arena({ action: "start", cwd, agents, prompt: "SLOW" });
  const settings = await pan.settings({ "experimental.arena": false });
  const second = await starting;
  expect(settings["experimental.arena"]).toBe(false);
  expect(world.alive.size).toBe(0);
  expect(await pan.sessions()).toHaveLength(4);
  expect(git(cwd, "branch", "--list", "pan/*")).toBe(branch);
  await pan.settings({ "experimental.arena": true });
  expect(await pan.arenas()).toEqual([]);
  for (const run of [id, second.id]) {
    expect((await pan.arena({ action: "read", id: run })).revealed).toBe(true);
  }
});

test("the swarm map reports a normal spawn but no event names a blind contestant", async () => {
  const { pan, world } = fixture();
  await pan.settings({ "experimental.swarmMap": true });
  const cwd = await arenaRepo();
  const request = { cwd, agents: [{ profile: "codex" }], text: "FAST" };
  const parentId = (await pan.start(request)).sessions[0]!.id;
  const events: PanEvent[] = [];
  pan.subscribe((event) => events.push(event));
  const child = (await pan.start({ ...request, parentId })).sessions[0]!.id;
  await pan.arena({ action: "start", cwd, agents, parentId, prompt: "FAST" });
  expect(events.filter((e) => e.type === "swarm" && e.kind === "spawn")).toEqual([
    { type: "swarm", kind: "spawn", from: parentId, to: child },
  ]);
  const contestants = [...world.alive].filter((id) => id !== parentId && id !== child);
  expect(contestants).toHaveLength(2);
  for (const id of contestants) {
    expect(JSON.stringify(events)).not.toContain(id);
  }
});

test("a failed cleanup reveals and preserves a pick and warns about the retained worktree", async () => {
  const { pan, world } = fixture();
  const cwd = await arenaRepo();
  const { id } = await pan.arena({ action: "start", cwd, agents, prompt: "FAST" });
  for (const tree of world.opened) {
    git(cwd, "worktree", "lock", tree.cwd);
  }
  const picked = await pan.arena({ action: "pick", id, winner: "B" });
  const loser = picked.entries[0]!;
  expect(loser.cleanupError).toContain(loser.identity!.cwd);
  expect(existsSync(loser.identity!.cwd)).toBe(true);
  expect(await pan.sessions()).toHaveLength(2);
  expect(await pan.arenas()).toEqual([]);
  await expect(pan.arena({ action: "stop", id })).rejects.toThrow();
  expect((await pan.arena({ action: "read", id })).winner).toBe("B");
});

test("a locked ref cannot keep a stopped run blind or lose its cleanup warning", async () => {
  const { pan, world } = fixture();
  const cwd = await arenaRepo();
  const { id } = await pan.arena({ action: "start", cwd, agents, prompt: "FAST" });
  const path = world.opened[0]!.cwd;
  const branch = git(path, "branch", "--show-current");
  await Bun.write(cwd + "/.git/refs/heads/" + branch + ".lock", "");
  const stopped = await pan.arena({ action: "stop", id });
  expect(stopped.revealed).toBe(true);
  expect(await pan.sessions()).toHaveLength(2);
  const saved = await pan.arena({ action: "read", id });
  expect(saved.entries.find((e) => e.identity?.branch === branch)?.cleanupError).toContain(path);
  expect(git(cwd, "branch", "--list", "pan/*")).toBe(branch);
});

test("a spontaneous second turn blocks picking and replaces the first reply", async () => {
  const { pan, world } = fixture();
  const cwd = await arenaRepo();
  const { id } = await pan.arena({ action: "start", cwd, agents, prompt: "FAST" });
  const [send] = world.sinks.values();
  send!({ type: "turn", phase: "started", error: null });
  const mid = await pan.arena({ action: "read", id });
  expect(mid.entries.map((e) => e.state)).toContain("running");
  await expect(pan.arena({ action: "pick", id, winner: "A" })).rejects.toThrow("running");
  send!({ type: "item", item: { id: "q", kind: "user", text: "again", at: Date.now() } });
  send!({ type: "item", item: { id: "a", kind: "assistant", text: "updated", at: Date.now() } });
  send!({ type: "turn", phase: "ended", error: null });
  const end = await pan.arena({ action: "pick", id, winner: "B" });
  expect(end.entries.map((e) => e.reply)).toContain("updated");
});

test("stopping an unfinished turn retains the partial reply", async () => {
  const { pan, world } = fixture();
  const cwd = await arenaRepo();
  const { id } = await pan.arena({ action: "start", cwd, agents, prompt: "SLOW" });
  for (const send of world.sinks.values()) {
    send({ type: "item", item: { id: "a", kind: "assistant", text: "partial", at: Date.now() } });
  }
  const end = await pan.arena({ action: "stop", id });
  expect(end.entries.map((e) => e.reply)).toEqual(["partial", "partial"]);
});

test("disabling keeps contestants hidden until their interrupted processes and report finish", async () => {
  const { pan, world, drivers } = fixture();
  const cwd = await arenaRepo();
  const { open } = drivers.claude;
  let closing = false;
  let hold = true;
  drivers.claude.open = async (opts, sink) => {
    const handle = await open(opts, sink);
    const close = handle.close.bind(handle);
    handle.close = async () => {
      closing = true;
      while (hold) await Bun.sleep(5);
      await close();
    };
    return handle;
  };
  const { id } = await pan.arena({ action: "start", cwd, agents, prompt: "SLOW" });
  for (const send of world.sinks.values()) {
    send({
      type: "item",
      item: { id: "a", kind: "assistant", text: "interrupted", at: Date.now() },
    });
  }
  const disable = pan.settings({ "experimental.arena": false });
  try {
    await until(() => closing);
    expect(await pan.sessions()).toEqual([]);
  } finally {
    hold = false;
    await disable;
  }
  expect(await pan.sessions()).toHaveLength(2);
  await pan.settings({ "experimental.arena": true });
  const end = await pan.arena({ action: "read", id });
  expect(end.entries[0]!.reply).toBe("interrupted");
});

test("a failed provider open discards bootstrap output and reveals no driver diagnostics", async () => {
  const { pan, drivers, config } = fixture();
  const cwd = await arenaRepo();
  config.permissions = "full";
  const setup = { commands: [["touch", "bootstrapped"]] };
  await Bun.write(config.home + "/bootstrap.json", JSON.stringify({ [cwd]: setup }));
  let failed = "";
  drivers.codex.open = async (opts) => {
    failed = opts.cwd;
    throw new Error("codex-secret");
  };
  const run = await pan.arena({
    action: "start",
    cwd,
    prompt: "FAST",
    agents: [agents[0]!, { profile: "codex" }],
  });
  expect(JSON.stringify(run)).not.toContain("codex-secret");
  expect(failed).not.toBe("");
  expect(existsSync(failed)).toBe(false);
  expect(git(cwd, "branch", "--list", "pan/*").split("\n")).toHaveLength(1);
});

test("polls omit unchanged patches and refresh a modified untracked file", async () => {
  const { pan, world } = fixture();
  const cwd = await arenaRepo();
  const { id } = await pan.arena({ action: "start", cwd, agents, prompt: "FAST" });
  const path = world.opened[0]!.cwd + "/draft";
  await Bun.write(path, "one");
  const read = await pan.arena({ action: "read", id });
  const versions = read.entries.map((entry) => entry.diffVersion ?? "");
  const same = await pan.arena({ action: "read", id, versions });
  expect(same.entries.every((e) => !("diff" in e))).toBe(true);
  await Bun.write(path, "two");
  const changed = await pan.arena({ action: "read", id, versions });
  expect(changed.entries.filter((e) => "diff" in e)).toHaveLength(1);
  expect(JSON.stringify(changed)).toContain("+two");
  expect(JSON.stringify(await pan.arena({ action: "read", id }))).toContain("+two");
  await pan.arena({ action: "pick", id, winner: "B" });
  const latest = changed.entries.map((entry) => entry.diffVersion ?? "");
  const revealed = await pan.arena({ action: "read", id, versions: latest });
  expect(
    revealed.entries.find((e) => e.identity?.cwd === world.opened[0]!.cwd)?.diff,
  ).toBeUndefined();
});

test("only the newest twenty decisions survive, ordered by finish time, with open runs intact", async () => {
  const { pan, config } = fixture();
  config.worktreeCleanup.release = false;
  const cwd = await arenaRepo();
  const request = { action: "start" as const, cwd, agents, prompt: "FAST" };
  const open = await pan.arena(request);
  const last = await pan.arena(request);
  const finished: string[] = [];
  for (let i = 0; i < 20; i++) {
    const { id } = await pan.arena(request);
    await pan.arena({ action: "stop", id });
    finished.push(id);
  }
  await pan.arena({ action: "stop", id: last.id });
  await expect(pan.arena({ action: "read", id: finished[0]! })).rejects.toThrow();
  expect((await pan.arena({ action: "read", id: finished[1]! })).revealed).toBe(true);
  expect((await pan.arena({ action: "read", id: last.id })).revealed).toBe(true);
  expect((await pan.arena({ action: "read", id: open.id })).revealed).toBe(false);
}, 30000);
