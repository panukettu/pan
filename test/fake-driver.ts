import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";

import { INSTRUCTIONS_DEFAULTS, SESSION_BACKGROUNDS } from "../src/core/config.ts";
import { toolItem } from "../src/core/items.ts";
import { stripOrchestratorItem } from "../src/core/prompts.ts";
import { itemMatches } from "../src/core/search.ts";
import { EXPERIMENTAL_DEFAULTS } from "../src/shared/settings.ts";
import type {
  Config,
  Driver,
  DriverSink,
  Handle,
  Input,
  Item,
  NativeSession,
  OpenOptions,
  ProviderId,
  SessionCommand,
  SessionModel,
  SessionSettings,
  TextItem,
} from "../src/types.ts";

export interface FakeWorld {
  opened: OpenOptions[];
  sent: { provider: ProviderId; nativeId: string; text: string; images: string[] }[];
  saved: Map<string, { session: NativeSession; items: Item[] }>;
  /** `provider:nativeId` of every handle whose process has not closed or crashed */
  alive: Set<string>;
  /** by `provider:nativeId`: reports events the provider sends on its own */
  sinks: Map<string, DriverSink>;
  /** `provider:nativeId` whose next send throws once */
  failNextSend: Set<string>;
  /** agents accept a message into the running turn */
  steers: boolean;
  /** every turn reports a full context, a compacted one too */
  alwaysFull: boolean;
  /** how long a `/compact` turn runs, the error it ends with, and how long after that it is acknowledged */
  compaction: { ms: number; error: string | null; ackMs: number };
}

const CLOSE_MS = 20;
const SLOW_MS = 300;

function item(kind: "user" | "assistant", text: string): TextItem {
  return { id: crypto.randomUUID(), kind, text, at: Date.now() };
}

/** What a fake reply reports of its context window. */
export const FAKE_CONTEXT = { usedTokens: 900, windowTokens: 200_000 };
const FULL_CONTEXT = { usedTokens: 180_000, windowTokens: 200_000 };

/**
 * Offers /compact and /review, which run like a message of their text. Replies "<provider> heard: <text>" (its first 40 characters, all of it on VERBATIM); emits intermediate assistant + tool steps and a two-part final answer on STEPS; asks permission first when the text contains PERMIT, rejects the send on
 * BADSEND, exits mid-turn on CRASH, finishes the turn before `send` resolves on FAST, reports a 90% full context on FULL and replies after SLOW_MS on SLOW. Closing takes a moment and
 * reports the exit itself, like a real process; a send into a closing handle fails.
 */
const FAKE_MODELS: SessionModel[] = [
  { name: "fake-opus", label: "Fake Opus", id: "fake-opus-1", efforts: ["low", "high", "max"] },
  { name: "fake-haiku", label: "Fake Haiku", id: "fake-haiku-1", efforts: [] },
];

const FAKE_COMMANDS: SessionCommand[] = [
  { name: "compact", description: "summarize the conversation", hint: "[focus]" },
  { name: "review", description: "review the changes", hint: "" },
];

interface Permit {
  promptId: string;
  resolve: (optionId: string) => void;
}

class FakeHandle implements Handle {
  readonly nativeId: string;
  private readonly provider: ProviderId;
  private readonly sink: DriverSink;
  private readonly world: FakeWorld;
  private readonly cwd: string;
  private permit: Permit | null = null;
  private promptCount = 0;
  private closing = false;
  /** an ephemeral session the provider doesn't save */
  private readonly unsaved: boolean;
  private compacting = false;

  constructor(provider: ProviderId, opts: OpenOptions, sink: DriverSink, world: FakeWorld) {
    this.provider = provider;
    this.nativeId = opts.resume ?? crypto.randomUUID();
    this.sink = sink;
    this.world = world;
    this.cwd = opts.cwd;
    this.unsaved = opts.ephemeral;
    world.alive.add(this.key());
    world.sinks.set(this.key(), sink);
    sink({ type: "commands", commands: FAKE_COMMANDS });
    sink({ type: "models", models: FAKE_MODELS });
  }

  async send(input: Input) {
    if (input.text.includes("BADSEND") || this.world.failNextSend.delete(this.key())) {
      throw new Error("send failed");
    }
    if (this.closing) {
      throw new Error("send into a closing handle");
    }
    if (this.compacting) {
      throw new Error("send into a compacting handle");
    }
    const images = input.images ?? [];
    this.world.sent.push({
      provider: this.provider,
      nativeId: this.nativeId,
      text: input.text,
      images,
    });
    const user = item("user", input.text);
    this.record(user);
    this.sink({ type: "item", item: user });
    this.sink({ type: "turn", phase: "started", error: null });
    if (input.text.includes("FAST")) {
      this.finish(input.text, "");
      return;
    }
    void (input.text === "/compact" ? this.compact() : this.reply(input.text));
  }

  canSteer() {
    return this.world.steers;
  }

  async steer({ text, images = [] }: Input) {
    if (this.world.failNextSend.delete(this.key())) {
      throw new Error("send failed");
    }
    this.world.sent.push({ provider: this.provider, nativeId: this.nativeId, text, images });
    const user = item("user", text);
    this.record(user);
    this.sink({ type: "item", item: user });
  }

  async interrupt() {
    this.compacting = false;
    this.sink({ type: "turn", phase: "ended", error: "interrupted" });
  }

  async configure(settings: SessionSettings) {
    this.sink({ type: "meta", ...settings });
  }

  async runCommand(name: string, args: string) {
    const text = `/${name} ${args}`.trim();
    await this.send({ text });
    this.compacting = text === "/compact";
    const { ms, ackMs } = this.world.compaction;
    if (this.compacting && ackMs) {
      await Bun.sleep(ms + ackMs);
    }
  }

  private async compact() {
    const { ms, error } = this.world.compaction;
    await Bun.sleep(ms);
    if (!this.compacting || this.closing) {
      return;
    }
    this.compacting = false;
    if (error) {
      this.sink({ type: "turn", phase: "ended", error });
      return;
    }
    this.finish("/compact", "");
  }

  async answer(promptId: string, optionId: string) {
    const { permit } = this;
    if (!permit || permit.promptId !== promptId) {
      throw new Error(`no pending request ${promptId}`);
    }
    this.permit = null;
    this.sink({ type: "prompt_resolved", promptId });
    permit.resolve(optionId);
  }

  async close() {
    this.closing = true;
    await Bun.sleep(CLOSE_MS);
    this.world.alive.delete(this.key());
    this.sink({ type: "exit", error: null });
  }

  private async reply(text: string) {
    await Bun.sleep(text.includes("SLOW") ? SLOW_MS : 5);
    if (this.closing) {
      return;
    }
    if (text.includes("CRASH")) {
      this.world.alive.delete(this.key());
      this.sink({ type: "exit", error: "crashed" });
      return;
    }
    let suffix = "";
    if (text.includes("PERMIT")) {
      const optionId = await this.requestPermission();
      suffix = ` (${optionId})`;
      if (text.includes("PERMIT_SLOW")) {
        await Bun.sleep(40);
      }
    }
    this.finish(text, suffix);
  }

  private async requestPermission() {
    this.promptCount += 1;
    const promptId = `p${this.promptCount}`;
    return new Promise<string>((resolve) => {
      this.permit = { promptId, resolve };
      this.sink({
        type: "prompt",
        prompt: {
          id: promptId,
          kind: "permission",
          title: "Bash",
          detail: "rm -rf build",
          options: [
            { id: "allow", label: "Allow", kind: "allow" },
            { id: "deny", label: "Deny", kind: "deny" },
          ],
          at: Date.now(),
        },
      });
    });
  }

  private emitStep(entry: Item) {
    this.sink({ type: "item", item: entry });
    this.record(entry);
  }

  private emitSteps() {
    this.emitStep(item("assistant", "checking files..."));
    this.emitStep(
      toolItem({
        id: crypto.randomUUID(),
        name: "Read",
        action: "read",
        input: { path: "src/app.ts" },
        status: "done",
        output: "ok",
      }),
    );
    this.emitStep(item("assistant", "running tests..."));
    this.emitStep(
      toolItem({
        id: crypto.randomUUID(),
        name: "Bash",
        action: "run",
        input: { command: "bun test" },
        status: "done",
        output: "pass",
      }),
    );
  }

  private finish(text: string, suffix: string) {
    const withSteps = text.includes("STEPS");
    if (withSteps) {
      this.emitSteps();
    }
    const answer = item("assistant", "");
    this.sink({ type: "item", item: answer });
    this.sink({ type: "delta", itemId: answer.id, text: `${this.provider} heard: ` });
    const heard = text.includes("VERBATIM") ? text : text.slice(0, 40);
    this.sink({ type: "delta", itemId: answer.id, text: `${heard}${suffix}` });
    this.record({ ...answer, text: `${this.provider} heard: ${heard}${suffix}` });
    if (withSteps) {
      this.emitStep(item("assistant", "part two"));
    }
    if (text === "/compact") {
      this.sink({ type: "meta", context: { ...FAKE_CONTEXT, usedTokens: 0 } });
    }
    const full = this.world.alwaysFull || text.includes("FULL");
    const context = full ? FULL_CONTEXT : FAKE_CONTEXT;
    this.sink({ type: "meta", title: `title ${this.provider}`, context });
    this.sink({ type: "turn", phase: "ended", error: null });
  }

  private key() {
    return `${this.provider}:${this.nativeId}`;
  }

  private record(entry: Item) {
    if (this.unsaved) {
      return;
    }
    const key = this.key();
    const saved = this.world.saved.get(key) ?? {
      session: {
        nativeId: this.nativeId,
        title: "saved",
        lastMessage: "",
        cwd: this.cwd,
        updatedAt: Date.now(),
        model: null,
        effort: null,
        context: null,
        busyElsewhere: false,
      },
      items: [],
    };
    saved.items.push(entry);
    saved.session.updatedAt = Date.now();
    this.world.saved.set(key, saved);
  }
}

const USAGE_LABEL: Record<ProviderId, string> = {
  claude: "Claude Code",
  codex: "Codex",
  agy: "Antigravity",
};

function fakeDriver(provider: ProviderId, world: FakeWorld): Driver {
  const mine = () => [...world.saved.entries()].filter(([k]) => k.startsWith(`${provider}:`));
  return {
    provider,
    list: async () => mine().map(([, v]) => v.session),
    history: async (nativeId) => world.saved.get(`${provider}:${nativeId}`)?.items ?? [],
    search: async ({ nativeIds, pattern, orchestrators }) =>
      nativeIds.flatMap((nativeId) => {
        const items = world.saved.get(`${provider}:${nativeId}`)?.items ?? [];
        const visible = orchestrators?.has(nativeId) ? stripOrchestratorItem(items) : items;
        return itemMatches(nativeId, visible, pattern);
      }),
    open: async (opts, sink) => {
      world.opened.push(opts);
      return new FakeHandle(provider, opts, sink, world);
    },
    usage: async (profile) => ({
      source: profile.provider,
      label: USAGE_LABEL[profile.provider],
      windows: [{ label: "week", usedPercent: 42, resetsAt: null }],
      note: null,
      error: null,
      fetchedAt: Date.now(),
    }),
    terminal: (nativeId) => [provider, "--resume", nativeId],
    remove:
      provider === "agy"
        ? null
        : async (nativeId) => {
            world.saved.delete(`${provider}:${nativeId}`);
          },
    dispose: async () => {},
  };
}

export function fakeDrivers() {
  const world: FakeWorld = {
    opened: [],
    sent: [],
    saved: new Map(),
    sinks: new Map(),
    alive: new Set(),
    failNextSend: new Set(),
    steers: false,
    alwaysFull: false,
    compaction: { ms: 5, error: null, ackMs: 0 },
  };
  const drivers: Record<ProviderId, Driver> = {
    claude: fakeDriver("claude", world),
    codex: fakeDriver("codex", world),
    agy: fakeDriver("agy", world),
  };
  return { world, drivers };
}

const TEMP_ROOT = path.join(import.meta.dir, "..", ".agent-temp");
const homes: string[] = [];

/** A fresh pan home under the repo's .agent-temp (never ~/.pan); test/setup.ts removes it after the run. */
export function tempHome(prefix = "pan-test-") {
  mkdirSync(TEMP_ROOT, { recursive: true });
  const home = mkdtempSync(path.join(TEMP_ROOT, prefix));
  homes.push(home);
  return home;
}

export function removeTempHomes() {
  for (const home of homes.splice(0)) {
    rmSync(home, { recursive: true, force: true });
  }
}

export function testConfig(home: string, extra: Partial<Config> = {}): Config {
  return {
    home,
    port: 0,
    bridge: true,
    experimental: EXPERIMENTAL_DEFAULTS,
    permissions: "ask",
    categorizationLevel: 1,
    askProfile: "codex",
    listRefreshMs: 10_000,
    composerStyle: "classic",
    panLocation: "left",
    assistantBorder: true,
    agentOutput: "default",
    midTurn: "queue",
    sessionBackgrounds: SESSION_BACKGROUNDS,
    profiles: [
      { id: "claude", provider: "claude" },
      { id: "codex", provider: "codex" },
      { id: "agy", provider: "agy" },
      { id: "work", provider: "claude" },
    ],
    img: { provider: "openrouter", model: "x", dir: home },
    web: { provider: "exa" },
    mcpServers: {},
    remoteHosts: [],
    panchestrator: { profile: "claude", maxAgents: 4, worktree: "worktree" },
    handyman: { profile: "claude", model: "haiku" },
    instructions: { ...INSTRUCTIONS_DEFAULTS, curator: "Name this session." },
    handoffChars: 10_000,
    consultChars: 40_000,
    compactAt: null,
    classifierModel: "jev-test",
    worktree: "none",
    worktreeCleanup: { release: false, archive: false },
    ...extra,
  };
}

export function pauseOpen(driver: Driver) {
  const { open } = driver;
  let resume!: () => void;
  const paused = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const opening = new Promise<void>((resolve) => {
    driver.open = async (opts, sink) => {
      const handle = await open(opts, sink);
      resolve();
      await paused;
      return handle;
    };
  });
  return { opening, resume };
}
