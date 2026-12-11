import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { Pan } from "../../src/core/pan.ts";
import type {
  Driver,
  DriverEvent,
  DriverPrompt,
  OpenOptions,
  PanEvent,
  Profile,
  ProviderId,
} from "../../src/types.ts";
import { fakeDrivers, tempHome, testConfig } from "../fake-driver.ts";

/**
 * Puts `<provider>` (a wrapper running test/fakes/<provider>.ts) first on PATH, so every process the drivers
 * spawn for that provider is the fake, never the real CLI. `remove` restores PATH and deletes the temp dir.
 */
export function fakeCli(provider: ProviderId) {
  const root = mkdtempSync(path.join(tmpdir(), `pan-fake-${provider}-`));
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  const script = path.join(import.meta.dir, `${provider}.ts`);
  const wrapper = path.join(bin, provider);
  writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(wrapper, 0o755);
  const saved = process.env["PATH"] ?? "";
  process.env["PATH"] = `${bin}:${saved}`;
  return {
    root,
    remove: () => {
      process.env["PATH"] = saved;
      rmSync(root, { recursive: true, force: true });
    },
  };
}

export function openOptions(profile: Profile, extra: Partial<OpenOptions> = {}): OpenOptions {
  return {
    cwd: tmpdir(),
    profile,
    resume: null,
    permissions: "ask",
    bridge: null,
    ephemeral: true,
    readOnly: false,
    model: null,
    ...extra,
  };
}

export async function until<T>(check: () => T | undefined | false, ms = 5000): Promise<T> {
  const deadline = Date.now() + ms;
  for (let value = check(); ; value = check()) {
    if (value) {
      return value;
    }
    if (Date.now() > deadline) {
      throw new Error("timed out waiting");
    }
    await Bun.sleep(5);
  }
}

/** A pan core whose sessions of the driver's provider run on that driver, and so on the fake CLI. */
export function panOn(driver: Driver) {
  const drivers = { ...fakeDrivers().drivers, [driver.provider]: driver };
  return new Pan({ config: testConfig(tempHome()), drivers });
}

/** Runs the action and returns the session it names once that session's turn ended. */
async function afterTurn(pan: Pan, act: () => Promise<string>) {
  const ended: string[] = [];
  const off = pan.subscribe((e: PanEvent) => {
    if (e.type === "turn" && e.phase === "ended") {
      ended.push(e.sessionId);
    }
  });
  const id = await act();
  await until(() => ended.includes(id));
  off();
  return pan.detail(id);
}

/** Starts a session on the profile and returns what pan shows of it once its first turn ended. */
export async function afterFirstTurn(pan: Pan, profile: string, text: string) {
  const { session } = await afterTurn(pan, async () => {
    const { sessions } = await pan.start({ agents: [{ profile: profile }], cwd: tmpdir(), text });
    return sessions[0]?.id ?? "";
  });
  return session;
}

/** Runs the action on the session and returns the last reply once the turn it started ended. */
export async function afterTurnOf(pan: Pan, id: string, act: () => Promise<void>) {
  const { items } = await afterTurn(pan, async () => {
    await act();
    return id;
  });
  return items.flatMap((i) => (i.kind === "assistant" ? [i.text] : [])).at(-1) ?? "";
}

/** Sends the text to the session and returns the last reply once the turn ended. */
export async function replyTo(pan: Pan, id: string, text: string) {
  return afterTurnOf(pan, id, async () => pan.send({ ids: [id], text }));
}

/** Driver events as a session's user sees them: replies, prompts, finished turns. */
export class Recorder {
  readonly events: DriverEvent[] = [];
  readonly sink = (event: DriverEvent) => {
    this.events.push(event);
  };

  /** Text of every assistant item, with deltas applied the way the timeline applies them. */
  replies() {
    const texts = new Map<string, string>();
    for (const event of this.events) {
      if (event.type === "item" && event.item.kind === "assistant") {
        texts.set(event.item.id, event.item.text);
      }
      if (event.type === "delta" && texts.has(event.itemId)) {
        texts.set(event.itemId, `${texts.get(event.itemId)}${event.text}`);
      }
    }
    return [...texts.values()];
  }

  async reply(count: number) {
    await until(() => this.ended() >= count);
    return this.replies().at(-1) ?? "";
  }

  async prompt(id: (prompt: DriverPrompt) => boolean) {
    return until(() => this.prompts().find(id));
  }

  prompts() {
    return this.events.flatMap((e) => (e.type === "prompt" ? [e.prompt] : []));
  }

  resolved() {
    return this.events.flatMap((e) => (e.type === "prompt_resolved" ? [e.promptId] : []));
  }

  deltas() {
    return this.events.filter((e) => e.type === "delta").length;
  }

  private ended() {
    return this.events.filter((e) => e.type === "turn" && e.phase === "ended").length;
  }
}

export function isAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
