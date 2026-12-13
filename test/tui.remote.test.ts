import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { userInfo } from "node:os";
import nodePath from "node:path";

import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";

import { DeliveryUnknownError, NotSentError } from "../src/shared/errors.ts";
import { COMPOSER_STYLES } from "../src/shared/modes.ts";
import { VERSION } from "../src/shared/version.ts";
import { TuiApp } from "../src/tui/app.ts";
import type {
  ComposerStyle,
  ConfigPatch,
  Listener,
  PanClient,
  PanEvent,
  RemoteHost,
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
    clipboardImage: async () => {
      clipboardReads += 1;
      return Promise.resolve(null);
    },
  };
  const init = {
    cwd: homeDir,
    permissions: "ask" as const,
    listRefreshMs: 60_000,
    filter: "",
    composerStyle,
    panLocation: "left" as const,
    panchestrator: pan.config.panchestrator,
    remote: host,
    store: { categorized: false, categories: {} },
    saveConfig: async (patch: ConfigPatch) => {
      patches.push(patch);
      return Promise.resolve();
    },
    saveStore: async () => Promise.resolve(),
  };
  void new TuiApp(remote.wrap(pan), t.renderer, init, terminal).run();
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
  await until((f) => f.includes("sessions (1)"), "the first frame");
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
    r.remote.overrides.set("version", async () => {
      await held.opened;
      return VERSION;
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

  test("a reconnect to another pan version disconnects with an upgrade message, never pan kill", async () => {
    const r = await rig(160);
    r.remote.emit({ type: "connection", state: "reconnecting" });
    r.remote.overrides.set("version", async () => Promise.resolve("0.0.1"));
    const sessions = r.remote.count("sessions");
    r.remote.emit({ type: "connection", state: "open", resync: true });
    const frame = await r.until((f) => f.includes(`✗ ${ALIAS} · disconnected`), "disconnected");
    expect(frame).toContain(`remote pan is 0.0.1, local is ${VERSION}`);
    expect(frame).not.toContain("pan kill");
    expect(r.remote.closes).toBe(0);
    expect(r.remote.count("sessions")).toBe(sessions);
    r.t.mockInput.pressTab();
    await submit(r, "hello");
    await r.until((f) => f.includes("upgrade pan so both match · r retries"), "blocked");
    expect(r.remote.count("send")).toBe(0);
    await toList(r);
    r.t.mockInput.pressKey("r");
    await r.until((f) => f.includes(`reconnecting to ${ALIAS}…`), "manual retry");
    expect(r.remote.reconnects).toBe(1);
  });

  test("a version mismatch without disconnect closes without offering retry", async () => {
    const r = await rig(180);
    r.remote.disconnect = undefined;
    r.remote.overrides.set("version", async () => "0.0.1");
    r.remote.emit({ type: "connection", state: "open", resync: true });
    const frame = await r.until((f) => f.includes("upgrade pan so both match"), "version mismatch");
    expect(r.remote.closes).toBe(1);
    expect(frame).not.toContain("r retries");
  });

  test("an earlier reload finishing cannot unblock actions during the next reload", async () => {
    const r = await rig(140);
    const first = gate();
    const second = gate();
    const versions = r.remote.count("version");
    r.remote.overrides.set("version", async () => {
      const held = r.remote.count("version") === versions + 1 ? first : second;
      await held.opened;
      return VERSION;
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
      (f) => f.includes("syncing…") && !f.includes("cached answer"),
      "pending transcript",
    );
    r.remote.overrides.delete("detail");
    r.remote.emit({ type: "connection", state: "reconnecting" });
    r.remote.emit({ type: "connection", state: "open", resync: false });
    const frame = await r.until((f) => f.includes("reconnected"), "the second reload");
    held.open();
    expect(frame).toContain("cached answer");
    expect(await r.frame()).not.toContain("Delivery unknown");
  });

  test("a failed transcript reload shows the delivery error instead of reconnected", async () => {
    const r = await rig(160);
    r.remote.overrides.set("detail", async () => {
      throw new NotSentError();
    });
    r.remote.emit({ type: "connection", state: "open", resync: true });
    const frame = await r.until(
      (f) => !f.includes("syncing…") && !f.includes("cached answer"),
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
  test("file drops, clipboard images, native CLI, Rex panes and /editor say they are not supported", async () => {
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
    await r.t.mockInput.pasteBracketedText("/tmp/shot.png");
    await r.until((f) => f.includes("file drops are not supported in remote mode"), "drop");
    expect(composerRow(await r.frame())).not.toContain("shot.png");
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
    const r = await rig(140, { height: 36 });
    r.t.mockInput.pressKey("/");
    await r.t.mockInput.typeText("settings");
    r.t.mockInput.pressEnter();
    const panel = await r.until((f) => f.includes("panchestrator"), "the panel");
    expect(panel).toContain(`read-only on ${ALIAS}`);
    expect(panel).toMatch(/permissions +ask/u);
    expect(panel).toContain("claude · max 4 · worktree");
    r.t.mockInput.pressArrow("down");
    r.t.mockInput.pressArrow("down");
    r.t.mockInput.pressArrow("right");
    await r.until((f) => f.includes(`host setting is read-only on ${ALIAS}`), "read-only");
    expect(r.remote.count("settings")).toBe(0);
    expect(r.patches).toEqual([]);
    r.t.mockInput.pressArrow("up");
    r.t.mockInput.pressArrow("up");
    r.t.mockInput.pressArrow("right");
    await r.until((f) => f.includes("‹ docked ›"), "the layout change");
    expect(r.patches).toEqual([{ composerStyle: "docked" }]);
    expect(r.remote.count("settings")).toBe(0);
  });
});

describe("!command", () => {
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
    await r.until((f) => !f.includes("ctrl+y ok"), "dismissed offline");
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
