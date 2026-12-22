import { mkdirSync, mkdtempSync } from "node:fs";
import path from "node:path";

import { INSTRUCTIONS_DEFAULTS, SESSION_BACKGROUNDS } from "../src/core/config.ts";
import { Pan } from "../src/core/pan.ts";
import type { Config, Item, NativeSession } from "../src/types.ts";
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
    permissions: "ask",
    categorizationLevel: 1,
    askProfile: "codex",
    listRefreshMs: 10_000,
    composerStyle: "classic",
    panLocation: "left",
    assistantBorder: true,
    sessionBackgrounds: SESSION_BACKGROUNDS,
    profiles: [
      { id: "claude", provider: "claude" },
      { id: "codex", provider: "codex" },
      { id: "agy", provider: "agy" },
    ],
    img: { provider: "openrouter", model: "x", dir: home },
    web: { provider: "exa" },
    mcpServers: {},
    panchestrator: { profile: "claude", maxAgents: 4, worktree: "worktree" },
    handyman: { profile: "claude", model: "haiku" },
    instructions: { ...INSTRUCTIONS_DEFAULTS, curator: "Name this session." },
    handoffChars: 10_000,
    consultChars: 40_000,
    classifierModel: "jev-test",
    worktree: "none",
    worktreeCleanup: "keep",
  };
}

export interface Seed {
  provider: string;
  session: Partial<NativeSession>;
  /** the saved transcript, shared: changing it changes what the core reads */
  items?: Item[];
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
  return { pan, world };
}
