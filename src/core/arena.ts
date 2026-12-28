import { randomInt } from "node:crypto";

import { wire } from "../shared/wire.ts";
import type {
  ArenaDecision,
  ArenaEntry,
  ArenaIdentity,
  ArenaRun,
  ArenaStart,
  ArenaSummary,
  PanEvent,
  SessionInfo,
  StartAgent,
  StartRequest,
  Worktree,
} from "../types.ts";
import { workingDiff, workingVersion } from "./branch-review.ts";
import { git } from "./files.ts";
import type { LiveSession } from "./live.ts";
import type { Store } from "./store.ts";
import type { Checkout } from "./worktree.ts";

export interface Contestant extends Pick<ArenaEntry, "label" | "reply" | "state"> {
  identity: ArenaIdentity;
  tree: Worktree;
  cleanupError?: string;
}

interface Ownership {
  owner: string | null;
}

interface BlindRun extends Ownership {
  id: string;
  prompt: string;
  entries: Contestant[];
}

interface Launch {
  open: (checkout: Checkout, agent: StartAgent) => Promise<boolean>;
  checkouts: (Checkout | null)[];
}

type Finish = (entry: Contestant, winner: boolean) => Promise<void>;

function label(index: number): string {
  const prefix = index >= 26 ? label(Math.floor(index / 26) - 1) : "";
  return prefix + String.fromCharCode(65 + (index % 26));
}

export function arenaFailure(cause: unknown) {
  const message = cause instanceof Error ? cause.message : "";
  if (message.startsWith("arena needs ")) {
    return new Error(message);
  }
  if (message.startsWith("unknown profile")) {
    return new Error("unknown arena profile");
  }
  if (message.startsWith("profile(s) not in allowedProfiles")) {
    return new Error("arena exceeds allowedProfiles");
  }
  if (message.startsWith("maxAgents")) {
    return new Error("arena exceeds maxAgents");
  }
  return new Error("arena setup failed");
}

export async function planArena({ agents, prompt, cwd, parentId }: ArenaStart) {
  if (!prompt.trim() || !Array.isArray(agents) || agents.length < 2) {
    throw new Error("arena needs a prompt and at least two agents");
  }
  const remaining = [...agents];
  const shuffled = agents.flatMap(() => remaining.splice(randomInt(remaining.length), 1));
  let pinned;
  try {
    const head = await git(cwd, ["rev-parse", "--verify", "HEAD"]);
    pinned = head.trim();
  } catch {
    throw new Error("arena needs a Git repository with a commit");
  }
  const start: StartRequest = {
    cwd,
    agents: shuffled,
    text: prompt,
    ...(parentId ? { parentId } : {}),
  };
  return { start, pinned };
}

function contestant(agent: StartAgent, tree: Worktree, index: number): Contestant {
  const { profile, model, effort } = agent;
  return {
    label: label(index),
    state: "running",
    reply: "",
    tree,
    identity: {
      profile,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      sessionId: null,
      branch: tree.branch,
      cwd: tree.cwd,
    },
  };
}

async function compare(entry: Contestant, version?: string): Promise<ArenaEntry> {
  const { tree, label, state, reply } = entry;
  const result = { label, state, reply };
  try {
    const diffVersion = await workingVersion(tree);
    if (version === diffVersion) {
      return { ...result, diffVersion };
    }
    return { ...result, diffVersion, diff: await workingDiff(tree) };
  } catch {
    return { ...result, diff: "diff unavailable" };
  }
}

function summary({ id, prompt }: BlindRun): ArenaSummary {
  return { id, prompt, revealed: false, winner: null };
}

async function blind(run: BlindRun, versions?: string[]): Promise<ArenaRun> {
  const entries = await Promise.all(run.entries.map(async (e, i) => compare(e, versions?.[i])));
  return { ...summary(run), entries };
}

function choose(run: BlindRun, req: ArenaDecision) {
  if (req.action === "stop") {
    return null;
  }
  if (req.action !== "pick") {
    throw new Error("invalid arena action");
  }
  if (run.entries.some((e) => e.state === "running")) {
    throw new Error("arena still running");
  }
  if (req.winner === null) {
    return null;
  }
  const winner = run.entries.find((e) => e.label === req.winner);
  if (!winner?.identity.sessionId || winner.state === "failed") {
    throw new Error("invalid arena winner");
  }
  return winner;
}

function stopped(entry: Contestant, live?: LiveSession) {
  if (entry.state === "running") {
    entry.state = "stopped";
  }
  if (live && entry.state === "stopped") {
    entry.reply = live.lastReply() || entry.reply;
  }
}

function update(entry: Contestant, live: LiveSession) {
  const { model, effort } = live.info;
  if (model) {
    entry.identity.model = model;
  }
  if (effort) {
    entry.identity.effort = effort;
  }
  updateState(entry, live);
}

function updateState(entry: Contestant, live: LiveSession) {
  const { state } = live.info;
  if (entry.state === "stopped") {
    stopped(entry, live);
  } else if (state === "running" && entry.state === "idle") {
    entry.state = "running";
    entry.reply = "";
  } else if (entry.state === "running" && state !== "running" && state !== "starting") {
    const states = {
      idle: "idle",
      error: "failed",
      waiting: "stopped",
      closed: "stopped",
    } as const;
    entry.state = states[state];
    entry.reply = live.lastReply();
  }
}

function prepareLaunch(req: ArenaStart, checkouts: Launch["checkouts"]) {
  return req.agents.map((agent, i) => {
    const checkout = checkouts[i];
    if (!checkout) {
      throw new Error("arena checkout failed");
    }
    return { agent, checkout, entry: contestant(agent, checkout.tree, i) };
  });
}

async function finishAll(run: BlindRun, winner: Contestant | null, finish: Finish) {
  await Promise.all(
    run.entries.map(async (entry) => {
      stopped(entry);
      try {
        await finish(entry, entry === winner);
      } catch {
        entry.cleanupError = `Cleanup failed for ${entry.tree.path} (${entry.tree.branch})`;
      }
    }),
  );
}

function accessible(run: Ownership, caller?: string) {
  return caller === undefined || run.owner === caller;
}

function savedReport({ owner: _owner, ...report }: ArenaRun & Ownership, versions?: string[]) {
  for (const [i, entry] of report.entries.entries()) {
    if (entry.diffVersion && entry.diffVersion === versions?.[i]) {
      delete entry.diff;
    }
  }
  return report;
}

export class Arenas {
  private readonly active = new Map<string, BlindRun>();
  private readonly pending = new Set<Promise<ArenaRun>>();
  private readonly busy = new Set<string>();
  private readonly bySession = new Map<string, Contestant>();
  private readonly byFolder = new Map<string, BlindRun>();
  private readonly store: Store;
  private readonly finish: Finish;

  constructor(store: Store, finish: Finish) {
    this.finish = finish;
    this.store = store;
    for (const { data } of store.blindArenas()) {
      const run = wire<BlindRun>(JSON.parse(data));
      for (const entry of run.entries) {
        stopped(entry);
      }
      this.register(run);
    }
  }

  private register(run: BlindRun) {
    this.active.set(run.id, run);
    for (const entry of run.entries) {
      this.byFolder.set(entry.tree.cwd, run);
      if (entry.identity.sessionId) {
        this.bySession.set(entry.identity.sessionId, entry);
      }
    }
  }

  private save(run: BlindRun) {
    this.store.saveArena(run.id, JSON.stringify(run));
  }

  list(caller?: string) {
    return [...this.active.values()]
      .filter((run) => accessible(run, caller))
      .toReversed()
      .map(summary);
  }

  hidden(id: string) {
    return this.bySession.has(id);
  }

  visible({ id, cwd, parentId }: SessionInfo) {
    return !this.hidden(id) && !this.byFolder.has(cwd) && !(parentId && this.hidden(parentId));
  }

  protectedTree(tree: Worktree) {
    return this.byFolder.has(tree.cwd);
  }

  attach(cwd: string, id: string) {
    const run = this.byFolder.get(cwd);
    const entry = run?.entries.find((e) => e.tree.cwd === cwd);
    if (run && entry) {
      entry.identity.sessionId = id;
      this.bySession.set(id, entry);
      this.save(run);
    }
  }

  capture(live: LiveSession, event: PanEvent, closing: boolean) {
    const entry = this.bySession.get(live.info.id);
    if (!entry) {
      return false;
    }
    const run = this.byFolder.get(live.info.cwd);
    if (run && event.type === "session") {
      const previous = entry.state;
      if (closing) {
        stopped(entry, live);
      } else {
        update(entry, live);
      }
      if (previous !== entry.state) {
        this.save(run);
      }
    }
    return true;
  }

  async launch(req: ArenaStart & Ownership, { open, checkouts }: Launch) {
    const launches = prepareLaunch(req, checkouts);
    const entries = launches.map((l) => l.entry);
    const run = {
      id: crypto.randomUUID().replaceAll("-", "").slice(0, 12),
      owner: req.owner,
      prompt: req.prompt,
      entries,
    };
    this.register(run);
    this.save(run);
    this.busy.add(run.id);
    try {
      await Promise.all(
        launches.map(async ({ agent, checkout, entry }) => {
          try {
            if (!(await open(checkout, agent))) {
              entry.state = "failed";
            }
          } catch {
            entry.state = "failed";
          }
        }),
      );
      this.save(run);
      return await blind(run);
    } finally {
      this.busy.delete(run.id);
    }
  }

  async track(operation: Promise<ArenaRun>) {
    this.pending.add(operation);
    try {
      return await operation;
    } finally {
      this.pending.delete(operation);
    }
  }

  hasWork() {
    return this.active.size > 0 || this.pending.size > 0;
  }

  async disable() {
    if (this.pending.size) {
      await Promise.allSettled(this.pending);
    }
    const runs = [...this.active.values()];
    const ids = [...this.bySession.keys()];
    await Promise.allSettled(
      runs.map(async (run) => this.end(run, { action: "stop", id: run.id })),
    );
    return ids;
  }

  private previous(req: ArenaDecision, caller?: string) {
    const saved = this.store.arenaResult(req.id);
    if (req.action === "read" && saved) {
      const result = wire<ArenaRun & Ownership>(JSON.parse(saved.data));
      if (accessible(result, caller)) {
        return savedReport(result, req.versions);
      }
    }
    throw new Error("arena unavailable or already ended");
  }

  async decide(req: ArenaDecision, caller?: string): Promise<ArenaRun> {
    const run = this.active.get(req.id);
    if (!run || !accessible(run, caller)) {
      return this.previous(req, caller);
    }
    if (req.action === "read") {
      return blind(run, req.versions);
    }
    return this.track(this.end(run, req));
  }

  private async end(run: BlindRun, req: ArenaDecision) {
    if (this.busy.has(run.id)) {
      throw new Error("arena busy");
    }
    const winner = choose(run, req);
    this.busy.add(run.id);
    try {
      await finishAll(run, winner, this.finish);
      return await this.report(run, winner);
    } finally {
      this.unregister(run);
      this.busy.delete(run.id);
    }
  }

  private async report(run: BlindRun, winner: Contestant | null) {
    const entries = await Promise.all(
      run.entries.map(async (entry) => ({
        ...(await compare(entry)),
        identity: entry.identity,
        ...(entry.cleanupError ? { cleanupError: entry.cleanupError } : {}),
      })),
    );
    const report = { ...summary(run), revealed: true, winner: winner?.label ?? null, entries };
    this.store.finishArena(run.id, JSON.stringify({ ...report, owner: run.owner }));
    return report;
  }

  private unregister(run: BlindRun) {
    for (const { tree, identity } of run.entries) {
      this.byFolder.delete(tree.cwd);
      if (identity.sessionId) {
        this.bySession.delete(identity.sessionId);
      }
    }
    this.active.delete(run.id);
  }
}
