import { mkdirSync, mkdtempSync } from "node:fs";
import path from "node:path";

import { INSTRUCTIONS_DEFAULTS, SESSION_BACKGROUNDS } from "../src/core/config.ts";
import { Pan } from "../src/core/pan.ts";
import { EXPERIMENTAL_DEFAULTS } from "../src/shared/settings.ts";
import type { Config, Item, Listener, NativeSession } from "../src/types.ts";
import { fakeDrivers } from "./fake-driver.ts";

/** Scratch homes live in the repo's .agent-temp, never in ~/.pan. */
export function tempHome(prefix = "tui-") {
  const root = path.join(import.meta.dir, "..", ".agent-temp");
  mkdirSync(root, { recursive: true });
  return mkdtempSync(path.join(root, prefix));
}

export function testConfig(home: string): Config {
  return {
    home,
    port: 0,
    bridge: false,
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
  };
}

export interface Seed {
  provider: string;
  session: Partial<NativeSession>;
  /** the saved transcript, shared: changing it changes what the core reads */
  items?: Item[];
}

/** `opened` waits until the test calls `open`. */
export function gate() {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

/** In process there is no socket to register as a reviewer with, so the core's subscribers stand in for one. */
function reviewable(pan: Pan) {
  const listeners = new Set<Listener>();
  const [subscribe, bootstrap] = [pan.subscribe.bind(pan), pan.bootstrap.bind(pan)];
  const { signal } = new AbortController();
  const emit: Listener = (event) => {
    for (const listener of listeners) listener(event);
  };
  pan.subscribe = (listener) => {
    listeners.add(listener);
    const stop = subscribe(listener);
    return () => listeners.delete(listener) && stop();
  };
  pan.bootstrap = async (input) => bootstrap(input, { signal, emit });
}

/** A core with fake drivers (offline, no provider CLIs); `seed` adds saved native sessions. */
export function fakePan(home: string, seed: Seed[] = []) {
  const { world, drivers } = fakeDrivers();
  for (const { provider, session, items = [] } of seed) {
    const nativeId = session.nativeId ?? crypto.randomUUID();
    world.saved.set(`${provider}:${nativeId}`, {
      session: {
        nativeId,
        title: "saved",
        lastMessage: "",
        cwd: home,
        updatedAt: Date.now(),
        model: null,
        effort: null,
        context: null,
        busyElsewhere: false,
        ...session,
      },
      items,
    });
  }
  const pan = new Pan({
    config: testConfig(home),
    drivers,
    amphetamine: {
      platform: "darwin",
      readLidClosed: async () => Promise.resolve(false),
      enableLidClosed: async () => Promise.resolve(true),
      disableLidClosed: async () => Promise.resolve(true),
      spawn: () => {
        let done = () => {};
        const exited = new Promise<number>((resolve) => {
          done = () => resolve(0);
        });
        return { kill: done, exited };
      },
    },
  });
  reviewable(pan);
  return { pan, world };
}
