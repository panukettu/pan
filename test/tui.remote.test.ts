import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { userInfo } from "node:os";
import nodePath from "node:path";

import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";

import { DeliveryUnknownError, NotSentError } from "../src/shared/errors.ts";
import { COMPOSER_STYLES } from "../src/shared/modes.ts";
import { TuiApp } from "../src/tui/app.ts";
import type {
  ComposerStyle,
  ConfigPatch,
  Listener,
  PanClient,
  PanEvent,
  ProviderStatus,
  RemoteHost,
  ShellRequest,
} from "../src/types.ts";
import { fakePan, tempHome } from "./tui-harness.ts";

const ALIAS = "home-macbook";
const REMOTE_USER = "remote-user";

type Fake = ReturnType<typeof fakePan>;
type Override = (...args: never[]) => Promise<unknown>;

/** The remote client as the TUI sees it: its events and calls in the test's hands. */
class Remote {
  readonly listeners: Listener[] = [];
  readonly calls = new Map<string, unknown[][]>();
  readonly overrides = new Map<string, Override>();
  /** event types the TUI never hears, as if another client's change raced this one */
  readonly dropped = new Set<PanEvent["type"]>();
  reconnects = 0;
  closes = 0;
  disconnect: PanClient["disconnect"] = (reason) =>
    this.emit({ type: "connection", state: "disconnected", ...(reason ? { reason } : {}) });

  wrap = (client: PanClient): PanClient =>
    new Proxy(client, {
      get: (target, key, receiver) => {
        const name = String(key);
        if (name === "subscribe") {
          return (listener: Listener) => this.subscribe(target, listener);
        }
        if (name === "disconnect") return this.disconnect;
        if (name === "reconnect") {
          return () => {
            this.reconnects += 1;
          };
        }
        if (name === "close") {
          return () => {
            this.closes += 1;
          };
        }
        const real: unknown = Reflect.get(target, key, receiver);
        return typeof real === "function" ? this.recorded(name, real.bind(target)) : real;
      },
    });

  count(method: string) {
    return this.calls.get(method)?.length ?? 0;
  }

  emit(event: PanEvent) {
    for (const listener of this.listeners) listener(event);
  }

  private subscribe(client: PanClient, listener: Listener) {
    this.listeners.push(listener);
    return client.subscribe((event) => {
      if (!this.dropped.has(event.type)) listener(event);
    });
  }

  private recorded(name: string, real: (...args: unknown[]) => unknown) {
    return async (...args: unknown[]) => {
      this.calls.set(name, [...(this.calls.get(name) ?? []), args]);
      const override = this.overrides.get(name);
      return override ? override(...(args as never[])) : real(...args);
    };
  }
}

interface Rig {
  home: string;
  done: Promise<void>;
  t: TestRendererSetup;
  pan: Fake["pan"];
  remote: Remote;
  patches: ConfigPatch[];
  clipboardReads: () => number;
  title: () => string;
  frame: () => Promise<string>;
  until: (check: (frame: string) => boolean, what: string, ms?: number) => Promise<string>;
}

interface RigOptions {
  height?: number;
  composerStyle?: ComposerStyle;
  homeDir?: string;
  providers?: Pick<PanClient, "providerStatus" | "updateProvider">;
  hostInfoGate?: Promise<void>;
}

const rigs: Rig[] = [];

afterEach(async () => {
  for (const r of rigs.splice(0)) {
    r.t.renderer.destroy();
    await r.pan.dispose();
    rmSync(r.home, { recursive: true, force: true });
  }
});

async function rig(width: number, options: RigOptions = {}): Promise<Rig> {
  const { height = 30, composerStyle = "classic" } = options;
  const home = tempHome("tui-remote-");
  const homeDir = options.homeDir ?? home;
  const { pan } = fakePan(home, [
    {
      provider: "codex",
      session: { title: "seeded", cwd: homeDir, updatedAt: Date.now() - 60_000 },
      items: [{ id: "saved", at: Date.now(), kind: "assistant", text: "cached answer" }],
    },
  ]);
  const t = await createTestRenderer({ width, height, exitOnCtrlC: false });
  const remote = new Remote();
  if (options.hostInfoGate) {
    remote.overrides.set("hostInfo", async () => {
      await options.hostInfoGate;
      return pan.hostInfo();
    });
  }
  if (options.providers) {
    remote.overrides.set("providerStatus", options.providers.providerStatus);
    remote.overrides.set("updateProvider", options.providers.updateProvider);
  }
  const patches: ConfigPatch[] = [];
  const host: RemoteHost = { alias: ALIAS, homeDir, username: REMOTE_USER };
  let clipboardReads = 0;
  let title = "";
  const terminal = {
    bell: () => {},
    title: (text: string) => {
      title = text;
    },
    status: () => {},
    beside: null,
    openLink: async () => {},
    clipboardImage: async () => {
      clipboardReads += 1;
      return Promise.resolve(null);
    },
  };
  const init = {
    home,
    cwd: homeDir,
    permissions: "ask" as const,
    listRefreshMs: 60_000,
    filter: "",
    composerStyle,
    panLocation: "left" as const,
    sessionBackgrounds: pan.config.sessionBackgrounds,
    assistantBorder: pan.config.assistantBorder,
    agentOutput: pan.config.agentOutput,
    midTurn: pan.config.midTurn,
    panchestrator: pan.config.panchestrator,
    remote: host,
    store: { categorized: false, categories: {}, categoryColors: {} },
    saveConfig: async (patch: ConfigPatch) => {
      patches.push(patch);
      return Promise.resolve();
    },
    saveStore: async () => Promise.resolve(),
  };
  const done = new TuiApp(remote.wrap(pan), t.renderer, init, terminal).run();
  const frame = async () => {
    await Bun.sleep(50);
    await t.renderOnce();
    return t.captureCharFrame();
  };
  const until = async (check: (frame: string) => boolean, what: string, ms = 3000) => {
    const deadline = Date.now() + ms;
    let last = "";
    while (Date.now() < deadline) {
      last = await frame();
      if (check(last)) return last;
    }
    throw new Error(`timed out waiting for ${what}:\n${last}`);
  };
  const r: Rig = {
    home,
    done,
    t,
    pan,
    remote,
    patches,
    clipboardReads: () => clipboardReads,
    title: () => title,
    frame,
    until,
  };
  rigs.push(r);
  if (options.hostInfoGate) {
    await until(() => remote.count("hostInfo") > 0, "host info requested");
  } else {
    await until((f) => f.includes("sessions (1)"), "the first frame");
  }
  return r;
}

function listHead(frame: string) {
  return frame.split("\n").find((line) => line.includes(" sessions (")) ?? "";
}

/** The composer's top border: the last one that is not the list's. */
function infoRow(frame: string) {
  return (
    frame.split("\n").findLast((line) => line.includes("╭─") && !line.includes(" sessions (")) ?? ""
  );
}

function composerRow(frame: string) {
  const row = frame.split("\n").findLast((line) => /│[›◈] /u.test(line));
  return row?.slice(row.indexOf("│")) ?? "";
}

async function type(r: Rig, text: string) {
  await r.t.mockInput.typeText(text);
  await r.until((f) => composerRow(f).includes(text), `"${text}" typed`);
}

async function submit(r: Rig, text: string) {
  await type(r, text);
  r.t.mockInput.pressEnter();
}

/** esc alone: a key pressed right after it would read as opt+key. */
async function toList(r: Rig) {
  r.t.mockInput.pressEscape();
  await r.until((f) => f.split("\n").filter(Boolean).at(-1)!.includes("enter write"), "the list");
}

/** A promise the test settles. */
function gate() {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

describe("the host alias", () => {
  test.each(COMPOSER_STYLES)(
    "%s: a 44-column terminal still names the host and its state",
    async (style) => {
      const r = await rig(44, { composerStyle: style });
      await r.until((f) => f.includes(`${ALIAS} · connected`), "the alias");
      r.remote.emit({ type: "connection", state: "reconnecting" });
      await r.until((f) => f.includes(`⚠ ${ALIAS} · reconnecting…`), "reconnecting");
    },
  );

  test("the folder shows under the remote home, the terminal title names the host", async () => {
    const r = await rig(180, { homeDir: "/srv/remote-user" });
    const frame = await r.until(
      (f) => f.includes(`${ALIAS} · ~@`) || f.includes(`${ALIAS} · ~ `),
      "home as ~",
    );
    expect(frame.split("\n").find((line) => line.includes("seeded"))).toContain("~");
    expect(r.title()).toBe(`pan · ${ALIAS}`);
  });

  test("an approval names the host on a narrow terminal", async () => {
    const r = await rig(50);
    const [session] = await r.pan.sessions();
    await r.pan.send({ ids: [session!.id], text: "PERMIT example" });
    await r.until((f) => f.includes(`[${ALIAS}] ⚠ run`), "the alias in the approval");
    expect(r.title()).toBe(`pan · ${ALIAS} · 1 waiting`);
  });
});

/** Whether `text` shows below the session list, whose rows hold each session's last message. */
function inTranscript(frame: string, text: string) {
  return frame.split("\n").some((line) => !line.startsWith("│") && line.includes(text));
}

describe("connection gating", () => {
  test("reconnecting and disconnected block sends and host actions, keep the draft and let local commands run", async () => {
    const r = await rig(120);
    r.remote.emit({ type: "connection", state: "reconnecting" });
    r.t.mockInput.pressKey("x");
    r.t.mockInput.pressKey("R");
    r.t.mockInput.pressKey("d", { meta: true });
    r.t.mockInput.pressTab({ shift: true });
    await r.until((f) => f.includes(`${ALIAS} is reconnecting…`), "the blocked notice");
    r.t.mockInput.pressTab();
    await submit(r, "hello");
    await r.until((f) => composerRow(f).includes("hello"), "the kept draft");
    r.t.mockInput.pressKey("a", { meta: true });
    r.t.mockInput.pressBackspace();
    await submit(r, "/filter seeded");
    await r.until((f) => f.includes('filter "seeded"'), "a local command");
    r.remote.emit({ type: "connection", state: "disconnected", reason: "ssh: no route to host" });
    await r.until((f) => f.includes(`✗ ${ALIAS} · disconnected`), "disconnected");
    r.t.mockInput.pressTab();
    await submit(r, "again");
    await r.until(
      (f) => f.includes(`${ALIAS} disconnected: ssh: no route to host · r retries`),
      "the reason and the retry key",
    );
    for (const method of ["send", "interrupt", "release", "archive", "configure"]) {
      expect(r.remote.count(method)).toBe(0);
    }
    await toList(r);
    r.t.mockInput.pressKey("r");
    await r.until((f) => f.includes(`reconnecting to ${ALIAS}…`), "the retry");
    expect(r.remote.reconnects).toBe(1);
  });

  test("r while reconnecting fires no calls; a reconnect syncs before actions run again", async () => {
    const r = await rig(120);
    r.remote.emit({ type: "connection", state: "reconnecting" });
    const sessions = r.remote.count("sessions");
    r.t.mockInput.pressKey("r");
    await r.until((f) => f.includes(`${ALIAS} is reconnecting…`), "the notice");
    expect(r.remote.count("sessions")).toBe(sessions);
    const held = gate();
    r.remote.overrides.set("profiles", async () => {
      await held.opened;
      return [{ id: "codex", provider: "codex" }];
    });
    r.remote.emit({ type: "connection", state: "open", resync: true });
    await r.until((f) => f.includes(`⚠ ${ALIAS} · syncing…`), "syncing");
    r.t.mockInput.pressTab();
    await submit(r, "too soon");
    await r.until((f) => f.includes(`${ALIAS} is syncing…`), "blocked while syncing");
    held.open();
    await r.until(
      (f) => f.includes(`⇄ ${ALIAS} · connected`) && f.includes("reconnected"),
      "synced",
    );
    expect(r.remote.count("send")).toBe(0);
    expect(r.remote.count("hostInfo")).toBeGreaterThan(1);
    expect(r.remote.count("gitStatus")).toBeGreaterThan(1);
    r.t.mockInput.pressEnter();
    await r.until((f) => f.includes("codex heard: too soon"), "the send after syncing");
  });

  test("a compatible release change leaves the remote TUI usable", async () => {
    const r = await rig(160);
    r.remote.emit({ type: "connection", state: "reconnecting" });
    r.remote.overrides.set("version", async () => "1.2.3");
    r.remote.emit({ type: "connection", state: "open", resync: true });
    await r.until((f) => f.includes("reconnected"), "reconnected");
    r.t.mockInput.pressTab();
    await submit(r, "/version");
    await r.until((f) => f.includes("host 1.2.3"), "independent versions");
  });

  test("an earlier reload finishing cannot unblock actions during the next reload", async () => {
    const r = await rig(140);
    const first = gate();
    const second = gate();
    const loads = r.remote.count("profiles");
    r.remote.overrides.set("profiles", async () => {
      const held = r.remote.count("profiles") === loads + 1 ? first : second;
      await held.opened;
      return [{ id: "codex", provider: "codex" }];
    });
    for (let i = 0; i < 2; i += 1) {
      r.remote.emit({ type: "connection", state: "reconnecting" });
      r.remote.emit({ type: "connection", state: "open", resync: true });
    }
    first.open();
    await r.frame();
    r.t.mockInput.pressTab();
    await submit(r, "still syncing");
    const frame = await r.frame();
    second.open();
    expect(frame).toContain(`${ALIAS} is syncing…`);
    expect(r.remote.count("send")).toBe(0);
    await r.until((f) => f.includes("reconnected"), "the latest reload");
  });

  test("a replaying reconnect replaces a transcript still loading from the previous socket", async () => {
    const r = await rig(140);
    const held = gate();
    r.remote.overrides.set("detail", async () => {
      await held.opened;
      throw new DeliveryUnknownError();
    });
    r.remote.emit({ type: "connection", state: "open", resync: true });
    await r.until(
      (f) => f.includes("syncing…") && !inTranscript(f, "cached answer"),
      "pending transcript",
    );
    r.remote.overrides.delete("detail");
    r.remote.emit({ type: "connection", state: "reconnecting" });
    r.remote.emit({ type: "connection", state: "open", resync: false });
    const frame = await r.until((f) => f.includes("reconnected"), "the second reload");
    held.open();
    expect(inTranscript(frame, "cached answer")).toBe(true);
    expect(await r.frame()).not.toContain("Delivery unknown");
  });

  test("a failed transcript reload shows the delivery error instead of reconnected", async () => {
    const r = await rig(160);
    r.remote.overrides.set("detail", async () => {
      throw new NotSentError();
    });
    r.remote.emit({ type: "connection", state: "open", resync: true });
    const frame = await r.until(
      (f) => !f.includes("syncing…") && !inTranscript(f, "cached answer"),
      "reload failure",
    );
    expect(frame).toContain("Not sent — connection closed");
    expect(frame).not.toContain("reconnected");
  });

  test.each(["reconnecting", "disconnected"] as const)(
    "browsing while %s preserves a detached transcript without fetching",
    async (state) => {
      const r = await rig(140);
      await r.pan.start({ agents: [{ profile: "claude" }], cwd: r.home, text: "second" });
      await r.until(
        (f) => f.includes("sessions (2)") && f.includes("cached answer"),
        "cached transcript",
      );
      const details = r.remote.count("detail");
      r.remote.emit({ type: "connection", state });
      r.t.mockInput.pressArrow("up");
      await r.until((f) => f.includes("claude ·"), "uncached session");
      r.t.mockInput.pressArrow("down");
      const frame = await r.until((f) => f.includes("codex ·"), "detached session");
      expect(r.remote.count("detail")).toBe(details);
      expect(frame).toContain("cached answer");
    },
  );
});

describe("delivery", () => {
  test("an acknowledged send clears the draft of the session left while sending", async () => {
    const r = await rig(140);
    await r.pan.start({ agents: [{ profile: "claude" }], cwd: r.home, text: "second" });
    await r.until((f) => f.includes("sessions (2)"), "two sessions");
    const held = gate();
    r.remote.overrides.set("send", async () => held.opened);
    r.t.mockInput.pressTab();
    await submit(r, "sent once");
    await toList(r);
    r.t.mockInput.pressArrow("up");
    await r.until((f) => f.includes("claude ·"), "claude selected");
    held.open();
    await r.frame();
    r.t.mockInput.pressArrow("down");
    const frame = await r.until((f) => f.includes("codex ·"), "codex selected");
    expect(r.remote.count("send")).toBe(1);
    expect(composerRow(frame)).not.toContain("sent once");
  });

  test("a failed filter keeps the composer focused for corrections", async () => {
    const r = await rig(140);
    r.t.mockInput.pressTab();
    await submit(r, "/filter --bad");
    await r.until((f) => f.includes("usage: /filter"), "filter error");
    r.t.mockInput.pressBackspace();
    expect(composerRow(await r.frame())).toContain("/filter --ba ");
  });

  test("delivery unknown keeps the draft, never resends, refetches the transcript on reconnect", async () => {
    const r = await rig(160);
    const held = gate();
    r.remote.overrides.set("send", async () => {
      await held.opened;
      throw new DeliveryUnknownError();
    });
    r.t.mockInput.pressTab();
    await submit(r, "deploy now");
    r.t.mockInput.pressEnter();
    await r.frame();
    held.open();
    await r.until((f) => f.includes("Delivery unknown"), "delivery unknown");
    expect(composerRow(await r.frame())).toContain("deploy now");
    expect(r.remote.count("send")).toBe(1);
    r.remote.overrides.delete("send");
    const details = r.remote.count("detail");
    r.remote.emit({ type: "connection", state: "reconnecting" });
    r.remote.emit({ type: "connection", state: "open", resync: false });
    await r.until((f) => f.includes("reconnected"), "the reload");
    expect(r.remote.count("detail")).toBe(details + 1);
    expect(r.remote.count("send")).toBe(1);
    expect(composerRow(await r.frame())).toContain("deploy now");
  });

  test("not sent keeps the draft", async () => {
    const r = await rig(120);
    r.remote.overrides.set("send", async () => Promise.reject(new NotSentError()));
    r.t.mockInput.pressTab();
    await submit(r, "keep this");
    const frame = await r.until((f) => f.includes("Not sent — connection closed"), "not sent");
    expect(composerRow(frame)).toContain("keep this");
  });

  test("a draft whose session left the host stays with it, never in the next selection", async () => {
    const r = await rig(120);
    await r.pan.start({ agents: [{ profile: "claude" }], cwd: r.home, text: "second" });
    await r.until((f) => f.includes("sessions (2)"), "two sessions");
    r.t.mockInput.pressArrow("up");
    await r.until((f) => f.includes("claude ·"), "claude selected");
    r.t.mockInput.pressTab();
    await type(r, "unsent words");
    await toList(r);
    const all = await r.pan.sessions({ limit: 300 });
    const claude = all.find((s) => s.provider === "claude")!;
    r.remote.overrides.set("sessions", async () => all.filter((s) => s.id !== claude.id));
    r.t.mockInput.pressKey("r");
    const after = await r.until(
      (f) => f.includes("sessions (1)") && f.includes("codex ·"),
      "codex",
    );
    expect(composerRow(after)).not.toContain("unsent words");
    r.remote.overrides.delete("sessions");
    r.t.mockInput.pressKey("r");
    await r.until((f) => f.includes("sessions (2)"), "claude back");
    r.t.mockInput.pressArrow("up");
    await r.until((f) => composerRow(f).includes("unsent words"), "its draft back");
  });

  test("an approval another client answered first shows as already handled", async () => {
    const r = await rig(120);
    r.remote.dropped.add("prompt_resolved");
    const [session] = await r.pan.sessions();
    await r.pan.send({ ids: [session!.id], text: "PERMIT example" });
    await r.until((f) => f.includes("⚠ run"), "the approval");
    const [prompt] = await r.pan.pending();
    await r.pan.answer({ sessionId: prompt!.sessionId, promptId: prompt!.id, optionId: "allow" });
    r.t.mockInput.pressKey("y", { ctrl: true });
    const frame = await r.until((f) => f.includes("prompt already handled"), "the stale notice");
    expect(frame).not.toContain("⚠ run");
  });
});

describe("remote mode", () => {
  test("clipboard images, native CLI, Rex panes and /editor say they are not supported; pasted paths stay text", async () => {
    const r = await rig(140);
    const spawn = spyOn(Bun, "spawn");
    r.t.mockInput.pressKey("o");
    await r.until((f) => f.includes("native CLI launch is not supported in remote mode"), "o");
    r.t.mockInput.pressKey("O");
    await r.until((f) => f.includes("Rex panes are not supported in remote mode"), "O");
    r.t.mockInput.pressTab();
    r.t.mockInput.pressKey("v", { ctrl: true });
    await r.until((f) => f.includes("clipboard images are not supported in remote mode"), "ctrl+v");
    expect(r.clipboardReads()).toBe(0);
    await r.t.mockInput.pasteBracketedText("/srv/app/main.go");
    await r.until((f) => composerRow(f).includes("/srv/app/main.go"), "the path as text");
    r.t.mockInput.pressKey("u", { ctrl: true });
    await submit(r, "/editor");
    await r.until((f) => f.includes("/editor is not supported in remote mode"), "/editor");
    expect(r.remote.count("terminal")).toBe(0);
    expect(spawn).not.toHaveBeenCalledWith(
      expect.arrayContaining(["osascript"]),
      expect.anything(),
    );
    spawn.mockRestore();
  });

  test("/cd and git status are the host's; /amphetamine shows the remote user", async () => {
    const r = await rig(160);
    mkdirSync(nodePath.join(r.home, "projects"));
    const git = { branch: "remote-main", dirty: false, upstream: true, ahead: 0, behind: 0 };
    r.remote.overrides.set("gitStatus", async () => Promise.resolve(git));
    r.t.mockInput.pressTab();
    await submit(r, "/cd projects");
    const moved = await r.until(
      (f) => listHead(f).includes(`${ALIAS} · ~/projects@remote-main ─╮`),
      "the host folder at the right of the list's top border",
    );
    expect(listHead(moved)).toMatch(/^╭─ sessions \(1\) ─+ /u);
    expect(infoRow(moved)).toContain(`${ALIAS} · ~@remote-main · seeded`);
    expect(r.remote.calls.get("resolveDir")?.[0]).toEqual([{ path: "projects", base: r.home }]);
    expect(r.remote.calls.get("gitStatus")).toContainEqual([nodePath.join(r.home, "projects")]);
    const checks = r.remote.count("gitStatus");
    await submit(r, "/cd missing");
    const missing = await r.until((f) => f.includes("no such directory: missing"), "missing");
    expect(listHead(missing)).toContain(`${ALIAS} · ~/projects@`);
    expect(r.remote.count("gitStatus")).toBe(checks);
    r.t.mockInput.pressKey("a", { meta: true });
    r.t.mockInput.pressBackspace();
    const idleOnly = { active: true, lidClosed: false };
    r.remote.overrides.set("amphetamine", async () => Promise.resolve(idleOnly));
    await submit(r, "/amphetamine on");
    const setup = await r.until((f) => f.includes("sudo visudo"), "the setup text");
    expect(setup).toContain(REMOTE_USER);
    expect(setup).not.toContain(` ${userInfo().username} `);
  });

  test("/settings shows the host's defaults read-only and saves only layout keys", async () => {
    const r = await rig(140, { height: 44 });
    r.t.mockInput.pressKey("/");
    await r.t.mockInput.typeText("settings");
    r.t.mockInput.pressEnter();
    const panel = await r.until((f) => f.includes("panchestrator worker worktrees"), "the panel");
    expect(panel).toContain(`read-only on ${ALIAS}`);
    expect(panel).toMatch(/permissions +ask/u);
    expect(panel).toMatch(/panchestrator max agents +4/u);
    for (let i = 0; i < 6; i++) r.t.mockInput.pressArrow("down");
    r.t.mockInput.pressArrow("right");
    await r.until((f) => f.includes(`host setting is read-only on ${ALIAS}`), "read-only");
    expect(r.patches).toEqual([]);
    for (let i = 0; i < 6; i++) r.t.mockInput.pressArrow("up");
    r.t.mockInput.pressArrow("right");
    await r.until((f) => f.includes("‹ docked ›"), "the layout change");
    expect(r.patches).toEqual([{ composerStyle: "docked" }]);
    expect(r.remote.calls.get("settings")).toEqual([[]]);
    const { experimental, ...legacy } = await r.pan.hostInfo();
    r.remote.overrides.set("hostInfo", async () => legacy);
    r.remote.emit({ type: "experimental", values: { ...experimental, arena: true } });
    for (let i = 0; i < 3; i++) r.t.mockInput.pressTab();
    await r.until((f) => /Blind Agent Arena +on/u.test(f), "remote arena on");
    r.remote.emit({ type: "connection", state: "open", resync: true });
    await r.until((f) => /Blind Agent Arena +off/u.test(f), "older host with no experiments");
  });
});

const codexStatus: ProviderStatus = {
  provider: "codex",
  installed: true,
  version: null,
  profiles: [{ id: "codex", models: [] }],
};

async function openProviders(r: Rig) {
  const reads = r.remote.count("providerStatus");
  const keys = r.t.mockInput;
  keys.pressKey("/");
  await keys.typeText("settings");
  keys.pressEnter();
  await r.until((f) => f.includes("composer style"), "general settings");
  keys.pressTab();
  await r.until((f) => f.includes("[MCP]"), "MCP settings");
  expect(r.remote.count("providerStatus")).toBe(reads);
  keys.pressTab();
}

async function pendingProviders() {
  const load = gate();
  const update = gate();
  const r = await rig(100, {
    providers: {
      providerStatus: async () => {
        await load.opened;
        return [
          { provider: "agy", installed: false, version: null, profiles: [] },
          codexStatus,
          { provider: "claude", installed: true, version: "2.3.4", profiles: [] },
        ];
      },
      updateProvider: async () => {
        await update.opened;
        const model = { name: "next", label: "Next model", id: "next", efforts: [] };
        return { ...codexStatus, version: "1.5.2", profiles: [{ id: "work", models: [model] }] };
      },
    },
  });
  return { r, load, update };
}

test("/settings updates only the selected remote CLI and shows the returned catalog", async () => {
  const { r, load, update } = await pendingProviders();
  const keys = r.t.mockInput;
  await openProviders(r);
  await r.until((f) => f.includes("loading providers"), "pending status");
  keys.pressKey("r");
  load.open();
  const first = await r.until((f) => f.includes("› agy"), "missing CLI");
  expect(first).toContain("not installed");
  expect(first).toContain("version unknown");
  expect(first).toContain("2.3.4");
  keys.pressKey("u");
  keys.pressKey("j");
  const selected = await r.until((f) => f.includes("› codex"), "codex selected");
  expect(selected).toContain("u update");
  expect(selected).toContain("no models reported");
  expect(selected).toContain(`host · ${ALIAS}`);
  keys.pressKey("u");
  keys.pressEnter();
  await r.until((f) => f.includes("updating codex"), "update in progress");
  keys.pressTab();
  keys.pressTab();
  await r.until((f) => f.includes("composer style"), "general during update");
  keys.pressTab();
  keys.pressTab();
  await r.until((f) => f.includes("updating codex"), "still updating");
  keys.pressKey("u");
  update.open();
  const done = await r.until((f) => f.includes("1.5.2"), "refreshed version");
  expect(done).toContain("codex · update finished");
  expect(done).not.toContain("updated codex");
  expect(done).toContain("work · next");
  expect(done).toContain("Next model");
  expect(r.remote.calls.get("updateProvider")).toEqual([["codex"]]);
  expect(r.remote.count("providerStatus")).toBe(1);
  expect(r.patches).toEqual([]);
});

test.each([
  { before: "1.5.1", after: "1.5.2", expected: "1.5.1 → 1.5.2" },
  { before: "1.5.2", after: "1.5.2", expected: "version unchanged" },
  { before: "1.5.2", after: null, expected: "update finished" },
  { before: null, after: null, expected: "update finished" },
])(
  "/settings reports the observed CLI versions ($before → $after)",
  async ({ before, after, expected }) => {
    const r = await rig(80, {
      providers: {
        providerStatus: async () => [{ ...codexStatus, version: before }],
        updateProvider: async () => ({ ...codexStatus, version: after, profiles: [] }),
      },
    });
    await openProviders(r);
    await r.until((f) => f.includes("no models reported"), "initial catalog");
    r.t.mockInput.pressKey("u");
    const done = await r.until((f) => f.includes("no profiles"), "refreshed catalog");
    expect(done).toContain(`codex · ${expected}`);
  },
);

test("/settings can retry provider reads and failed updates without losing the selection", async () => {
  const r = await rig(90, {
    providers: {
      providerStatus: async () => {
        throw new Error("status unavailable");
      },
      updateProvider: async () => {
        throw new Error("updater failed");
      },
    },
  });
  const keys = r.t.mockInput;
  await openProviders(r);
  await r.until((f) => f.includes("status unavailable"), "status error");
  r.remote.overrides.set("providerStatus", async () => [codexStatus]);
  keys.pressKey("r");
  await r.until((f) => f.includes("› codex"), "successful retry");
  keys.pressEnter();
  const failed = await r.until((f) => f.includes("updater failed"), "update error");
  expect(failed).toContain("› codex");
  r.remote.overrides.set("updateProvider", async () => ({ ...codexStatus, version: "3.2.1" }));
  keys.pressKey("u");
  const done = await r.until((f) => f.includes("3.2.1"), "update retry");
  expect(done).not.toContain("updater failed");
});

test.each(["success", "failure"])(
  "/settings retains a background update %s through automatic reload",
  async (outcome) => {
    const update = gate();
    const r = await rig(115, {
      providers: {
        providerStatus: async () => [codexStatus],
        updateProvider: async () => {
          await update.opened;
          if (outcome === "failure") throw new Error("vendor refused");
          return codexStatus;
        },
      },
    });
    const keys = r.t.mockInput;
    await openProviders(r);
    await r.until((f) => f.includes("› codex"), "initial catalog");
    keys.pressKey("u");
    await r.until((f) => f.includes("updating codex"), "pending update");
    const closed = outcome === "failure";
    if (closed) {
      keys.pressKey("q");
    } else {
      keys.pressTab();
      keys.pressTab();
    }
    await r.until((f) => f.includes(closed ? "cached answer" : "composer style"), "left Providers");
    update.open();
    await r.frame();
    r.remote.overrides.set("providerStatus", async () => [{ ...codexStatus, version: "2.7.0" }]);
    if (closed) {
      await openProviders(r);
    } else {
      keys.pressTab();
      keys.pressTab();
    }
    const refreshed = await r.until((f) => f.includes("2.7.0"), "new automatic read");
    expect(refreshed).toContain(closed ? "vendor refused" : "codex · update finished");
  },
);

test("/settings keeps the catalog and follows the latest selection across refresh and retry", async () => {
  const agy: ProviderStatus = { ...codexStatus, provider: "agy", profiles: [] };
  const r = await rig(110, {
    providers: {
      providerStatus: async () => [agy, codexStatus],
      updateProvider: async () => codexStatus,
    },
  });
  const keys = r.t.mockInput;
  await openProviders(r);
  await r.until((f) => f.includes("› agy"), "first provider");
  keys.pressArrow("down");
  await r.until((f) => f.includes("› codex"), "second provider");
  r.remote.overrides.set("providerStatus", async () => {
    throw new Error("read failed");
  });
  keys.pressKey("r");
  const failed = await r.until((f) => f.includes("read failed"), "failed refresh");
  expect(failed).toContain("› codex");
  expect(failed).toContain("no models reported");
  const read = gate();
  r.remote.overrides.set("providerStatus", async () => {
    await read.opened;
    return [{ ...agy, version: "2.0.1" }, codexStatus];
  });
  keys.pressKey("r");
  const pending = await r.until((f) => f.includes("loading providers"), "retry");
  expect(pending).toContain("› codex");
  keys.pressKey("k");
  await r.until((f) => f.includes("› agy"), "changed selection during retry");
  read.open();
  const after = await r.until((f) => f.includes("2.0.1"), "refreshed status list");
  expect(after).toContain("› agy");
  expect(after).not.toContain("read failed");
});

const providerReads = {
  providerStatus: async () => [codexStatus],
  updateProvider: async () => codexStatus,
};

test("/settings waits for the initial host capabilities before loading providers", async () => {
  const info = gate();
  const r = await rig(120, { providers: providerReads, hostInfoGate: info.opened });
  await openProviders(r);
  const waiting = await r.until((f) => f.includes("host · home-macbook"), "Providers");
  expect(waiting).not.toContain("does not support");
  expect(waiting).not.toContain("no providers");
  expect(r.remote.count("providerStatus")).toBe(0);
  info.open();
  await r.until((f) => f.includes("› codex"), "automatic first load");
  expect(r.remote.count("providerStatus")).toBe(1);
});

test("/settings opens Providers offline and loads when the host reconnects", async () => {
  const r = await rig(120, { providers: providerReads });
  const keys = r.t.mockInput;
  keys.pressKey("/");
  await keys.typeText("settings mcp");
  keys.pressEnter();
  await r.until((f) => f.includes("[MCP]"), "MCP");
  r.remote.emit({ type: "connection", state: "disconnected" });
  keys.pressTab();
  const offline = await r.until((f) => f.includes("host · home-macbook"), "Providers");
  expect(offline).not.toContain("no providers");
  expect(offline).toContain("disconnected");
  expect(r.remote.count("providerStatus")).toBe(0);
  keys.pressKey("r");
  expect(r.remote.reconnects).toBe(1);
  r.remote.emit({ type: "connection", state: "open", resync: true });
  await r.until((f) => f.includes("› codex"), "automatic reload on reconnect");
  expect(r.remote.count("providerStatus")).toBe(1);
});

test("a late MCP refresh leaves Providers open", async () => {
  const r = await rig(80, {
    providers: {
      providerStatus: async () => [codexStatus],
      updateProvider: async () => codexStatus,
    },
  });
  const keys = r.t.mockInput;
  keys.pressKey("/");
  await keys.typeText("settings mcp");
  keys.pressEnter();
  await r.until((f) => f.includes("[MCP]"), "MCP settings");
  const refresh = gate();
  r.remote.overrides.set("mcpServers", async () => {
    await refresh.opened;
    return [];
  });
  keys.pressKey("r");
  keys.pressTab();
  await r.until((f) => f.includes("› codex"), "Providers");
  refresh.open();
  expect(await r.frame()).toContain("› codex");
});

test("/settings mcp shows a remote host's sign-in without letting this laptop change it", async () => {
  const r = await rig(120);
  r.remote.overrides.set("mcpServers", async () => [
    {
      name: "mail",
      config: { type: "http", url: "https://mail.example.com/mcp" },
      oauth: { state: "error", error: "consent was revoked" },
      builtin: false,
      custom: true,
      missingEnv: [],
    },
  ]);
  const keys = r.t.mockInput;
  keys.pressKey("/");
  await keys.typeText("settings mcp");
  keys.pressEnter();
  const shown = await r.until((f) => f.includes("sign-in failed"), "the remote sign-in");
  expect(shown).toContain("consent was revoked");
  expect(shown).not.toMatch(/l sign in|x sign out|o add OAuth/u);
  for (const key of ["l", "x", "o"]) {
    keys.pressKey(key);
    await r.until((f) => f.includes(`MCP servers are read-only on ${ALIAS}`), "read-only notice");
  }
  expect(r.remote.count("mcpOAuth")).toBe(0);
  expect(r.patches).toEqual([]);
});

test("/settings scrolls long catalogs", async () => {
  const models = Array.from({ length: 60 }, (_, i) => ({
    name: `model-${i}`,
    label: `Model ${i}`,
    id: `model-${i}`,
    efforts: [],
  }));
  const profiles = [
    { id: "custom-work", models },
    { id: "personal", models: [] },
  ];
  const r = await rig(56, {
    height: 22,
    providers: {
      providerStatus: async () => [{ ...codexStatus, profiles }],
      updateProvider: async () => codexStatus,
    },
  });
  const keys = r.t.mockInput;
  await openProviders(r);
  const top = await r.until((f) => f.includes("model-0"), "first model");
  expect(top).toContain("custom-work");
  expect(top).not.toContain("enter write");
  expect(top).toContain("u update");
  expect(top).not.toContain("model-59");
  keys.pressKey("\x1b[6~");
  await r.until((f) => !f.includes("model-0") && f.includes("model-"), "next page");
  keys.pressKey("END");
  const end = await r.until((f) => f.includes("personal"), "last profile");
  expect(end).toContain("no models reported");
  expect(end).toContain("model-59");
  expect(end).toMatch(/General +MCP +\[Providers\]/u);
  r.t.resize(36, 22);
  keys.pressKey("HOME");
  const narrow = await r.until((f) => f.includes("model-0"), "first page");
  expect(narrow).toContain(`host · ${ALIAS}`);
  expect(narrow).toContain("u update");
  expect(narrow).toContain("[Providers]");
  keys.pressKey("q");
  const restored = await r.until((f) => f.includes("cached answer"), "transcript restored");
  expect(restored).not.toContain("[Providers]");
});

const branch = { branch: "old", dirty: false, upstream: true, ahead: 0, behind: 0 };

describe("folder changes", () => {
  test("/cd drops the old branch and later git replies win for both folders", async () => {
    const r = await rig(160);
    const [seed] = await r.pan.sessions();
    const ended = { type: "turn", sessionId: seed!.id, phase: "ended", error: null } as const;
    r.remote.overrides.set("gitStatus", async () => branch);
    r.remote.emit(ended);
    await r.until((f) => listHead(f).includes("~@old"), "initial branch");
    const held = gate();
    r.remote.overrides.set("gitStatus", async () => {
      await held.opened;
      return branch;
    });
    mkdirSync(nodePath.join(r.home, "projects"));
    r.t.mockInput.pressTab();
    await submit(r, "/cd projects");
    const moved = await r.until((f) => listHead(f).includes("~/projects"), "new cwd");
    expect(listHead(moved)).not.toContain("@old");
    r.remote.overrides.set("gitStatus", async (cwd: string) => ({
      ...branch,
      branch: cwd === r.home ? "session" : "launch",
    }));
    r.remote.emit(ended);
    await r.until(
      (f) => listHead(f).includes("@launch") && infoRow(f).includes("@session"),
      "new branches",
    );
    held.open();
    const settled = await r.frame();
    expect(listHead(settled)).toContain("@launch");
    expect(infoRow(settled)).toContain("@session");
  });

  test("leaving orchestrate reloads the session branch changed by a completed shell", async () => {
    const r = await rig(160);
    mkdirSync(nodePath.join(r.home, "projects"));
    r.remote.overrides.set("gitStatus", async () => branch);
    r.t.mockInput.pressTab();
    await submit(r, "/cd projects");
    await r.until((f) => infoRow(f).includes("~@old"), "cached session branch");
    const held = gate();
    r.remote.overrides.set("shell", async (req: ShellRequest) => {
      await held.opened;
      return r.pan.shell(req);
    });
    await submit(r, "!true");
    await r.until((f) => f.includes("esc cancel"), "shell running");
    r.t.mockInput.pressKey("p", { meta: true });
    await r.until((f) => f.includes("◈ panchestrator"), "orchestrate");
    r.remote.overrides.set("gitStatus", async () => ({ ...branch, branch: "updated" }));
    held.open();
    await r.until((f) => f.includes("exit 0") && listHead(f).includes("@updated"), "finished");
    r.t.mockInput.pressEscape();
    const back = await r.until((f) => infoRow(f).includes("~@updated"), "fresh session branch");
    expect(back).toContain("$ true  exit 0");
  });
});

async function loseShell(r: Rig) {
  const held = gate();
  r.remote.overrides.set("shell", async ({ id }: ShellRequest) => {
    r.remote.emit({ type: "shell", id: id!, chunk: "partial output\n" });
    await held.opened;
    throw new DeliveryUnknownError();
  });
  r.t.mockInput.pressTab();
  await submit(r, "!deploy");
  await r.until((f) => f.includes("partial output"), "live output");
  return held;
}

describe("!command", () => {
  test("a disconnect keeps partial output and shows the failure in the panel, notice and expansion", async () => {
    const r = await rig(160);
    const held = await loseShell(r);
    r.remote.emit({ type: "connection", state: "reconnecting" });
    held.open();
    const failed = await r.until((f) => f.includes("$ deploy  error"), "failed shell");
    expect(failed).toMatch(/▌ +partial output *\n▌ +Delivery unknown/u);
    expect(
      failed.split("\n").find((line) => line.includes("╰") && line.includes("Delivery unknown")),
    ).toBeDefined();
    r.t.mockInput.pressKey("o", { meta: true });
    const expanded = await r.frame();
    expect(expanded.match(/partial output/gu)).toHaveLength(2);
    expect(expanded.match(/Delivery unknown/gu)).toHaveLength(3);
  });

  test("a lost command cannot fill another session's draft in the same folder", async () => {
    const r = await rig(140);
    await r.pan.start({ agents: [{ profile: "claude" }], cwd: r.home, text: "second" });
    await r.until((f) => f.includes("sessions (2)"), "second session");
    const held = await loseShell(r);
    r.t.mockInput.pressKey("k", { meta: true });
    await r.until((f) => infoRow(f).includes("claude"), "another session");
    held.open();
    const failed = await r.until((f) => f.includes("$ deploy  error"), "lost command");
    expect(composerRow(failed)).not.toContain("!deploy");
  });

  test("a lost command cannot fill the orchestrate draft", async () => {
    const r = await rig(140);
    const held = await loseShell(r);
    r.t.mockInput.pressKey("p", { meta: true });
    await r.until((f) => f.includes("◈ panchestrator"), "orchestrate");
    held.open();
    const failed = await r.until((f) => f.includes("$ deploy  error"), "lost command");
    expect(composerRow(failed)).not.toContain("!deploy");
  });

  test("quit waits for the cancel RPC even when it fails", async () => {
    const r = await rig(120);
    const held = gate();
    const started = gate();
    r.remote.overrides.set("cancelShell", async () => {
      started.open();
      await held.opened;
      throw new DeliveryUnknownError();
    });
    r.t.mockInput.pressTab();
    await submit(r, "!sleep 5");
    await r.until((f) => f.includes("esc cancel"), "running");
    r.t.mockInput.pressCtrlC();
    await started.opened;
    await Bun.sleep(0);
    const premature = r.t.renderer.isDestroyed;
    held.open();
    await r.done;
    expect(premature).toBe(false);
    expect(r.t.renderer.isDestroyed).toBe(true);
  });

  test.each(["enhanced", "prompt"])(
    "esc and opt+o leave the shell behind the %s panel alone",
    async (panel) => {
      const r = await rig(140);
      const [seed] = await r.pan.sessions();
      r.t.mockInput.pressTab();
      await submit(r, "!echo hidden");
      await r.until((f) => f.includes("exit 0"), "finished");
      if (panel === "enhanced") {
        r.remote.overrides.set("enhance", async () => "updated");
        await type(r, "draft");
        r.t.mockInput.pressKey("e", { meta: true, shift: true });
      } else {
        r.remote.emit({
          type: "prompt",
          prompt: {
            id: "p",
            sessionId: seed!.id,
            kind: "permission",
            title: "Bash",
            detail: "ls",
            options: [],
            at: Date.now(),
          },
        });
      }
      await r.until(
        (f) => f.includes(panel === "enhanced" ? "enhanced prompt" : "run Bash"),
        panel,
      );
      r.t.mockInput.pressKey("o", { meta: true });
      expect(await r.frame()).toContain("cached answer");
      await toList(r);
      if (panel === "enhanced") r.t.mockInput.pressKey("y", { ctrl: true });
      else r.remote.emit({ type: "prompt_resolved", sessionId: seed!.id, promptId: "p" });
      expect(await r.frame()).toContain("$ echo hidden  exit 0");
    },
  );

  test("names the host; offline keeps the draft while ctrl+y and opt+o work; a lost call gives the draft back", async () => {
    const r = await rig(120);
    r.t.mockInput.pressTab();
    const command = String.raw`printf 'res%s\n' ult`;
    await submit(r, `!${command}`);
    const done = await r.until((f) => f.includes("exit 0"), "the result");
    expect(done).toContain(`▌ [${ALIAS}] $ printf`);
    expect(r.remote.calls.get("shell")?.[0]).toEqual([
      expect.objectContaining({ command, cwd: r.home }),
    ]);
    r.remote.emit({ type: "connection", state: "reconnecting" });
    await submit(r, "!echo again");
    const blocked = await r.until((f) => f.includes(`${ALIAS} is reconnecting…`), "blocked");
    expect(composerRow(blocked)).toContain("!echo again");
    expect(r.remote.count("shell")).toBe(1);
    r.t.mockInput.pressKey("o", { meta: true });
    await r.until(
      (f) => f.split("\n").filter((l) => l.includes("result")).length === 2,
      "expanded",
    );
    r.t.mockInput.pressKey("y", { ctrl: true });
    await r.until((f) => !f.includes("⌃y ok"), "dismissed offline");
    r.remote.emit({ type: "connection", state: "open", resync: false });
    await r.until((f) => f.includes(`⇄ ${ALIAS} · connected`), "connected again");
    const errors = [new NotSentError(), new DeliveryUnknownError()];
    r.remote.overrides.set("shell", async () => Promise.reject(errors.shift()));
    for (const notice of ["Not sent — connection closed", "Delivery unknown"]) {
      r.t.mockInput.pressEnter();
      const lost = await r.until(
        (f) => f.includes(notice) && composerRow(f).includes("!echo again"),
        `${notice}: the draft back`,
      );
      expect(lost).toContain("$ echo again  error");
    }
  });
});
