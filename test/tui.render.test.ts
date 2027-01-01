import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import nodePath from "node:path";

import { getLinkId, RGBA, TextAttributes, type CapturedFrame } from "@opentui/core";
import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";

import { notice, textItem } from "../src/core/items.ts";
import { deliveryMessage } from "../src/core/prompts.ts";
import { cells } from "../src/native/cells.ts";
import { saveConfig } from "../src/native/preferences.ts";
import { claudeTool } from "../src/providers/claude/transcript.ts";
import { threadItems } from "../src/providers/codex/items.ts";
import type { Thread } from "../src/providers/codex/protocol/v2/Thread.ts";
import { PROVIDER_COLOR } from "../src/shared/format.ts";
import { COMPOSER_STYLES } from "../src/shared/modes.ts";
import { TuiApp } from "../src/tui/app.ts";
import { MASCOT_SLOT, MASCOT_WIDTH } from "../src/tui/mascot.ts";
import { tuiPersistence } from "../src/tui/persist.ts";
import type { TuiInit, TuiStore } from "../src/tui/state.ts";
import { TONE } from "../src/tui/theme.ts";
import type {
  Config,
  ConfigPatch,
  ComposerStyle,
  GitInfo,
  Item,
  PanLocation,
  Listener,
  McpOAuthStatus,
  McpServerStatus,
  McpServersPatch,
  PanClient,
  PanEvent,
  PermissionMode,
  SendRequest,
  SessionQuery,
  ShellRequest,
  ToolAction,
  ToolItem,
} from "../src/types.ts";
import { commandResult } from "./reactions.ts";
import { fakePan, gate, tempHome, type Seed } from "./tui-harness.ts";

const WIDE = "日本語のレビュー 🚀 wide title";

type Fake = ReturnType<typeof fakePan>;

interface Rig {
  home: string;
  t: TestRendererSetup;
  pan: Fake["pan"];
  world: Fake["world"];
  done: Promise<void>;
  frame: () => Promise<string>;
  until: (check: (frame: string) => boolean, what: string, ms?: number) => Promise<string>;
  /** times the TUI rang the terminal bell */
  bells: () => number;
  /** the terminal title the TUI set last */
  title: () => string;
  /** the default filters /filter saved, in order (null: cleared) */
  saved: (string | null)[];
  /** every config patch the TUI saved, in order */
  patches: ConfigPatch[];
}

interface RigOptions {
  kittyKeyboard?: boolean;
  store?: TuiStore;
  refreshCategories?: TuiInit["refreshCategories"];
  refreshDrafts?: TuiInit["refreshDrafts"];
  nativeId?: string;
  height?: number;
  wrap?: (client: PanClient) => PanClient;
  permissions?: PermissionMode;
  /** the seeded codex session's saved transcript */
  items?: Item[];
  sessions?: Seed[];
  /** the first frame the test starts from; default: the session list loaded */
  ready?: (frame: string) => boolean;
  listRefreshMs?: number;
  /** the image ctrl+v finds in the clipboard, saved to a file */
  clipboard?: () => Promise<string | null>;
  /** opens a web link in the browser */
  openLink?: (url: string) => Promise<void>;
  /** the default filter the TUI starts with */
  filter?: string;
  /** overrides config persistence; defaults to recording into `rig.saved` and `rig.patches` */
  saveConfig?: (patch: ConfigPatch) => Promise<void>;
  saveStore?: (store: TuiStore) => Promise<void>;
  composerStyle?: ComposerStyle;
  panLocation?: PanLocation;
  sessionBackgrounds?: Partial<Config["sessionBackgrounds"]>;
}

/** When a held-back detail() takes its snapshot: before or after the events that arrive while it is held. */
type Hold = "none" | "snapshot-first" | "events-first";

/** Sits between the TUI and the core: records the TUI's listeners, counts detail() calls, can hold the first back. */
class Spy {
  readonly listeners: Listener[] = [];
  details = 0;
  /** detail() rejects like a call made while the host is unreachable */
  down = false;
  release = () => {};
  private readonly gate = new Promise<void>((resolve) => {
    this.release = resolve;
  });
  private readonly hold: Hold;

  constructor(hold: Hold = "none") {
    this.hold = hold;
  }

  wrap = (client: PanClient) =>
    new Proxy(client, {
      get: (target, key, receiver) => {
        if (key === "subscribe") {
          return (listener: Listener) => {
            this.listeners.push(listener);
            return target.subscribe(listener);
          };
        }
        return key === "detail"
          ? async (id: string) => this.detail(target, id)
          : Reflect.get(target, key, receiver);
      },
    });

  emit(event: PanEvent) {
    for (const listener of this.listeners) listener(event);
  }

  private async detail(client: PanClient, id: string) {
    this.details += 1;
    if (this.down) throw new Error("host lost");
    if (this.details > 1 || this.hold === "none") return client.detail(id);
    if (this.hold === "events-first") {
      await this.gate;
      return structuredClone(await client.detail(id));
    }
    const snapshot = structuredClone(await client.detail(id));
    await this.gate;
    return snapshot;
  }
}

const REFRESHED = new Set<string | symbol>([
  "profiles",
  "groups",
  "pending",
  "amphetamine",
  "hostInfo",
  "sessions",
]);

/** Takes a refresh's snapshots at once, but holds the replies (`only` one read's) made while `gate` is set. */
class SlowReads {
  gate: Promise<void> | null = null;
  only = "";
  asked: string[] = [];

  wrap = (client: PanClient) =>
    new Proxy(client, {
      get: (target, key, receiver) => {
        const value = Reflect.get(target, key, receiver);
        return REFRESHED.has(key) ? this.held(String(key), value.bind(target)) : value;
      },
    });

  private held(key: string, read: (...args: unknown[]) => Promise<unknown>) {
    return async (...args: unknown[]) => {
      this.asked.push(key);
      const { gate } = this;
      const snapshot = structuredClone(await read(...args));
      await (!this.only || this.only === key ? gate : null);
      return snapshot;
    };
  }

  hold(only = "") {
    let release = () => {};
    this.only = only;
    this.asked = [];
    this.gate = new Promise((resolve) => {
      release = resolve;
    });
    return release;
  }
}

/** Sends wait for `opened`, so the acknowledgement comes late. */
function heldSends(client: PanClient, opened: Promise<void>) {
  return new Proxy(client, {
    get: (target, key, receiver) =>
      key === "send"
        ? async (request: SendRequest) => {
            await opened;
            return target.send(request);
          }
        : Reflect.get(target, key, receiver),
  });
}

const rigs: Rig[] = [];

afterEach(async () => {
  for (const rig of rigs.splice(0)) {
    rig.t.renderer.destroy();
    await rig.pan.dispose();
    rmSync(rig.home, { recursive: true, force: true });
  }
});

/** `orchestrate` records its request and starts a plain claude session marked as an orchestrator. */
function recordingOrchestrate(calls: unknown[]) {
  return (client: PanClient): PanClient =>
    new Proxy(client, {
      get: (target, key, receiver) => {
        if (key !== "orchestrate") {
          return Reflect.get(target, key, receiver);
        }
        return async (req: { cwd: string; text: string }) => {
          calls.push(req);
          const started = await target.start({
            agents: [{ profile: "claude" }],
            cwd: req.cwd,
            text: `FAST ${req.text}`,
          });
          return { ...started.sessions[0]!, orchestrator: true, name: req.text };
        };
      },
    });
}

async function rig(width: number, options: RigOptions = {}): Promise<Rig> {
  const { height = 30, wrap = (c: PanClient) => c, permissions = "ask", items = [] } = options;
  const { ready = (f: string) => f.includes("sessions (1)"), listRefreshMs = 60_000 } = options;
  const {
    clipboard = async () => null,
    openLink = async () => {},
    filter = "",
    composerStyle = "classic",
    panLocation = "left",
    saveConfig = async (patch: ConfigPatch) => {
      patches.push(patch);
      if (patch.filter !== undefined) saved.push(patch.filter);
    },
    saveStore = async () => {},
  } = options;
  const saved: (string | null)[] = [];
  const patches: ConfigPatch[] = [];
  const home = tempHome();
  const { pan, world } = fakePan(home, [
    {
      provider: "codex",
      session: {
        nativeId: options.nativeId ?? crypto.randomUUID(),
        title: WIDE,
        updatedAt: Date.now() - 60_000,
      },
      items,
    },
    ...(options.sessions ?? []),
  ]);
  // as runTui's renderer: ctrl+c is the app's to handle
  const { kittyKeyboard = false } = options;
  const t = await createTestRenderer({ width, height, exitOnCtrlC: false, kittyKeyboard });
  let bells = 0;
  let title = "";
  const terminal = {
    bell: () => {
      bells += 1;
    },
    title: (text: string) => {
      title = text;
    },
    status: () => {},
    beside: null,
    openLink,
    clipboardImage: clipboard,
  };
  const app = new TuiApp(
    wrap(pan),
    t.renderer,
    {
      home,
      cwd: home,
      permissions,
      listRefreshMs,
      filter,
      composerStyle,
      panLocation,
      sessionBackgrounds: { ...pan.config.sessionBackgrounds, ...options.sessionBackgrounds },
      assistantBorder: pan.config.assistantBorder,
      agentOutput: pan.config.agentOutput,
      midTurn: pan.config.midTurn,
      panchestrator: pan.config.panchestrator,
      saveConfig,
      store: options.store ?? { categorized: false, categories: {}, categoryColors: {} },
      saveStore,
      ...(options.refreshCategories && { refreshCategories: options.refreshCategories }),
      ...(options.refreshDrafts && { refreshDrafts: options.refreshDrafts }),
    },
    terminal,
  );
  const done = app.run();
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
  const r = {
    home,
    t,
    pan,
    world,
    done,
    frame,
    until,
    saved,
    patches,
    bells: () => bells,
    title: () => title,
  };
  rigs.push(r);
  await until(ready, "the first frame");
  return r;
}

function call(id: string, name: string, action: ToolAction, target: string): ToolItem {
  const at = 1;
  return {
    id,
    kind: "tool",
    name,
    action,
    summary: target,
    targets: [target],
    status: "done",
    output: "",
    at,
  };
}

async function submitCommand(r: Rig, text = "/new") {
  r.t.mockInput.pressTab();
  await r.t.mockInput.typeText(text);
  r.t.mockInput.pressEnter();
}

test("a partial /new reveals the successful session even before its session event", async () => {
  const r = await rig(130, {
    wrap: (client) => {
      const subscribe = client.subscribe.bind(client);
      client.subscribe = (listener) =>
        subscribe((event) => {
          if (event.type !== "session") listener(event);
        });
      return client;
    },
  });
  const start = r.pan.start.bind(r.pan);
  r.pan.start = async (request) => {
    const result = await start({ ...request, agents: request.agents.slice(0, 1) });
    return { ...result, errors: ["agy: no login"] };
  };
  await submitCommand(r, "/new claude@max,agy hello");
  const frame = await r.until(
    (f) => f.includes("started claude · failed: agy: no login"),
    "partial start",
  );
  expect(frame).toMatch(/▌.*claude/u);
  expect(frame).toContain("sessions (2)");
  expect(infoRow(frame)).not.toContain("marked");
  expect(await r.pan.sessions()).toContainEqual(
    expect.objectContaining({ profile: "claude", effort: "max" }),
  );
});

test("/handoff shows progress before the host responds", async () => {
  const r = await rig(120);
  const reply = gate();
  r.pan.handoff = async () => {
    await reply.opened;
    throw new Error("handoff refused");
  };
  await submitCommand(r, "/handoff claude review");
  await r.until((f) => f.includes("handing off to claude…"), "handoff progress", 700);
  reply.open();
  await r.until((f) => f.includes("handoff refused"), "handoff result");
});

test("/new shows the selected prompt and starting row before the host responds", async () => {
  const r = await rig(130, { filter: "codex", ready: (f) => f.includes(WIDE) });
  const reply = gate();
  const start = r.pan.start.bind(r.pan);
  r.pan.start = async (req) => {
    await reply.opened;
    return start(req);
  };
  const detail = spyOn(r.pan, "detail");
  const archive = spyOn(r.pan, "archive");
  await submitCommand(r, "/new claude inspect files");
  const pending = await r.until((f) => f.includes("starting claude…"), "launch feedback", 700);
  expect(pending).toMatch(/▌.*claude.*inspect files/u);
  expect(infoRow(pending)).toContain("starting");
  expect(composerRow(pending)).not.toContain("inspect files");
  expect(pending).toMatch(/^ ▌ inspect files +/mu);
  r.t.mockInput.pressKey("d", { meta: true });
  await r.frame();
  expect(archive).not.toHaveBeenCalled();
  expect(detail).not.toHaveBeenCalled();
  reply.open();
  const done = await r.until((f) => f.includes("claude heard: inspect files"), "reply");
  expect(done).toContain("sessions (2)");
  expect(done).not.toContain("starting");
  expect(done).toMatch(/▌.*claude/u);
});

test("/new removes a rejected launch and restores the original selection and draft", async () => {
  const r = await rig(120);
  const reply = gate();
  r.pan.start = async () => {
    await reply.opened;
    throw new Error("launch refused");
  };
  const draft = "/new claude,agy review";
  await submitCommand(r, draft);
  const pending = await r.until((f) => f.includes("starting claude, agy…"), "pending", 700);
  expect(pending).toContain("sessions (3)");
  reply.open();
  const failed = await r.until((f) => f.includes("launch refused"), "failure");
  expect(failed).toContain("sessions (1)");
  expect(failed).toMatch(/▌.*codex/u);
  expect(composerRow(failed)).toContain(draft);
});

test("/new keeps a deliberate selection when the launch completes", async () => {
  const r = await rig(120);
  const reply = gate();
  const start = r.pan.start.bind(r.pan);
  r.pan.start = async (req) => {
    await reply.opened;
    return start(req);
  };
  await submitCommand(r, "/new claude review");
  await r.until((f) => f.includes("starting claude…"), "pending", 700);
  r.t.mockInput.pressKey("j", { meta: true });
  await r.until((f) => /▌.*codex/u.test(f), "previous session");
  reply.open();
  const done = await r.until((f) => f.includes("started claude"), "launch");
  expect(done).toMatch(/▌.*codex/u);
  expect(done).toContain("sessions (2)");
});

test("/new can pick profiles while the previous session waits for approval", async () => {
  const r = await rig(130);
  const input = r.t.mockInput;
  await startPermit(r);
  input.pressKey("k");
  await r.until((f) => f.includes("/1  Allow"), "selected prompt");
  await submitCommand(r, "/new agy");
  await r.until((f) => infoRow(f).includes("new session · agy"), "agy selected");
  input.pressTab();
  await r.until((f) => f.includes("space toggle"), "profile picker", 700);
  input.pressEscape();
  await r.until((f) => statusRow(f).includes("enter launch"), "draft");
  input.pressEscape();
  await r.until((f) => f.includes("/1  Allow"), "original prompt");
  expect(await r.pan.pending()).toHaveLength(1);
});

test("bare /new remembers the picker, isolates the draft and launches the chosen agents", async () => {
  const r = await rig(150);
  const input = r.t.mockInput;
  await submitCommand(r);
  const first = await r.until((f) => infoRow(f).includes("new session · codex"), "new mode", 700);
  expect(first).toMatch(/codex .*⌥←→.*perm ask.*⇧tab/u);
  input.pressArrow("left", { meta: true });
  input.pressTab({ shift: true });
  input.pressTab();
  input.pressKey(" ");
  await r.until((f) => f.includes("[✓] claude") && infoRow(f).includes("auto"), "one stays");
  input.pressKey("l");
  input.pressKey(" ");
  input.pressEnter();
  await input.typeText("review");
  input.pressEnter({ meta: true });
  await input.typeText("changes");
  input.pressEscape();
  const back = await r.until((f) => !infoRow(f).includes("new session"), "cancel");
  expect(back).toMatch(/▌.*codex/u);
  expect(composerRow(back)).not.toContain("review");
  await submitCommand(r);
  const next = await r.until(
    (f) => f.includes("changes") && composerRow(f).includes("review"),
    "launch draft",
  );
  expect(infoRow(next)).toContain("new session · claude, codex");
  input.pressEnter();
  const done = await r.until((f) => f.includes("started claude, codex"), "launch");
  expect(infoRow(done)).toContain("2 marked");
  expect(r.world.opened.map((o) => o.permissions)).toEqual(["auto", "auto"]);
  expect(r.world.sent.map((s) => s.text)).toEqual(["review\nchanges", "review\nchanges"]);
});

test("/new validates profiles, retains model and effort, and restores a failed launch with attachments", async () => {
  const r = await rig(150);
  const input = r.t.mockInput;
  await submitCommand(r, "/new missing");
  await r.until((f) => f.includes("unknown profile") && f.includes("missing"), "bad profile", 700);
  await clearComposer(r);
  await input.typeText("/new claude@max,codex/gpt-6.2-astra@high");
  input.pressEnter();
  await r.until(
    (f) => infoRow(f).includes("new session · claude@max, codex/gpt-6.2-astra@high"),
    "specs",
  );
  Bun.spawnSync(["git", "init", "-q"], { cwd: r.home });
  const shot = nodePath.join(r.home, "shot.png");
  await Bun.write(shot, "png");
  await Bun.write(nodePath.join(r.home, "alpha.ts"), "");
  await input.typeText("review @alp");
  await r.until((f) => f.includes("@alpha.ts"), "mention");
  input.pressTab();
  await r.until((f) => composerRow(f).includes("@alpha.ts"), "completed");
  await input.pasteBracketedText(shot);
  const start = spyOn(r.pan, "start").mockResolvedValueOnce({
    group: null,
    sessions: [],
    errors: ["claude: not installed", "codex: no login"],
  });
  input.pressEnter();
  const failed = await r.until(
    (f) => f.includes("failed to start: claude: not installed; codex: no login"),
    "failed",
  );
  expect(composerRow(failed)).toContain("[Image #1: shot.png]");
  expect(infoRow(failed)).toContain("new session");
  expect(start.mock.calls[0]?.[0]).toMatchObject({
    agents: [
      { profile: "claude", effort: "max" },
      { profile: "codex", model: "gpt-6.2-astra", effort: "high" },
    ],
    cwd: r.home,
    text: "review @alpha.ts",
    images: [shot],
  });
});

describe("keyboard transcript and history tools", () => {
  test("help shows the keys available on the keyboard for transcript navigation", async () => {
    const r = await rig(115, { height: 100 });
    r.t.mockInput.pressKey("?");
    const help = await r.until((f) => f.includes("latest step"), "timeline shortcuts");
    const keys =
      process.platform === "darwin"
        ? ["fn+←", "fn+→", "fn+↑", "fn+↓"]
        : ["home", "end", "pageup", "pagedown"];
    const shortcuts = help.split("\n").map((line) => line.trim().split(/\s+/u)[0]);
    for (const key of keys) {
      expect(shortcuts.filter((shortcut) => shortcut === key)).toHaveLength(2);
    }
  });

  test("Home shows the first prompt and End returns to the latest reply", async () => {
    const first: Item = { id: "u", kind: "user", text: "original request", at: 1 };
    const r = await rig(100, { items: [first, assistant(numbered("line", 80))] });
    await r.until((f) => f.includes("line-80"), "latest reply");
    r.t.mockInput.pressKey("HOME");
    expect(await r.frame()).toContain("original request");
    r.t.mockInput.pressKey("END");
    expect(await r.frame()).toContain("line-80");
  });

  test("y and /copy N copy complete Markdown replies, skipping work and blank replies", async () => {
    const markdown = "**Result**\n\n```ts\nconst value = 42;\n```";
    const r = await rig(70, {
      items: [
        assistant(numbered("earlier", 50)),
        { id: "a2", kind: "assistant", text: markdown, at: 2 },
        call("t", "Read", "read", "a.ts"),
        { id: "a3", kind: "assistant", text: " ", at: 3 },
      ],
    });
    const copy = spyOn(r.t.renderer, "copyToClipboardOSC52").mockReturnValue(true);
    r.t.mockInput.pressKey("y");
    expect(await r.frame()).toContain(`copied ${markdown.length} chars`);
    expect(copy).toHaveBeenLastCalledWith(markdown);
    r.t.mockInput.pressTab();
    for (const [n, notice] of [
      [2, "copied"],
      [3, "no such reply"],
      [0, "usage: /copy"],
    ] as const) {
      await r.t.mockInput.typeText(`/copy ${n}`);
      r.t.mockInput.pressEnter();
      await r.until((f) => f.includes(notice), notice);
    }
    expect(copy).toHaveBeenCalledTimes(2);
    expect(copy).toHaveBeenLastCalledWith(numbered("earlier", 50));
  });

  test("ctrl+r previews older matches, recalls for editing and keeps the unsent draft", async () => {
    const r = await rig(90);
    const input = r.t.mockInput;
    input.pressTab();
    for (const text of ["old prompt\nNote two", "unrelated", "new note"]) {
      await input.pasteBracketedText(text);
      input.pressEnter();
      await r.until((f) => f.includes(`codex heard: ${text.split("\n")[0]}`), "reply");
    }
    await input.typeText("my draft");
    input.pressKey("r", { ctrl: true });
    await input.typeText("note");
    expect(await r.frame()).toContain("1/2");
    input.pressKey("r", { ctrl: true });
    const preview = await r.frame();
    expect(preview).toContain("2/2");
    expect(preview).toContain("› old prompt Note two");
    input.pressEnter();
    const recalled = await r.frame();
    expect(composerRow(recalled)).toContain("old prompt");
    expect(recalled).toContain("│  Note two");
    for (let i = 0; i < 3; i++) input.pressArrow("down");
    expect(composerRow(await r.frame())).toContain("my draft");
    input.pressKey("r", { ctrl: true });
    await input.pasteBracketedText("prompt\nNote");
    expect(await r.frame()).toContain("1/1");
    await input.typeText("absent");
    input.pressEnter();
    expect(await r.frame()).toContain("0/0");
    input.pressEscape();
    await r.until((f) => !f.includes("0/0"), "closed history");
    await input.typeText("!");
    expect(composerRow(await r.frame())).toContain("my draft!");
  });

  test("a permission request during search rings and stays pending until search closes", async () => {
    const r = await rig(100);
    const input = r.t.mockInput;
    input.pressTab();
    input.pressKey("t", { ctrl: true });
    const [session] = await r.pan.sessions();
    await r.pan.send({ ids: [session!.id], text: "PERMIT example" });
    await r.until((f) => f.includes("1 waiting"), "permission alert");
    input.pressKey("y", { ctrl: true });
    input.pressEscape();
    await r.until((f) => f.includes("⚠ run Bash"), "permission request");
    expect(await r.pan.pending()).toHaveLength(1);
    expect(r.bells()).toBe(1);
  });

  test("history can restore the original of an edited recall and return to the edit", async () => {
    const r = await rig(80);
    const input = r.t.mockInput;
    input.pressTab();
    await input.typeText("review patch");
    input.pressEnter();
    await r.until((f) => f.includes("codex heard: review patch"), "reply");
    input.pressArrow("up");
    await input.typeText(" later");
    input.pressKey("r", { ctrl: true });
    await input.typeText("patch");
    input.pressEnter();
    expect(composerRow(await r.frame())).not.toContain("later");
    input.pressArrow("down");
    expect(composerRow(await r.frame())).toContain("review patch later");
  });

  test("closing find and jumping to the end supersedes a pending scroll", async () => {
    const r = await rig(80, { items: [assistant(`zebra\n${numbered("line", 80)}\nzoo`)] });
    const input = r.t.mockInput;
    input.pressKey("f");
    input.pressKey("z");
    await r.until((f) => f.includes("1/2"), "first match");
    input.pressEnter();
    input.pressKey("c", { ctrl: true });
    input.pressKey("END");
    const cleared = await r.frame();
    expect(cleared).not.toContain("find ›");
    expect(cleared).toContain("line-80");
  });

  test("find keeps the match visible when only the terminal height shrinks", async () => {
    const r = await rig(110, { height: 56, items: [assistant(numbered("line", 110))] });
    const input = r.t.mockInput;
    input.pressKey("f");
    await input.typeText("LINE-52");
    await r.until((f) => f.includes("1/1") && f.includes("line-52"), "centered match");
    r.t.resize(110, 18);
    expect(await r.frame()).toContain("line-52");
  });

  test("another client starting a turn leaves an active find result in view", async () => {
    const spy = new Spy();
    const r = await rig(90, { wrap: spy.wrap, items: [assistant(numbered("line", 110))] });
    const [session] = await r.pan.sessions();
    const input = r.t.mockInput;
    input.pressKey("f");
    await input.typeText("LINE-35");
    await r.until((f) => f.includes("1/1") && f.includes("line-35"), "match");
    spy.emit({
      type: "item",
      sessionId: session!.id,
      item: { id: "u", at: 1, kind: "user", text: "new turn" },
    });
    expect(await r.frame()).toContain("line-35");
  });

  test("find holds a bottom match as a reply streams and resumes live output after End", async () => {
    const spy = new Spy();
    const r = await rig(90, { wrap: spy.wrap, items: [assistant(numbered("line", 60))] });
    const [session] = await r.pan.sessions();
    const input = r.t.mockInput;
    input.pressKey("f");
    await input.typeText("LINE-60");
    await r.until((f) => f.includes("1/1") && f.includes("line-60"), "bottom hit");
    const delta = { type: "delta", sessionId: session!.id, itemId: "a1" } as const;
    spy.emit({ ...delta, text: "\n" + numbered("more", 35) + "\nline-6" });
    expect(await r.frame()).toContain("line-60");
    await r.until((f) => f.includes("↓ new output"), "output below the match", 500);
    spy.emit({ ...delta, text: "0" });
    const second = await r.frame();
    expect(second).toContain("2/2");
    expect(second).not.toContain("more-35");
    input.pressKey("c", { ctrl: true });
    input.pressKey("END");
    await r.until((f) => f.includes("more-35"), "resumed");
    spy.emit({ ...delta, text: "\nlatest" });
    expect(await r.frame()).toContain("latest");
  });

  test("find selects the newest result after all previous matches disappear", async () => {
    const spy = new Spy();
    const thought: Item = { kind: "reasoning", id: "thought", text: "marker", at: 1 };
    const r = await rig(90, { wrap: spy.wrap, items: [thought] });
    const [session] = await r.pan.sessions();
    const sessionId = session!.id;
    r.t.mockInput.pressKey("f");
    await r.t.mockInput.typeText("marker");
    expect(await r.frame()).toContain("1/1");
    spy.emit({ type: "item", sessionId, item: { ...thought, id: "next", text: "thinking" } });
    expect(await r.frame()).toContain("0/0");
    spy.emit({ type: "item", sessionId, item: assistant("marker one, marker two") });
    expect(await r.frame()).toContain("1/2");
  });

  test("find tracks the same result when a tool update removes an earlier match", async () => {
    const spy = new Spy();
    const tool = { ...call("t", "Read", "read", "a.ts"), output: "marker in progress" };
    const text = `marker selected\n${numbered("line", 60)}\nmarker latest`;
    const r = await rig(90, { wrap: spy.wrap, items: [tool, assistant(text)] });
    const input = r.t.mockInput;
    input.pressKey("e");
    input.pressKey("f");
    await input.typeText("marker");
    input.pressEnter();
    await r.until((f) => f.includes("2/3") && f.includes("marker selected"), "middle match");
    const [session] = await r.pan.sessions();
    spy.emit({ type: "item", sessionId: session!.id, item: { ...tool, output: "done" } });
    const changed = await r.frame();
    expect(changed).toContain("2/2");
    expect(changed).toContain("marker selected");
  });

  test("streaming does not undo scrolling to read around a search match", async () => {
    const spy = new Spy();
    const r = await rig(100, { wrap: spy.wrap, items: [assistant(numbered("line", 90))] });
    const input = r.t.mockInput;
    input.pressKey("f");
    await input.typeText("LINE-44");
    const centered = await r.until((f) => f.includes("1/1") && f.includes("line-44"), "match");
    const row = rowOf(centered, "line-44");
    await r.t.mockMouse.scroll(4, row, "down");
    const moved = rowOf(await r.frame(), "line-44");
    expect(moved).toBeLessThan(row);
    const [session] = await r.pan.sessions();
    spy.emit({ type: "delta", sessionId: session!.id, itemId: "a1", text: "\nline-91" });
    const streamed = await r.until((f) => f.includes("↓ new output"), "new output");
    expect(rowOf(streamed, "line-44")).toBe(moved);
  });

  test("find immediately after help steps through the session transcript", async () => {
    const r = await rig(100, { items: [assistant("zebra\nzoo")] });
    const input = r.t.mockInput;
    input.pressKey("?");
    await r.until((f) => f.includes("closes this"), "help");
    input.pressKey("f");
    expect(statusRow(await r.frame())).toContain("enter older");
    input.pressKey("z");
    input.pressEnter();
    expect(await r.frame()).toContain("2/2");
  });

  test("find keeps an older match below a rewrapped user message", async () => {
    const spy = new Spy();
    const r = await rig(120, {
      wrap: spy.wrap,
      items: [
        { kind: "user", id: "question", text: "question ".repeat(30), at: 1 },
        assistant(`earlier marker\n${numbered("line", 60)}\nlater marker`),
      ],
    });
    const input = r.t.mockInput;
    input.pressKey("f");
    await input.typeText("marker");
    input.pressEnter();
    await r.until((f) => f.includes("earlier marker"), "older hit");
    r.t.resize(68, 25);
    const resized = await r.frame();
    expect(resized).toContain("2/2");
    expect(resized).toContain("earlier marker");
    spy.down = true;
    spy.emit({ type: "connection", state: "open", resync: true });
    await r.until((f) => f.includes("0/0"), "unavailable transcript");
    spy.down = false;
    spy.emit({ type: "connection", state: "open", resync: true });
    const reloaded = await r.until((f) => !f.includes("0/0"), "restored transcript");
    expect(reloaded).toContain("2/2");
    expect(reloaded).toContain("earlier marker");
  });

  test("find scrolls past tabbed, colored tool output to the actual match", async () => {
    const output = `\u001b[31m\tdata\t\u001b[0m\n`.repeat(50) + "marker\n" + numbered("line", 40);
    const r = await rig(90, { items: [{ ...call("t", "Bash", "run", "make"), output }] });
    const input = r.t.mockInput;
    input.pressKey("e");
    await r.until((f) => f.includes("line-40"), "expanded tool output");
    input.pressKey("f");
    await input.typeText("marker");
    expect(await r.frame()).toContain("  marker");
  });

  test("a launch finishing during history search leaves typing in the query", async () => {
    const spy = new Spy("events-first");
    const r = await rig(105, {
      filter: "absent",
      ready: (f) => f.includes("0/1"),
      wrap: (client) => spy.wrap(recordingOrchestrate([])(client)),
    });
    const input = r.t.mockInput;
    input.pressKey("p", { meta: true });
    await input.typeText("inspect");
    input.pressEnter();
    await r.until((f) => f.includes("loading…"), "loading orchestrator");
    input.pressKey("r", { ctrl: true });
    await r.until((f) => f.includes("history ›"), "opened history");
    spy.release();
    await r.until((f) => !f.includes("loading…"), "loaded");
    await input.typeText("spect");
    expect(await r.frame()).toContain("history › spect");
  });

  test("clicking the launch composer closes search and resumes the same draft", async () => {
    const r = await rig(90);
    const input = r.t.mockInput;
    input.pressKey("p", { meta: true });
    await input.typeText("task");
    input.pressKey("r", { ctrl: true });
    const search = await r.until((f) => f.includes("history ›"), "history");
    await r.t.mockMouse.click(MASCOT_SLOT + 12, rowOf(search, "◈ task"));
    await input.typeText("!");
    const frame = await r.frame();
    expect(frame).not.toContain("history ›");
    expect(frame).toContain("◈ task!");
  });

  test("ctrl+t keeps a literal match in view through reflow and streaming, then resumes editing", async () => {
    const spy = new Spy();
    const text = `${"日🚀 abc ".repeat(160)}[a.b] here\n${numbered("after", 35)}`;
    const r = await rig(110, { items: [assistant(text)], wrap: spy.wrap, composerStyle: "docked" });
    const input = r.t.mockInput;
    input.pressTab();
    await input.typeText("ac");
    input.pressArrow("left");
    input.pressKey("t", { ctrl: true });
    await input.pasteBracketedText("[A.B]");
    await r.until((f) => f.includes("1/1") && f.includes("[a.b]"), "literal match");
    r.t.resize(58, 22);
    await r.until((f) => f.includes("[a.b]"), "reflowed match");
    const [session] = await r.pan.sessions();
    spy.emit({ type: "delta", sessionId: session!.id, itemId: "a1", text: "\nlatest [a.b]" });
    const streamed = await r.until((f) => f.includes("2/2"), "retained match");
    expect(streamed).toContain("[a.b]");
    expect(streamed).not.toContain("latest");
    input.pressArrow("down");
    await r.until((f) => f.includes("latest [a.b]"), "newer match");
    input.pressEscape();
    await r.until((f) => !f.includes("1/2"), "closed find");
    await input.typeText("b");
    expect(composerRow(await r.frame())).toContain("abc");
  });

  test("f finds highlighted text across styles, wraps through hits and leaves the draft alone", async () => {
    const text = [
      "first **Need**le",
      numbered("middle", 45),
      "last needle",
      numbered("tail", 45),
    ].join("\n");
    const r = await rig(80, { items: [assistant(text)] });
    const input = r.t.mockInput;
    input.pressTab();
    await input.typeText("unsent");
    input.pressEscape();
    await r.frame();
    input.pressKey("f");
    await input.typeText("needle");
    const found = await r.until((f) => f.includes("1/2"), "find counter", 500);
    expect(found).toContain("last needle");
    const highlight = r.t
      .captureSpans()
      .lines.flatMap((l) => l.spans)
      .filter((s) => s.bg.equals(TONE.yellow.color))
      .map((s) => s.text)
      .join("");
    expect(highlight).toContain("needle");
    input.pressEnter();
    expect(await r.until((f) => f.includes("2/2"), "previous match")).toContain("first Needle");
    input.pressEnter();
    await r.until((f) => f.includes("last needle"), "wrapped");
    input.pressEscape();
    const closed = await r.frame();
    expect(closed).not.toContain("1/2");
    expect(closed).toContain("last needle");
    expect(composerRow(closed)).toContain("unsent");
    input.pressKey("END");
    await r.until((f) => f.includes("tail-45"), "bottom");
  });
});

const WORK: Item[] = [
  { id: "u1", kind: "user", text: "tidy up", at: 1 },
  { id: "r1", kind: "reasoning", text: "first idea", at: 1 },
  call("t1", "Read", "read", "/src/a.ts"),
  { id: "r2", kind: "reasoning", text: "**Second** idea", at: 1 },
  call("t2", "Read", "read", "/src/b.ts"),
  call("t3", "Grep", "search", "TODO"),
  {
    ...call("t4", "Bash", "run", "cd /work && make"),
    status: "failed",
    output: numbered("err", 10),
  },
  { ...call("t5", "Bash", "run", "ls"), output: numbered("file", 8) },
  call("t6", "Bash", "run", "ls"),
  call("t7", "Edit", "edit", "/a/plan.md"),
  call("t8", "Edit", "edit", "/b/plan.md"),
  { id: "a1", kind: "assistant", text: "done", at: 1 },
];

describe("compact timeline", () => {
  test("opt+c copies the selected step in full without changing the timeline", async () => {
    const text = "# Plan\n\n**keep** this\n" + numbered("line", 60);
    const tool = { ...call("t", "Bash", "run", "make"), output: "\x1b[32mok\x1b[0m" };
    const r = await rig(110, { items: [assistant(text), tool, call("b", "Read", "read", "a.ts")] });
    const copy = spyOn(r.t.renderer, "copyToClipboardOSC52").mockReturnValue(true);
    const input = r.t.mockInput;
    input.pressKey("t");
    input.pressKey("HOME");
    input.pressKey("c", { meta: true });
    const frame = await r.frame();
    expect(copy).toHaveBeenLastCalledWith(text);
    expect(frame).toContain("⌥c copy");
    expect(frame).not.toContain("line-60");
    input.pressKey("j");
    input.pressKey("ç");
    expect(copy).toHaveBeenLastCalledWith("Bash make\nok\n\nRead a.ts");
    input.pressEnter();
    input.pressEnter();
    input.pressKey("c", { meta: true });
    expect(copy).toHaveBeenLastCalledWith("Bash make\nok");
    expect(await r.frame()).toContain("▾");
  });

  test("opt+t toggles the timeline from the composer without typing into the draft", async () => {
    const r = await rig(90);
    const input = r.t.mockInput;
    input.pressTab();
    await input.typeText("draft");
    for (const key of ["t", "†"]) {
      input.pressKey(key, { meta: key === "t" });
      expect(await r.frame()).toContain("Timeline  empty");
      input.pressKey(key, { meta: key === "t" });
      expect(await r.frame()).not.toContain("Timeline");
    }
    await input.typeText("!");
    expect(composerRow(await r.frame())).toContain("draft!");
  });

  test("opt+j/k and opt+h/l switch sessions and history without leaving the timeline", async () => {
    const r = await rig(100, { items: WORK });
    await r.pan.start({ agents: [{ profile: "claude" }], cwd: "/work", text: "alpha" });
    await r.until((f) => f.includes("sessions (2)") && f.includes("codex ·"), "two sessions");
    const input = r.t.mockInput;
    input.pressTab();
    await input.typeText("unsent");
    input.pressKey("o", { ctrl: true });
    input.pressKey("k");
    expect(await r.frame()).toContain("Timeline  5/6");
    input.pressKey("k", { meta: true });
    const next = await r.frame();
    expect(next).toMatch(/you +alpha/u);
    expect(next).not.toContain("unsent");
    input.pressKey("√");
    expect(await r.frame()).toContain("Timeline  6/6");
    input.pressKey("˛");
    expect(await r.frame()).toMatch(/you +alpha/u);
    input.pressKey("l", { meta: true });
    expect(await r.frame()).toContain("Timeline  6/6");
    input.pressKey("t", { meta: true });
    await input.typeText("!");
    expect(composerRow(await r.frame())).toContain("unsent!");
  });

  test("t collapses tool runs by default, e toggles tool calls, and enter unfolds a run or call", async () => {
    const r = await rig(92, { height: 40, items: WORK });
    const input = r.t.mockInput;
    input.pressKey("t");
    const compact = await r.frame();
    expect(compact).toContain("Timeline  6/6");
    expect(compact).toMatch(/you +tidy up/u);
    expect(compact).toContain("first idea");
    expect(compact).toContain("1 tool call");
    expect(compact).toContain("7 tool calls · 1 failed");
    expect(compact).not.toMatch(/Read|Grep|Bash|Edit|make|err-5|file-5/u);

    // e toggles to the detailed tools view (same folding for >6 runs)
    input.pressKey("e");
    const detailed = await r.frame();
    expect(detailed).toContain("Timeline  10/10  ·  tools");
    expect(detailed).toMatch(/✓ Read +\/src\/a.ts/u);
    expect(detailed).toContain("3 more calls · 1 failed");
    expect(detailed).not.toMatch(/make|err-5|file-5/u);
    input.pressKey("k");
    input.pressArrow("up");
    input.pressArrow("up");
    input.pressEnter();
    const calls = await r.frame();
    expect(calls).toContain("Timeline  7/12  ·  tools");
    expect(calls).toMatch(/✗ Bash +cd \/work && make/u);
    expect(calls).not.toContain("err-5");
    input.pressEnter();
    const expanded = await r.frame();
    expect(expanded).toContain("err-5");
    expect(expanded).not.toContain("file-5");

    // e collapses back to the summary view, landing on the enclosing tool-run row
    input.pressKey("e");
    const collapsed = await r.frame();
    expect(collapsed).toContain("Timeline  5/6");
    expect(collapsed).not.toContain("err-5");
    expect(collapsed).not.toMatch(/Read|Bash/u);

    // enter on a collapsed tool-run row opens just that run in place
    input.pressEnter();
    const openedRun = await r.frame();
    expect(openedRun).toContain("Timeline  5/12");
    expect(openedRun).toContain("1 tool call");
    expect(openedRun).toMatch(/✗ Bash +cd \/work && make/u);
    input.pressEscape();
    const back = await r.until((f) => f.includes("Explored"), "restored transcript");
    expect(back).not.toMatch(/Timeline|first idea/u);
  });

  test("the timeline keeps permission requests pending without advertising inactive keys", async () => {
    const r = await rig(100);
    const input = r.t.mockInput;
    input.pressKey("t");
    const [session] = await r.pan.sessions();
    await r.pan.send({ ids: [session!.id], text: "PERMIT example" });
    const waiting = await r.until((f) => f.includes("1 waiting"), "permission alert");
    expect(waiting).not.toContain("Allow ⌃y");
    input.pressKey("y", { ctrl: true });
    input.pressEscape();
    await r.until((f) => f.includes("Allow ⌃y"), "permission request");
    expect(await r.pan.pending()).toHaveLength(1);
  });

  test("resync with regenerated message IDs keeps the same expanded step", async () => {
    const spy = new Spy();
    const items: Item[] = [
      assistant("summary\nfirst detail"),
      { id: "b", kind: "user", text: "next", at: 2 },
    ];
    const r = await rig(90, { wrap: spy.wrap, items });
    const input = r.t.mockInput;
    input.pressKey("t");
    input.pressArrow("up");
    input.pressEnter();
    expect(await r.frame()).toContain("first detail");
    items[0] = { ...items[0]!, id: "regenerated" };
    spy.emit({ type: "connection", state: "open", resync: true });
    const reloaded = await r.until((f) => f.includes("reconnected"), "full resync");
    expect(reloaded).toContain("Timeline  1/2");
    expect(reloaded).toContain("first detail");
  });

  test("ctrl+c closes the timeline and resumes the draft", async () => {
    const r = await rig(90);
    const input = r.t.mockInput;
    input.pressTab();
    await input.typeText("draft");
    input.pressKey("o", { ctrl: true });
    expect(await r.frame()).toContain("Timeline");
    input.pressKey("c", { ctrl: true });
    await input.typeText("!");
    expect(composerRow(await r.frame())).toContain("draft!");
  });

  test("a growing tool run keeps the inspected call visible, including its live result", async () => {
    const spy = new Spy();
    const tools = Array.from({ length: 6 }, (_, i) =>
      call(String(i), "Read", "read", `src/${i}.ts`),
    );
    const r = await rig(70, { wrap: spy.wrap, items: tools });
    const input = r.t.mockInput;
    input.pressKey("t");
    expect(await r.frame()).toContain("6 tool calls");
    input.pressKey("e");
    const start = await r.frame();
    await r.t.mockMouse.scroll(4, rowOf(start, "src/5.ts"), "up");
    expect(await r.frame()).toContain("Timeline  5/6");
    input.pressEnter();
    const [session] = await r.pan.sessions();
    const sessionId = session!.id;
    spy.emit({ type: "item", sessionId, item: { ...tools[4]!, output: "fresh content" } });
    spy.emit({ type: "item", sessionId, item: call("6", "Read", "read", "src/6.ts") });
    const more = await r.frame();
    expect(more).toContain("Timeline  5/7");
    expect(more).toContain("fresh content");
    input.pressKey("HOME");
    expect(await r.frame()).toContain("Timeline  1/7");
  });

  test("unfolding a long tool name shows the full call and plain terminal output", async () => {
    const tool = call("long", "very_long_tool_name", "run", "check");
    const r = await rig(48, { items: [{ ...tool, output: "\u001b[33mcolored\u001b[0m output" }] });
    r.t.mockInput.pressKey("t");
    r.t.mockInput.pressEnter();
    r.t.mockInput.pressEnter();
    const frame = await r.frame();
    expect(frame).toContain("very_long_tool_name");
    expect(frame).toContain("colored output");
  });

  test("an empty timeline follows the first nonblank message", async () => {
    const spy = new Spy();
    const r = await rig(60, { wrap: spy.wrap, items: [assistant("")] });
    const input = r.t.mockInput;
    input.pressKey("t");
    input.pressEnter();
    expect(await r.frame()).toContain("Timeline  empty");
    const [session] = await r.pan.sessions();
    spy.emit({ type: "delta", sessionId: session!.id, itemId: "a1", text: "hello\nworld" });
    const first = await r.frame();
    expect(first).toContain("Timeline  1/1");
    expect(first).toContain("hello");
    expect(first).not.toContain("world");
  });

  test("/timeline pages through long details and returns to the composer", async () => {
    const r = await rig(68, { items: [assistant("# Result\n\n" + numbered("line", 42))] });
    const input = r.t.mockInput;
    input.pressTab();
    await input.typeText("/timeline");
    input.pressEnter();
    const compact = await r.frame();
    expect(compact).toContain("Timeline  1/1");
    expect(compact).toMatch(/assistant +Result/u);
    expect(compact).not.toContain("line-42");
    input.pressEnter();
    expect(await r.frame()).toContain("line-1");
    r.t.resize(41, 24);
    await r.frame();
    for (let i = 0; i < 10; i++) input.pressKey("\u001B[6~");
    expect(await r.frame()).toContain("line-42");
    input.pressEscape();
    await r.until((f) => !f.includes("Timeline"), "closed timeline");
    await input.typeText("continue");
    expect(composerRow(await r.frame())).toContain("continue");
  });

  test("opt+k at the first session keeps the inspected step and transcript position", async () => {
    const r = await rig(90, { items: [assistant(numbered("line", 80))] });
    const input = r.t.mockInput;
    input.pressKey("\u001B[5~");
    const before = await r.until((f) => !f.includes("line-80"), "scrolled up");
    input.pressKey("t");
    input.pressEnter();
    expect(await r.frame()).toContain("line-2");
    input.pressKey("k", { meta: true });
    expect(await r.frame()).toContain("line-2");
    input.pressKey("t");
    const back = await r.frame();
    expect(back.match(/line-\d+/u)?.[0]).toBe(before.match(/line-\d+/u)?.[0]);
  });

  test("ctrl+o keeps draft and transcript position while following or inspecting live steps", async () => {
    const spy = new Spy();
    const r = await rig(90, { wrap: spy.wrap, items: [assistant(numbered("line", 80))] });
    const input = r.t.mockInput;
    input.pressKey("\u001B[5~");
    await r.until((f) => !f.includes("line-80"), "scrolled up");
    input.pressTab();
    await input.typeText("unsent");
    const before = await r.frame();
    input.pressKey("o", { ctrl: true });
    expect(await r.frame()).toContain("Timeline  1/1");
    const [session] = await r.pan.sessions();
    const sessionId = session!.id;
    spy.emit({ type: "item", sessionId, item: call("t", "Read", "read", "pan.ts") });
    expect(await r.frame()).toContain("Timeline  2/2");
    input.pressArrow("up");
    spy.emit({
      type: "item",
      sessionId,
      item: { id: "n", kind: "notice", level: "error", text: "oops", at: 0 },
    });
    const pinned = await r.frame();
    expect(pinned).toContain("Timeline  1/3");
    expect(pinned).toContain("oops");
    input.pressKey("END");
    expect(await r.frame()).toContain("Timeline  3/3");
    input.pressKey("o", { ctrl: true });
    await r.frame();
    await input.typeText("!");
    const back = await r.frame();
    expect(composerRow(back)).toContain("unsent!");
    expect(back.match(/line-\d+/u)?.[0]).toBe(before.match(/line-\d+/u)?.[0]);
  });
});

function numbered(prefix: string, count: number) {
  return Array.from({ length: count }, (_, i) => `${prefix}-${i + 1}`).join("\n");
}

function assistant(text: string): Item {
  return { id: "a1", kind: "assistant", text, at: 1 };
}

function linesOf(frame: string) {
  return frame.split("\n").filter((l) => l.length > 0);
}

function composerRow(frame: string) {
  const row = linesOf(frame).findLast((line) => /│[›◈] /u.test(line));
  return row?.slice(row.indexOf("│")) ?? "";
}

function statusRow(frame: string) {
  return linesOf(frame).at(-1) ?? "";
}

async function startPermit(r: Rig) {
  const result = await r.pan.start({
    agents: [{ profile: "claude" }],
    cwd: "/work",
    text: "PERMIT rm",
  });
  await r.until((f) => f.includes("waiting elsewhere") || f.includes("⚠ run Bash"), "the prompt");
  return result.sessions[0]!.id;
}

describe("layout at different widths", () => {
  test("the composer fits timeline, enhance and history shortcuts in 80 columns", async () => {
    const r = await rig(80);
    r.t.mockInput.pressTab();
    const status = statusRow(await r.frame());
    expect(status).toContain("⌥t timeline · ⌥⇧e enhance · ⌃r history");
    expect(Bun.stringWidth(status)).toBeLessThanOrEqual(80);
  });

  test.each([50, 80, 140])(
    "%i cols: nothing overflows, wide titles keep the border aligned",
    async (width) => {
      const r = await rig(width);
      const frame = await r.until((f) => f.includes("42%"), "usage");
      for (const line of linesOf(frame)) {
        expect(Bun.stringWidth(line)).toBeLessThanOrEqual(width);
      }
      const row = linesOf(frame).find((l) => l.includes("codex") && l.includes("日本"))!;
      expect(row).toBeDefined();
      const listRight = { 50: width, 80: width, 140: width - 42 }[width];
      expect(Bun.stringWidth(row.slice(0, row.indexOf("│", 1) + 1))).toBe(listRight);
      if (width >= 100) {
        expect(frame).toContain("usage");
        expect(frame).toContain("week");
      } else {
        const lines = linesOf(frame);
        const usage = lines.findIndex((l) => l.includes(" usage "));
        expect(usage).toBeGreaterThanOrEqual(0);
        expect(usage).toBeLessThan(lines.findIndex((l) => l.includes(" sessions (1) ")));
        expect(lines.find((l) => l.includes("Codex"))).toContain("week  42%");
        expect(lines.at(-1)).not.toContain("Codex 42%");
      }
    },
  );

  test("opt+u loops: panel → summary in the list's bottom border → no usage → panel; the status line keeps its hints (Finnish layout: ü)", async () => {
    const r = await rig(140);
    await r.until((f) => f.includes(" usage ") && f.includes("week"), "usage panel");
    await r.t.mockInput.typeText("ü");
    const border = await r.until((f) => !f.includes(" usage "), "the panel hidden");
    expect(listBoxBottom(border)).toContain("claude 42%");
    expect(statusRow(border)).not.toContain("claude 42%");
    expect(statusRow(border)).toContain("q quit");
    expect(listBoxWidth(border)).toBe(140);
    r.t.mockInput.pressKey("u", { meta: true });
    const off = await r.until((f) => !listBoxBottom(f).includes("42%"), "usage off");
    expect(off).not.toContain("claude 42%");
    expect(off).not.toContain(" usage ");
    r.t.mockInput.pressKey("u", { meta: true });
    await r.until((f) => f.includes(" usage ") && f.includes("week"), "the panel again");
  });

  test("redraws on resize: the usage panel moves above the list, then to the list's bottom border when rows run out", async () => {
    const r = await rig(140);
    await r.until((f) => f.includes(" usage ") && f.includes("week"), "usage panel");
    r.t.resize(60, 24);
    const narrow = await r.until((f) => linesOf(f)[0]!.includes(" usage "), "usage above the list");
    for (const line of linesOf(narrow)) {
      expect(Bun.stringWidth(line)).toBeLessThanOrEqual(60);
    }
    r.t.resize(60, 12);
    const short = await r.until((f) => !f.includes(" usage "), "no room for usage");
    expect(listBoxBottom(short)).toContain("claude 42%");
    expect(statusRow(short)).not.toContain("claude 42%");
    r.t.resize(140, 30);
    await r.until((f) => f.includes(" usage "), "wide layout again");
  });
});

describe("prompts", () => {
  test("ctrl+y never answers a background session; ctrl+g jumps to it", async () => {
    const r = await rig(100);
    const claude = await startPermit(r);
    r.t.mockInput.pressKey("j");
    r.t.mockInput.pressKey("j");
    const elsewhere = await r.until(
      (f) => f.includes("1 waiting elsewhere: claude"),
      "elsewhere line",
    );
    expect(elsewhere).not.toContain("Allow");
    expect(elsewhere).toMatch(/ \? now +claude/u);
    expect(elsewhere).toContain("⚑ 1 waiting");
    expect(r.bells()).toBe(1);
    expect(r.title()).toBe("pan · 1 waiting");
    r.t.mockInput.pressKey("y", { ctrl: true });
    await r.until((f) => f.includes("nothing waiting here"), "refusal notice");
    expect(await r.pan.pending()).toHaveLength(1);
    r.t.mockInput.pressKey("g", { ctrl: true });
    await r.until((f) => f.includes("/1  Allow ⌃y   /2  Deny ⌃n"), "own prompt");
    r.t.mockInput.pressKey("y", { ctrl: true });
    await r.until((f) => f.includes("(allow)"), "the allowed reply");
    expect(await r.pan.pending()).toHaveLength(0);
    expect((await r.pan.detail(claude)).items.at(-1)).toMatchObject({ kind: "assistant" });
  });

  test("ctrl+g never carries text written for no session to the one it jumps to; ↑ recalls it", async () => {
    const r = await rig(100);
    const claude = await startPermit(r);
    r.t.mockInput.pressKey("A", { shift: true });
    await r.until((f) => f.includes("archived"), "archived view, nothing selected");
    r.t.mockInput.pressTab();
    await r.t.mockInput.typeText("for a new session");
    await r.until((f) => composerRow(f).includes("for a new session"), "the draft");
    r.t.mockInput.pressKey("g", { ctrl: true });
    const jumped = await r.until((f) => f.includes("/1  Allow ⌃y"), "jumped");
    expect(composerRow(jumped)).not.toContain("for a new session");
    r.t.mockInput.pressEnter();
    r.t.mockInput.pressArrow("up");
    await r.until((f) => composerRow(f).includes("for a new session"), "recalled");
    const sent = (await r.pan.detail(claude)).items.flatMap((i) =>
      i.kind === "user" ? [i.text] : [],
    );
    expect(sent).not.toContain("for a new session");
  });

  test("prompts with the same id in two sessions each ring and resolve apart", async () => {
    const r = await rig(100);
    await r.pan.start({
      agents: [{ profile: "claude" }, { profile: "agy" }],
      cwd: "/work",
      text: "PERMIT rm",
    });
    await r.until((f) => f.includes("⚑ 2 waiting"), "both prompts");
    expect(r.bells()).toBe(2);
    r.t.mockInput.pressKey("g", { ctrl: true });
    await r.until((f) => f.includes("/1  Allow"), "a prompt");
    r.t.mockInput.pressKey("y", { ctrl: true });
    const after = await r.until((f) => f.includes("(allow)"), "the allowed reply");
    expect(after).toContain("1 waiting elsewhere");
    expect(r.title()).toBe("pan · 1 waiting");
  });
});

describe("model and context", () => {
  test("the status line shows the session's cache hits, cost and the host's round-trip time", async () => {
    const spy = new Spy();
    const wrap = (client: PanClient) =>
      new Proxy(spy.wrap(client), {
        get: (target, key, receiver) =>
          key === "latencyMs" ? () => 42 : Reflect.get(target, key, receiver),
      });
    const r = await rig(200, { wrap });
    const [codex] = await r.pan.sessions();
    const context = {
      usedTokens: 100_000,
      windowTokens: 200_000,
      inputTokens: 80_000,
      cacheReadTokens: 60_000,
      costUsd: 1.234,
    };
    spy.emit({ type: "session", session: { ...codex!, context } });
    const frame = await r.until((f) => statusRow(f).includes("75% cache"), "the cache share");
    expect(statusRow(frame)).toMatch(/ctx 50% · 100k.*75% cache.*\$1\.23.*42ms/u);
  });

  test("a row's model fills with its context use; the status line brackets it as model@effort", async () => {
    const spy = new Spy();
    const r = await rig(160, { wrap: spy.wrap });
    const [codex] = await r.pan.sessions();
    const context = { usedTokens: 100_000, windowTokens: 200_000 };
    const session = { ...codex!, model: "claude-opus-5-5", effort: "high", context };
    spy.emit({ type: "session", session });
    const frame = await r.until((f) => f.includes("opus 5.5"), "the model");
    expect(statusRow(frame)).toMatch(/^ask +\[ opus 5\.5@high \] +ctx 50% · 100k +enter write/u);
    expect(linesOf(frame).at(-1)).not.toContain("42%");
    const row = r.t.captureSpans().lines.find((l) => l.spans.some((s) => s.text.includes("日本")))!;
    const filled = row.spans.filter((s) => s.bg.equals(TONE.yellow.color));
    const track = row.spans.filter((s) => s.bg.equals(TONE.faint.color));
    const cellsOf = (spans: typeof filled) => spans.reduce((sum, s) => sum + s.width, 0);
    expect(cellsOf(filled)).toBe(cellsOf(track) + 1);
    // the name sits at the end of the bar
    expect([...filled, ...track].map((s) => s.text).join("")).toMatch(/ opus 5\.5 $/u);
  });
});

function rowOf(frame: string, text: string) {
  return linesOf(frame).findIndex((line) => line.includes(text));
}

const WORKER_REF = "claude:6758485a";
const WORKER_ID = "6758485a-52a0-4b13-9494-2563ad993992";

async function workerRig(text: string, width = 80, kind: "assistant" | "user" = "assistant") {
  return rig(width, {
    items: [{ id: "message", kind, text, at: 1 }],
    sessions: [
      {
        provider: "claude",
        session: { nativeId: WORKER_ID, title: "Worker", updatedAt: 1 },
        items: [assistant("worker transcript")],
      },
    ],
    ready: (f) => f.includes("sessions (2)") && f.includes(WORKER_REF),
  });
}

function position(frame: string, text: string) {
  const y = rowOf(frame, text);
  const line = linesOf(frame)[y]!;
  return { x: cells(line.slice(0, line.indexOf(text))), y };
}

describe("transcript session links", () => {
  test("the continuation of a full ID after a soft wrap opens the worker", async () => {
    const r = await workerRig(`claude:${WORKER_ID}`, 36);
    const frame = await r.frame();
    const { x, y } = position(frame, "3992");
    expect(y).toBe(rowOf(frame, WORKER_REF) + 1);
    await r.t.mockMouse.click(x + 3, y);
    expect(await r.frame()).toContain("worker transcript");
  });

  test.each([`(${WORKER_REF})`, `[worker](pan://session/${WORKER_REF})`])(
    "user text links %s and leaves fenced examples alone",
    async (ref) => {
      const r = await workerRig(`~~~\n${WORKER_REF}\n~~~\nask ${ref}`, 80, "user");
      const frame = await r.frame();
      const fence = position(frame, WORKER_REF);
      await r.t.mockMouse.click(fence.x, fence.y);
      expect(await r.frame()).toContain(`ask ${ref}`);
      const { x, y } = position(frame, "ask ");
      await r.t.mockMouse.click(x + 5, y);
      expect(await r.frame()).toContain("worker transcript");
    },
  );

  test.each(["(claude:6758485a)", "`(claude:6758485a)`"])(
    "clicks %s after wrapping and scrolling",
    async (ref) => {
      const r = await workerRig(
        `${numbered("earlier", 60)}\n${"word ".repeat(16)}日本 🚀 ${ref}\nend`,
        60,
      );
      const frame = await r.frame();
      expect(frame).not.toContain("earlier-1");
      const span = rowSpan(r, WORKER_REF)!;
      expect(span.attributes & TextAttributes.UNDERLINE).toBeTruthy();
      expect(span.fg.equals(RGBA.fromHex(PROVIDER_COLOR.claude))).toBe(true);
      const { x, y } = position(frame, WORKER_REF);
      await r.t.mockMouse.click(x - 1, y);
      await r.t.mockMouse.click(x + WORKER_REF.length, y);
      expect(await r.frame()).toContain("earlier-60");
      await r.t.mockMouse.click(x, y);
      expect(await r.frame()).toContain("worker transcript");
    },
  );

  test("a labeled session link opens archived history without an external hyperlink", async () => {
    const r = await workerRig(`${WORKER_REF} [see worker](pan://session/claude:${WORKER_ID})`);
    await r.pan.archive({ ids: [`claude:${WORKER_ID}`], archived: true });
    await r.until((f) => f.includes("sessions (1)"), "worker archived");
    r.t.mockInput.pressKey(" ");
    const frame = await r.until((f) => f.includes("1 marked"), "source marked");
    const { x, y } = position(frame, "see worker");
    const attr = r.t.renderer.currentRenderBuffer.withBuffers((buf) => buf.attributes[y * 80 + x]!);
    expect(getLinkId(attr)).toBe(0);
    await r.t.mockMouse.click(x + 9, y);
    const opened = await r.frame();
    expect(opened).toContain("archived (1)");
    expect(infoRow(opened)).toContain("claude");
    expect(opened).toContain("worker transcript");
  });

  test("fences, unknown references, right clicks and drag selection leave the session open", async () => {
    const r = await workerRig(
      `\`\`\`\n${WORKER_REF}\n\`\`\`\nunknown claude:aaaaaa\ncopy ${WORKER_REF}`,
    );
    const frame = await r.frame();
    const copy = spyOn(r.t.renderer, "copyToClipboardOSC52").mockReturnValue(true);
    const fence = position(frame, WORKER_REF);
    const unknown = position(frame, "claude:aaaaaa");
    await r.t.mockMouse.click(fence.x, fence.y);
    await r.t.mockMouse.click(unknown.x, unknown.y);
    const { x, y } = position(frame, "copy ");
    await r.t.mockMouse.click(x + 5, y, 2);
    await r.t.mockMouse.drag(x + 5, y, x + 5 + WORKER_REF.length - 1, y);
    expect(await r.frame()).toContain("copy claude:");
    expect(copy).toHaveBeenCalledWith(WORKER_REF);
  });

  test("new children link existing references, disambiguate by full ID and expand the parent", async () => {
    const spy = new Spy();
    const text = `${WORKER_REF} or claude:${WORKER_ID}`;
    const r = await rig(90, { wrap: spy.wrap, items: [assistant(text)] });
    const frame = await r.until((f) => f.includes(WORKER_REF), "initial reference");
    const { x, y } = position(frame, WORKER_REF);
    await r.t.mockMouse.click(x, y);
    expect(infoRow(await r.frame())).toContain("codex");
    const [root] = await r.pan.sessions();
    const child = {
      ...root!,
      id: `claude:${WORKER_ID}`,
      nativeId: WORKER_ID,
      provider: "claude" as const,
      profile: "claude",
      title: "New worker",
      lastMessage: "",
      parentId: root!.id,
    };
    r.world.saved.set(child.id, { session: child, items: [assistant("child transcript")] });
    spy.emit({ type: "session", session: child });
    await r.until((f) => f.includes("▸1 "), "collapsed child");
    expect(rowSpan(r, WORKER_REF)!.attributes & TextAttributes.UNDERLINE).toBeTruthy();
    spy.emit({
      type: "session",
      session: {
        ...child,
        id: `${WORKER_REF}ff`,
        nativeId: "6758485aff",
        title: "Other worker",
      },
    });
    const collapsed = await r.until((f) => f.includes("▸2 "), "ambiguous prefix");
    const link = position(collapsed, WORKER_REF);
    await r.t.mockMouse.click(link.x + 3, link.y);
    expect(await r.frame()).toContain("▸2 ");
    const full = position(collapsed, WORKER_ID);
    await r.t.mockMouse.click(full.x, full.y);
    const opened = await r.frame();
    expect(opened).toMatch(/▌.*[└├]─ New worker/u);
    expect(opened).toContain("child transcript");
  });
});

describe("mouse", () => {
  test("dragging across the shifted draft copies just the selected text", async () => {
    const r = await rig(100);
    const copy = spyOn(r.t.renderer, "copyToClipboardOSC52").mockReturnValue(true);
    r.t.mockInput.pressTab();
    await r.t.mockInput.typeText("my draft text");
    const frame = await r.until((f) => composerRow(f).includes("my draft text"), "draft");
    const y = rowOf(frame, "│› ");
    const x = MASCOT_SLOT + "│› my ".length;
    await r.t.mockMouse.drag(x, y, x + 4, y);
    expect(copy).toHaveBeenCalledWith("draft");
  });

  test("cmd+c copies the selection and cmd with a letter never runs that letter's shortcut", async () => {
    const r = await rig(100, { kittyKeyboard: true });
    const copy = spyOn(r.t.renderer, "copyToClipboardOSC52").mockReturnValue(true);
    const keys = r.t.mockInput;
    for (const letter of ["c", "t"]) {
      keys.pressKey(letter, { super: true });
      const f = await r.frame();
      expect(f).not.toContain("categorized");
      expect(statusRow(f)).toContain("enter write");
    }
    expect(copy).not.toHaveBeenCalled();
    keys.pressTab();
    await keys.typeText("my draft");
    keys.pressKey("a", { super: true });
    keys.pressKey("c", { super: true });
    await r.until(() => copy.mock.calls.length > 0, "the copy");
    expect(copy).toHaveBeenCalledWith("my draft");
    expect(composerRow(await r.frame())).toContain("my draft");
    keys.pressEscape();
    await r.until((f) => statusRow(f).includes("enter write"), "the list");
    keys.pressKey("c");
    await r.until((f) => f.includes("· categorized"), "c alone still groups by category");
  });

  test("a click on a list row selects it; a click on the composer writes there", async () => {
    const r = await rig(100);
    await r.pan.start({ agents: [{ profile: "claude" }], cwd: "/work", text: "hello" });
    await r.until((f) => f.includes("sessions (2)"), "two sessions");
    const frame = await r.frame();
    await r.t.mockMouse.click(10, rowOf(frame, "日本"));
    await r.until((f) => f.includes("╭─ codex · "), "the clicked row selected");
    await r.t.mockMouse.click(10, rowOf(frame, "claude"));
    await r.until((f) => f.includes("╭─ claude · "), "the other row selected");
    await r.t.mockMouse.click(MASCOT_SLOT + 10, rowOf(frame, "│› "));
    await r.until((f) => statusRow(f).includes("enter send"), "the composer has the keys");
  });

  test("clicking the shifted info border focuses the draft", async () => {
    const r = await rig(100);
    const frame = await r.frame();
    const y = rowOf(frame, "╭─ codex");
    await r.t.mockMouse.click(MASCOT_SLOT + 5, y);
    await r.t.mockInput.typeText("draft");
    expect(composerRow(await r.frame())).toContain("│› draft");
  });
});

describe("keys", () => {
  test("ctrl+c quits while the composer has focus and a turn is running", async () => {
    const r = await rig(80);
    r.t.mockInput.pressTab();
    await r.t.mockInput.typeText("PERMIT half typed");
    void r.pan.start({ agents: [{ profile: "claude" }], cwd: "/work", text: "PERMIT x" });
    r.t.mockInput.pressCtrlC();
    await r.done;
    expect(r.t.renderer.isDestroyed).toBe(true);
  });

  test("→ on the list writes to the selection; ← in an empty composer goes back to the list", async () => {
    const r = await rig(100);
    r.t.mockInput.pressArrow("right");
    await r.t.mockInput.typeText("ab");
    r.t.mockInput.pressArrow("left");
    await r.t.mockInput.typeText("q");
    await r.until((f) => composerRow(f).includes("aqb"), "← moved the cursor in a draft");
    for (const _ of "aqb") {
      r.t.mockInput.pressBackspace();
      r.t.mockInput.pressKey("DELETE");
    }
    await r.until((f) => emptyComposer(f), "the empty composer");
    r.t.mockInput.pressArrow("left");
    r.t.mockInput.pressKey("q");
    await r.done;
    expect(r.t.renderer.isDestroyed).toBe(true);
  });

  test("a drag over the transcript copies its text, noted at the right of the composer's bottom border; opt+c copies the selection again, ctrl+c quits all the same", async () => {
    const r = await rig(100, { items: [assistant("copy this line please")] });
    const copied: string[] = [];
    spyOn(r.t.renderer, "copyToClipboardOSC52").mockImplementation((text: string) => {
      copied.push(text);
      return true;
    });
    const frame = await r.until((f) => f.includes("copy this line please"), "the transcript");
    const y = linesOf(frame).findIndex((l) => l.includes("copy this line"));
    const x = linesOf(frame)[y]!.indexOf("copy");
    await r.t.mockMouse.drag(x, y, x + 13, y);
    const notice = await r.until((f) => f.includes("copied"), "the copy notice");
    expect(linesOf(notice).at(-2)).toMatch(/╰─+.*copied 14 chars.*╯$/u);
    expect(linesOf(notice).findLast((l) => l.includes("╭─ "))).not.toContain("copied");
    expect(copied).toEqual(["copy this line"]);
    r.t.mockInput.pressKey("c", { meta: true });
    await r.frame();
    expect(copied).toEqual(["copy this line", "copy this line"]);
    r.t.mockInput.pressCtrlC();
    await r.done;
    expect(copied).toHaveLength(2);
  });

  test("dragging across code blocks, wrapped prose, quotes and user messages strips transcript chrome and rejoins soft wraps", async () => {
    const code = [
      "SELECT encode(",
      "        sha256('a │ b'),",
      "",
      "        'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'",
      "    ) AS checksum",
    ].join("\n");
    const prose = "Run the migration carefully before deploying to production servers.";
    const prompt = "please check this long prompt that wraps across lines cleanly";
    const r = await rig(44, {
      height: 36,
      items: [
        { id: "u1", kind: "user", text: prompt, at: Date.UTC(2026, 0, 1, 12, 0) },
        assistant(`${prose}\n\n> quoted line\n\n\`\`\`sql\n${code}\n\`\`\``),
      ],
    });
    const copied: string[] = [];
    spyOn(r.t.renderer, "copyToClipboardOSC52").mockImplementation((text: string) => {
      copied.push(text);
      return true;
    });
    const frame = await r.until((f) => f.includes("AS checksum"), "the code block");
    const rows = linesOf(frame);
    const codeTop = rows.findIndex((l) => l.includes("SELECT encode("));
    const codeEnd = rows.findIndex((l) => l.includes("AS checksum"));
    // Start inside the reply border (col 1, skipping "▎") and drag across wrapped & indented code lines.
    await r.t.mockMouse.drag(
      rows[codeTop]!.indexOf("▎") + 1,
      codeTop,
      rows[codeEnd]!.indexOf("checksum") + "checksum".length - 1,
      codeEnd,
    );
    await r.frame();
    expect(copied.at(-1)).toBe(code);
    r.t.mockInput.pressKey("c", { meta: true });
    await r.frame();
    expect(copied.at(-1)).toBe(code);

    const proseTop = rows.findIndex((l) => l.includes("Run the migration"));
    const quoteRow = rows.findIndex((l) => l.includes("quoted line"));
    await r.t.mockMouse.drag(
      rows[proseTop]!.indexOf("▎"),
      proseTop,
      rows[quoteRow]!.indexOf("quoted line") + "quoted line".length - 1,
      quoteRow,
    );
    await r.frame();
    expect(copied.at(-1)).toBe(`${prose}\n\nquoted line`);

    const userTop = rows.findIndex((l) => l.includes("please check"));
    const userEnd = rows.findIndex((l) => l.includes("cleanly"));
    await r.t.mockMouse.drag(
      rows[userTop]!.indexOf("▌"),
      userTop,
      rows[userEnd]!.length - 1,
      userEnd,
    );
    await r.frame();
    expect(copied.at(-1)).toBe(prompt);
  });

  test("opt+a selects the whole draft: opt+c copies it, backspace clears it (Finnish layout: , ç)", async () => {
    const r = await rig(100);
    const copied: string[] = [];
    spyOn(r.t.renderer, "copyToClipboardOSC52").mockImplementation((text: string) => {
      copied.push(text);
      return true;
    });
    r.t.mockInput.pressTab();
    await r.t.mockInput.typeText("first line");
    await r.t.mockInput.typeText("\uF8FF");
    await r.t.mockInput.typeText("ç");
    await r.until((f) => f.includes("copied"), "the copy notice");
    expect(copied).toEqual(["first line"]);
    expect(composerRow(await r.frame())).toContain("first line ");
    r.t.mockInput.pressKey("a", { meta: true });
    r.t.mockInput.pressBackspace();
    await r.until((f) => emptyComposer(f), "the empty composer");
  });

  test("from the composer opt+j/k step down / up the list, opt+h/l go back / forward (Finnish layout: √ ª ˛ ﬁ)", async () => {
    const r = await rig(100);
    await r.pan.start({ agents: [{ profile: "claude" }], cwd: "/work", text: "alpha" });
    await r.pan.start({ agents: [{ profile: "agy" }], cwd: "/work", text: "beta" });
    await r.until((f) => f.includes("sessions (3)") && f.includes("codex ·"), "three sessions");
    r.t.mockInput.pressTab();
    const steps: [string, string][] = [
      ["ª", "claude"],
      ["√", "codex"],
      ["ª", "claude"],
      ["ª", "agy"],
      ["˛", "claude"],
      ["˛", "codex"],
      ["ﬁ", "claude"],
      ["ﬁ", "agy"],
    ];
    for (const [key, profile] of steps) {
      await r.t.mockInput.typeText(key);
      await r.until((f) => f.includes(`${profile} ·`), `${key} shows ${profile}`);
    }
    r.t.mockInput.pressKey("h", { meta: true });
    await r.until((f) => f.includes("claude ·"), "opt+h as meta");
  });

  test("from the composer opt+space marks / unmarks sessions without typing (meta or macOS NBSP)", async () => {
    const r = await rig(100);
    await r.pan.start({ agents: [{ profile: "claude" }], cwd: "/work", text: "alpha" });
    await r.until((f) => f.includes("sessions (2)") && f.includes("codex ·"), "two sessions");
    r.t.mockInput.pressTab();
    r.t.mockInput.pressKey("k", { meta: true });
    await r.until((f) => f.includes("claude ·"), "top session selected");
    await r.t.mockInput.typeText("hello");
    await r.until((f) => composerRow(f).includes("› hello "), "draft typed");

    r.t.mockInput.pressKey(" ", { meta: true });
    const one = await r.until((f) => f.includes("1 marked"), "opt+space marks first session");
    expect(composerRow(one)).toContain("› hello ");
    expect(statusRow(one)).toContain("enter send");

    r.t.mockInput.pressKey("\u00a0");
    const two = await r.until((f) => f.includes("2 marked"), "opt+space (NBSP) marks second");
    expect(composerRow(two)).toContain("› hello ");
    expect(composerRow(two)).not.toContain("\u00a0");

    r.t.mockInput.pressKey(" ", { meta: true });
    await r.until((f) => f.includes("1 marked"), "opt+space unmarks second");
    await r.t.mockInput.typeText("!");
    const typed = await r.until((f) => composerRow(f).includes("› hello! "), "no space inserted");
    expect(statusRow(typed)).toContain("enter send");
  });

  test("a draft isn't swapped while recalling sent lines' unsent text, reselecting its session, nor while sessions are marked", async () => {
    const r = await rig(100);
    await r.pan.start({ agents: [{ profile: "claude" }], cwd: "/work", text: "alpha" });
    await r.until((f) => f.includes("sessions (2)") && f.includes("codex ·"), "two sessions");
    r.t.mockInput.pressTab();
    await r.t.mockInput.typeText("sent line");
    r.t.mockInput.pressEnter();
    await r.until((f) => f.includes("codex heard: sent line"), "the reply");
    await r.t.mockInput.typeText("unsent");
    r.t.mockInput.pressArrow("up");
    await r.until((f) => composerRow(f).includes("sent line "), "the recalled line");
    r.t.mockInput.pressKey("j", { meta: true });
    await r.until((f) => f.includes("claude ·") && emptyComposer(f), "claude's empty draft");
    r.t.mockInput.pressKey("k", { meta: true });
    await r.until((f) => composerRow(f).includes("unsent "), "the unsent text back");
    await r.t.mockInput.typeText("!");
    r.t.mockInput.pressKey("k", { meta: true });
    await r.t.mockInput.typeText("?");
    await r.until(
      (f) => composerRow(f).includes("unsent!? "),
      "kept when the top session is reselected",
    );
    r.t.mockInput.pressEscape();
    await r.until((f) => statusRow(f).includes("enter write"), "the list focused");
    r.t.mockInput.pressKey(" ");
    await r.until(
      (f) => f.includes("1 marked") && composerRow(f).includes("unsent!? "),
      "kept while marked",
    );
  });

  test("quit flushes the active draft and restarting restores the attachment for its session", async () => {
    const nativeId = crypto.randomUUID();
    const stores: TuiStore[] = [];
    const r = await rig(115, {
      nativeId,
      saveStore: async (store) => {
        stores.push(store);
      },
    });
    const file = nodePath.join(r.home, "persist.png");
    await Bun.write(file, "png");
    r.t.mockInput.pressTab();
    await r.t.mockInput.typeText("review");
    await r.t.mockInput.pasteBracketedText(file);
    await r.until((f) => composerRow(f).includes("[Image #1: persist.png]"), "draft");
    r.t.mockInput.pressKey("c", { ctrl: true });
    await r.done;
    const store = stores.at(-1)!;
    const restored = await rig(115, { nativeId, store });
    await restored.until(
      (f) => composerRow(f).includes("review [Image #1: persist.png]"),
      "restored draft",
    );
    expect(spanColor(restored, "[Image #1: persist.png]")).toEqual(TONE.cyan.color);
    restored.t.mockInput.pressTab();
    restored.t.mockInput.pressEnter();
    await restored.until((f) => f.includes("codex heard: review"), "restored message");
    expect(restored.world.sent.at(-1)).toMatchObject({ text: "review", images: [file] });
  });

  test("two windows share drafts: an untouched composer follows the other, an edited one stays", async () => {
    const home = tempHome();
    try {
      const seeded = { nativeId: "one" };
      const a = await rig(100, { ...(await tuiPersistence(home)), ...seeded });
      const b = await rig(100, { ...(await tuiPersistence(home)), ...seeded });
      const drafted = async () => (await tuiPersistence(home)).store.drafts?.["codex:one"]?.text;
      a.t.mockInput.pressTab();
      await a.t.mockInput.typeText("from a");
      await a.until(() => true, "a frame");
      await Bun.sleep(300);
      expect(await drafted()).toBe("from a");
      b.t.mockInput.pressKey("r");
      await b.until((f) => composerRow(f).includes("from a "), "the other window's draft");

      a.t.mockInput.pressEnter();
      await a.until((f) => f.includes("codex heard: from a") && emptyComposer(f), "sent");
      await Bun.sleep(300);
      b.t.mockInput.pressKey("r");
      await b.until(emptyComposer, "the sent draft gone here too");

      b.t.mockInput.pressTab();
      await b.t.mockInput.typeText("b edits");
      await a.t.mockInput.typeText("a edits");
      await Bun.sleep(300);
      b.t.mockInput.pressEscape();
      await b.t.mockInput.typeText("r");
      expect(composerRow(await b.frame())).toContain("b edits ");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("a late acknowledgement leaves a draft from another window alone, its image included", async () => {
    const home = tempHome();
    try {
      const reply = gate();
      const wrap = (client: PanClient) => heldSends(client, reply.opened);
      const a = await rig(100, { ...(await tuiPersistence(home)), nativeId: "one", wrap });
      const image = nodePath.join(home, "shot.png");
      await Bun.write(image, "png");
      a.t.mockInput.pressTab();
      await a.t.mockInput.typeText("look");
      await a.t.mockInput.pasteBracketedText(image);
      await a.until((f) => composerRow(f).includes("look [Image #1: shot.png]"), "the draft");
      await Bun.sleep(300);
      a.t.mockInput.pressEnter();
      const b = await tuiPersistence(home);
      const { attachments } = b.store.drafts!["codex:one"]!;
      const newer = { text: "newer [Image #1: shot.png]", attachments };
      await b.saveStore({ ...b.store, drafts: { "codex:one": newer } });
      a.t.mockInput.pressEscape();
      await a.until((f) => statusRow(f).includes("enter write"), "the list focused");
      a.t.mockInput.pressKey("r");
      await a.until((f) => composerRow(f).includes("newer [Image #1: shot.png]"), "b's draft");
      reply.open();
      await a.until((f) => f.includes("codex heard: look"), "the acknowledgement");
      await Bun.sleep(300);
      expect(composerRow(await a.frame())).toContain("newer [Image #1: shot.png]");
      expect((await tuiPersistence(home)).store.drafts).toEqual({ "codex:one": newer });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test.each(["u before the reply", "u after the reply", "another session before the reply"])(
    "a broadcast's reply leaves the drafts of other windows alone: %s",
    async (when) => {
      const home = tempHome();
      const reply = gate();
      try {
        const wrap = (client: PanClient) => heldSends(client, reply.opened);
        const claude = { nativeId: "two", title: "second", updatedAt: Date.now() - 90_000 };
        const a = await rig(100, {
          ...(await tuiPersistence(home)),
          nativeId: "one",
          sessions: [{ provider: "claude", session: claude }],
          ready: (f) => f.includes("sessions (2)"),
          wrap,
        });
        const image = nodePath.join(home, "shot.png");
        await Bun.write(image, "png");
        a.t.mockInput.pressKey(" ");
        a.t.mockInput.pressKey(" ");
        a.t.mockInput.pressKey("k");
        await a.until((f) => f.includes("2 marked"), "both marked");
        a.t.mockInput.pressTab();
        await a.t.mockInput.typeText("FAST to all");
        await a.t.mockInput.pasteBracketedText(image);
        await a.until((f) => composerRow(f).includes("to all [Image #1: shot.png]"), "the text");
        a.t.mockInput.pressEnter();
        const b = await tuiPersistence(home);
        const attachments = [{ kind: "image" as const, name: "shot.png", path: image }];
        const drafts = {
          "claude:two": { text: "for two [Image #1: shot.png]", attachments },
          "codex:one": { text: "for one [Image #1: shot.png]", attachments },
        };
        await b.saveStore({ ...b.store, drafts });
        a.t.mockInput.pressEscape();
        await a.until((f) => statusRow(f).includes("enter write"), "the list focused");
        if (when === "u after the reply") {
          a.t.mockInput.pressKey("r");
          await a.frame();
          reply.open();
          await a.until(emptyComposer, "the sent text gone");
        }
        a.t.mockInput.pressKey("u");
        await a.until((f) => composerRow(f).includes("for one [Image"), "the session's draft");
        const other = when === "another session before the reply";
        const shown = other ? "for two [Image" : "for one [Image";
        if (other) {
          a.t.mockInput.pressKey("j");
          await a.until((f) => composerRow(f).includes(shown), "the other session's draft");
        }
        reply.open();
        await a.until(() => a.world.sent.length === 2, "sent to both");
        await Bun.sleep(350);
        expect(composerRow(await a.frame())).toContain(shown);
        expect((await tuiPersistence(home)).store.drafts).toEqual(drafts);
      } finally {
        reply.open();
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

  /** Two sessions, the first selected, and a second window's store. */
  async function draftRig(home: string, options: RigOptions = {}) {
    const session = { nativeId: "two", title: "second", updatedAt: 1000 };
    const r = await rig(100, {
      ...(await tuiPersistence(home)),
      nativeId: "one",
      sessions: [{ provider: "claude", session }],
      ready: (f) => f.includes("sessions (2)"),
      ...options,
    });
    const image = nodePath.join(home, "shot.png");
    await Bun.write(image, "png");
    return { r, keys: r.t.mockInput, image };
  }

  async function saveDraft(home: string, text: string | null) {
    const other = await tuiPersistence(home);
    const drafts = text === null ? {} : { "codex:one": { text, attachments: [] } };
    await other.saveStore({ ...other.store, drafts });
  }

  async function listKeys(r: Rig) {
    r.t.mockInput.pressEscape();
    await r.until((f) => statusRow(f).includes("enter write"), "the list focused");
  }

  test("text another window replaced is one ↑ away, though that window is gone", async () => {
    const home = tempHome();
    try {
      const { r, keys, image } = await draftRig(home);
      keys.pressTab();
      await keys.pasteBracketedText(image);
      await r.until((f) => composerRow(f).includes("[Image #1: shot.png]"), "the image");
      await Bun.sleep(350);
      await saveDraft(home, "typed over it");
      await listKeys(r);
      keys.pressKey("r");
      await r.until((f) => composerRow(f).includes("typed over it"), "the other draft");
      keys.pressTab();
      keys.pressArrow("up");
      await r.until((f) => composerRow(f).includes("[Image #1: shot.png]"), "the image back");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("a draft dropped by the shared limits stays one ↑ away", async () => {
    const home = tempHome();
    try {
      const { r, keys } = await draftRig(home);
      keys.pressTab();
      await keys.typeText("oldest draft");
      await Bun.sleep(350);
      const other = await tuiPersistence(home);
      const many = Array.from({ length: 50 }, (_, i) => [
        `codex:other-${i}`,
        { text: `${i}`, attachments: [] },
      ]);
      const drafts = { ...other.store.drafts, ...Object.fromEntries(many) };
      await other.saveStore({ ...other.store, drafts });
      await listKeys(r);
      keys.pressKey("r");
      await r.until(emptyComposer, "the evicted draft gone");
      keys.pressTab();
      keys.pressArrow("up");
      await r.until((f) => composerRow(f).includes("oldest draft"), "the text back");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("renaming a category onto one with a draft keeps that draft and puts the other in the history", async () => {
    const draft = (text: string) => ({ text, attachments: [] });
    const store: TuiStore = {
      categorized: true,
      categories: { "codex:one": "alpha", "claude:two": "beta" },
      categoryColors: {},
      drafts: { "category:alpha": draft("for alpha"), "category:beta": draft("for beta") },
    };
    const session = { nativeId: "two", title: "second", updatedAt: 1000 };
    const r = await rig(100, {
      store,
      nativeId: "one",
      sessions: [{ provider: "claude", session }],
      ready: (f) => composerRow(f).includes("for alpha"),
    });
    r.t.mockInput.pressKey("F2");
    await r.t.mockInput.typeText("beta");
    r.t.mockInput.pressEnter();
    await r.until((f) => f.includes("▸2 beta"), "one category");
    await r.until((f) => composerRow(f).includes("for beta"), "its own draft");
    r.t.mockInput.pressTab();
    r.t.mockInput.pressArrow("up");
    await r.until((f) => composerRow(f).includes("for alpha"), "the renamed one's draft");
  });

  test("/rename onto a category with a draft shows that draft and leaves it alone", async () => {
    const stores: TuiStore[] = [];
    const draft = { text: "for beta", attachments: [] };
    const r = await rig(100, {
      store: {
        categorized: true,
        categories: { "codex:one": "alpha", "claude:two": "beta" },
        categoryColors: {},
        drafts: { "category:beta": draft },
      },
      saveStore: async (store) => {
        stores.push(store);
      },
      nativeId: "one",
      sessions: [
        { provider: "claude", session: { nativeId: "two", title: "second", updatedAt: 1000 } },
      ],
      ready: (f) => f.includes("▸1 alpha"),
    });
    r.t.mockInput.pressTab();
    await r.t.mockInput.typeText("/rename beta");
    r.t.mockInput.pressEnter();
    await r.until((f) => composerRow(f).includes("for beta"), "its draft");
    await r.t.mockInput.typeText("!");
    await Bun.sleep(350);
    expect(stores.at(-1)!.drafts).toEqual({
      "category:beta": { text: "for beta!", attachments: [] },
    });
  });

  test("undo of an enhancement never overwrites a draft from another window", async () => {
    const home = tempHome();
    try {
      const wrap = (client: PanClient) =>
        new Proxy(client, {
          get: (target, key, receiver) =>
            key === "enhance" ? async () => "enhanced text" : Reflect.get(target, key, receiver),
        });
      const { r, keys } = await draftRig(home, { wrap });
      keys.pressTab();
      await keys.typeText("rough text");
      keys.pressKey("É");
      await r.until((f) => composerRow(f).includes("enhanced text"), "the enhancement");
      await Bun.sleep(350);
      await saveDraft(home, "other window");
      await listKeys(r);
      keys.pressKey("r");
      const after = await r.until((f) => composerRow(f).includes("other window"), "its draft");
      expect(after).not.toContain("enhanced prompt");
      keys.pressKey("n", { ctrl: true });
      await Bun.sleep(350);
      expect(composerRow(await r.frame())).toContain("other window");
      const { store } = await tuiPersistence(home);
      expect(store.drafts?.["codex:one"]?.text).toBe("other window");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test.each([
    { marked: false, title: "session" },
    { marked: true, title: "marked session" },
  ])(
    "the draft of a $title that leaves the list joins the history with its image",
    async ({ marked }) => {
      const home = tempHome();
      try {
        let gone = false;
        const wrap = (client: PanClient) =>
          new Proxy(client, {
            get: (target, key, receiver) =>
              key === "sessions"
                ? async (query: SessionQuery) => {
                    const all = await target.sessions(query);
                    return gone ? all.filter(({ id }) => id !== "codex:one") : all;
                  }
                : Reflect.get(target, key, receiver),
          });
        const { r, keys, image } = await draftRig(home, { wrap });
        keys.pressTab();
        await keys.pasteBracketedText(image);
        await r.until((f) => composerRow(f).includes("[Image #1: shot.png]"), "the image");
        await listKeys(r);
        if (marked) {
          keys.pressKey(" ");
          await r.until((f) => f.includes("1 marked"), "the mark");
        }
        gone = true;
        keys.pressKey("r");
        await r.until((f) => f.includes("sessions (1)"), "the session gone");
        keys.pressKey("u");
        await r.until(emptyComposer, "the empty composer");
        keys.pressTab();
        keys.pressArrow("up");
        await r.until((f) => composerRow(f).includes("[Image #1: shot.png]"), "the image back");
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

  test("a marked session's draft that another window sent never comes back over newer text", async () => {
    const home = tempHome();
    try {
      await saveDraft(home, "old");
      const { r, keys } = await draftRig(home);
      await r.until((f) => composerRow(f).includes("old "), "the draft");
      keys.pressKey(" ");
      keys.pressKey("k");
      await r.until((f) => f.includes("1 marked"), "the mark");
      await saveDraft(home, null);
      keys.pressKey("r");
      await r.frame();
      keys.pressKey("u");
      await Bun.sleep(350);
      expect(emptyComposer(await r.frame())).toBe(true);
      expect((await tuiPersistence(home)).store.drafts).toBeUndefined();
      await saveDraft(home, "new real draft");
      keys.pressKey("j");
      await Bun.sleep(350);
      keys.pressKey("k");
      await r.until((f) => composerRow(f).includes("new real draft"), "the newer draft");
      const { store } = await tuiPersistence(home);
      expect(store.drafts?.["codex:one"]?.text).toBe("new real draft");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("a failed broadcast keeps its image within reach of ↑ beside the draft that replaced it", async () => {
    const home = tempHome();
    const reply = gate();
    try {
      const wrap = (client: PanClient) => heldSends(client, reply.opened);
      const { r, keys, image } = await draftRig(home, { wrap });
      keys.pressKey(" ");
      keys.pressKey(" ");
      keys.pressKey("k");
      await r.until((f) => f.includes("2 marked"), "both marked");
      keys.pressTab();
      await keys.pasteBracketedText(image);
      await r.until((f) => composerRow(f).includes("[Image #1: shot.png]"), "the image");
      r.pan.send = async () => Promise.reject(new Error("host refused"));
      keys.pressEnter();
      await saveDraft(home, "other window");
      await listKeys(r);
      keys.pressKey("u");
      await r.until((f) => composerRow(f).includes("other window"), "the session's draft");
      reply.open();
      await r.until((f) => f.includes("host refused · ↑ recalls it"), "the failure");
      keys.pressTab();
      keys.pressArrow("up");
      await r.until((f) => composerRow(f).includes("[Image #1: shot.png]"), "the image back");
    } finally {
      reply.open();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("orchestrate mode entered with a session marked keeps that session's image", async () => {
    const home = tempHome();
    try {
      const { r, keys, image } = await draftRig(home);
      keys.pressTab();
      await keys.pasteBracketedText(image);
      await r.until((f) => composerRow(f).includes("[Image #1: shot.png]"), "the image");
      await listKeys(r);
      keys.pressKey("j");
      await r.until(emptyComposer, "the other session");
      keys.pressTab();
      await keys.typeText("text two");
      await listKeys(r);
      keys.pressKey("k");
      keys.pressKey(" ");
      keys.pressKey("p", { meta: true });
      await r.until((f) => f.includes("panchestrator"), "orchestrate mode");
      await listKeys(r);
      keys.pressKey("u");
      keys.pressKey("k");
      await r.until((f) => composerRow(f).includes("[Image #1: shot.png]"), "the image back");
      keys.pressKey("j");
      await r.until((f) => composerRow(f).includes("text two"), "the other draft");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("a reply that comes during a recall leaves the unsent draft under it", async () => {
    const home = tempHome();
    const reply = gate();
    try {
      const wrap = (client: PanClient) => heldSends(client, reply.opened);
      const { r, keys } = await draftRig(home, { wrap });
      keys.pressTab();
      await keys.typeText("/filter ");
      keys.pressEnter();
      await r.until((f) => statusRow(f).includes("enter write"), "a line in the history");
      keys.pressTab();
      await keys.typeText("FAST sent");
      keys.pressEnter();
      keys.pressKey("j", { meta: true });
      await r.until(emptyComposer, "the other session");
      await keys.typeText("unsent text");
      keys.pressArrow("up");
      await r.until((f) => composerRow(f).includes("/filter "), "the recalled line");
      reply.open();
      await r.until(() => r.world.sent.length === 1, "sent");
      const during = await r.frame();
      expect(composerRow(during)).toContain("/filter ");
      keys.pressArrow("down");
      keys.pressArrow("down");
      await r.until((f) => composerRow(f).includes("unsent text"), "the unsent text");
    } finally {
      reply.open();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("text added after sending survives the reply that comes in another session", async () => {
    const reply = gate();
    const session = { nativeId: "two", title: "second", updatedAt: 1000 };
    const r = await rig(100, {
      sessions: [{ provider: "claude", session }],
      ready: (f) => f.includes("sessions (2)"),
      wrap: (client) => heldSends(client, reply.opened),
    });
    r.t.mockInput.pressTab();
    await r.t.mockInput.typeText("FAST sent");
    r.t.mockInput.pressEnter();
    await r.t.mockInput.typeText(" and more");
    r.t.mockInput.pressKey("j", { meta: true });
    await r.until(emptyComposer, "the other session");
    reply.open();
    await r.until(() => r.world.sent.length === 1, "sent");
    r.t.mockInput.pressKey("k", { meta: true });
    await r.until((f) => composerRow(f).includes("FAST sent and more"), "the edited text");
  });

  test("a sent broadcast leaves the composer though another window drafts for the selected session", async () => {
    const home = tempHome();
    const reply = gate();
    try {
      const wrap = (client: PanClient) => heldSends(client, reply.opened);
      const a = await rig(100, { ...(await tuiPersistence(home)), nativeId: "one", wrap });
      await a.pan.start({ agents: [{ profile: "claude" }], cwd: "/work", text: "FAST hello" });
      await a.until((f) => f.includes("sessions (2)"), "two sessions");
      a.t.mockInput.pressKey("k");
      a.t.mockInput.pressKey(" ");
      a.t.mockInput.pressKey(" ");
      await a.until((f) => f.includes("2 marked"), "both marked");
      a.t.mockInput.pressTab();
      await a.t.mockInput.typeText("FAST to all");
      a.t.mockInput.pressEnter();
      const b = await tuiPersistence(home);
      const other = { text: "other window", attachments: [] };
      await b.saveStore({ ...b.store, drafts: { "codex:one": other } });
      a.t.mockInput.pressEscape();
      await a.until((f) => statusRow(f).includes("enter write"), "the list focused");
      a.t.mockInput.pressKey("r");
      await a.frame();
      await a.frame();
      reply.open();
      await a.until(
        () => a.world.sent.filter((s) => s.text === "FAST to all").length === 2,
        "sent",
      );
      await a.until((f) => !composerRow(f).includes("FAST to all"), "the composer cleared");
      expect((await tuiPersistence(home)).store.drafts).toEqual({ "codex:one": other });
    } finally {
      reply.open();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("file mentions complete and cycle, and dropped source files send their paths", async () => {
    const r = await rig(115);
    const input = r.t.mockInput;
    Bun.spawnSync(["git", "init", "-q"], { cwd: r.home });
    const file = nodePath.join(r.home, "alpha.ts");
    await Bun.write(file, "");
    await Bun.write(nodePath.join(r.home, "alpine.ts"), "");
    const options = (f: string) =>
      linesOf(f).filter((line) => /@alpha\.ts|@alpine\.ts/u.test(line) && !/│[›◈] /u.test(line));
    input.pressTab();
    await input.typeText("review @alp");
    await r.until((f) => f.includes("@alpha.ts") && f.includes("@alpine.ts"), "mention options");
    input.pressTab();
    const first = await r.until((f) => composerRow(f).includes("review @alpha.ts "), "first path");
    expect(options(first).join("\n")).toMatch(/@alpha\.ts.*@alpine\.ts/su);
    input.pressTab();
    const second = await r.until((f) => composerRow(f).includes("review @alpine.ts "), "second");
    expect(options(second).join("\n")).toMatch(/@alpha\.ts.*@alpine\.ts/su);
    input.pressTab();
    await r.until((f) => composerRow(f).includes("review @alpha.ts "), "back to the first path");
    input.pressTab();
    await r.until((f) => composerRow(f).includes("review @alpine.ts "), "second path again");
    await input.pasteBracketedText(file);
    await r.until((f) => composerRow(f).includes("[File #1: alpha.ts]"), "file token");
    input.pressEnter();
    await r.until((f) => f.includes("codex heard: review @alpine.ts"), "sent");
    expect(r.world.sent.at(-1)?.text).toBe("review @alpine.ts " + file);
  });

  test("pasted text that only looks like a path stays text; existing files attach", async () => {
    const r = await rig(140);
    const input = r.t.mockInput;
    const file = nodePath.join(r.home, "notes.txt");
    await Bun.write(file, "notes");
    input.pressTab();
    await input.pasteBracketedText("/api/v1/users");
    await r.until((f) => composerRow(f).includes("/api/v1/users"), "the route as text");
    await input.pasteBracketedText(" /usr/bin");
    await r.until((f) => composerRow(f).includes("/api/v1/users /usr/bin"), "the folder as text");
    await input.pasteBracketedText(file);
    await r.until((f) => composerRow(f).includes("/usr/bin [File #1: notes.txt]"), "the file");
    input.pressEnter();
    await r.until((f) => f.includes("codex heard: /api/v1/users /usr/bin"), "sent");
    expect(r.world.sent.at(-1)?.text).toBe(`/api/v1/users /usr/bin ${file}`);
  });

  test("backspacing a token mid-draft leaves the caret where the token was", async () => {
    const r = await rig(115);
    const input = r.t.mockInput;
    const file = nodePath.join(r.home, "a.txt");
    await Bun.write(file, "a");
    input.pressTab();
    await input.typeText("hello ");
    await input.pasteBracketedText(file);
    await r.until((f) => composerRow(f).includes("hello [File #1: a.txt]"), "the token");
    await input.typeText(" world");
    for (let i = 0; i < 6; i++) input.pressArrow("left");
    input.pressBackspace();
    await r.until((f) => composerRow(f).includes("hello world"), "the token removed");
    await input.typeText("X");
    await r.until((f) => composerRow(f).includes("hello Xworld"), "typing at the token's place");
  });

  test("!command quotes attached paths; an image-only send leaves no blank history line", async () => {
    const dir = tempHome();
    const notes = nodePath.join(dir, "my notes.txt");
    const shot = nodePath.join(dir, "shot.png");
    await Bun.write(notes, "quoted contents");
    await Bun.write(shot, "png");
    const r = await rig(115, { clipboard: async () => shot });
    const input = r.t.mockInput;
    input.pressTab();
    await input.typeText("!cat ");
    await input.pasteBracketedText(notes.replaceAll(" ", "\\ "));
    await r.until((f) => composerRow(f).includes("[File #1: my notes.txt]"), "the file token");
    input.pressEnter();
    await r.until((f) => f.includes("quoted contents"), "the command's output");
    input.pressEscape();
    await r.until(emptyComposer, "the dismissed output");
    input.pressKey("v", { ctrl: true });
    await r.until((f) => composerRow(f).includes("[Image #1: shot.png]"), "the image");
    input.pressEnter();
    await r.until((f) => f.includes("codex heard") && emptyComposer(f), "the image sent");
    input.pressArrow("up");
    await r.until((f) => composerRow(f).includes("!cat '"), "the quoted command recalled");
  });

  test("only attached prompt tags are colored across lines and edits", async () => {
    const r = await rig(130, { composerStyle: "docked" });
    const input = r.t.mockInput;
    const image = nodePath.join(r.home, "写真.png");
    const file = nodePath.join(r.home, "notes.txt");
    await Bun.write(image, "png");
    await Bun.write(file, "notes");
    input.pressTab();
    await input.pasteBracketedText("plain [Image #1: fake.png]\n日本 ");
    await input.pasteBracketedText(image + " " + file);
    await r.until((f) => f.includes("[File #1: notes.txt]"), "mixed attachments");
    expect(rowSpan(r, "写真.png")).toMatchObject({
      text: "[Image #2: 写真.png]",
      fg: TONE.cyan.color,
    });
    expect(rowSpan(r, "notes.txt")).toMatchObject({
      text: "[File #1: notes.txt]",
      fg: TONE.yellow.color,
    });
    expect(spanColor(r, "plain [Image #1: fake.png]")).toBeDefined();
    input.pressBackspace();
    await input.typeText(" done");
    await r.until((f) => f.includes("done") && !f.includes("notes.txt"), "file replaced");
    expect(spanColor(r, "[Image #2: 写真.png]")).toEqual(TONE.cyan.color);
    expect(spanColor(r, "done")).toEqual(spanColor(r, "plain"));
  });

  test("ctrl+v and pasted images add tokens and backspace removes the last token", async () => {
    const dir = tempHome();
    const shot = nodePath.join(dir, "shot.png");
    const dropped = nodePath.join(dir, "Screen Shot 1.png");
    await Bun.write(shot, "png");
    await Bun.write(dropped, "png");
    let clipboard: string | null = null;
    const r = await rig(100, { clipboard: async () => clipboard });
    r.t.mockInput.pressTab();
    r.t.mockInput.pressKey("v", { ctrl: true });
    await r.until((f) => f.includes("no image in the clipboard"), "the empty clipboard's notice");
    clipboard = shot;
    r.t.mockInput.pressKey("v", { ctrl: true });
    await r.until((f) => f.includes("[Image #1: shot.png]"), "the clipboard's image");
    await r.t.mockInput.pasteBracketedText(dropped.replaceAll(" ", "\\ "));
    await r.until(
      (f) => composerRow(f).includes("[Image #2: Screen Shot 1.png]"),
      "the dropped image, not its path",
    );
    r.t.mockInput.pressBackspace();
    await r.until(
      (f) => !f.includes("Screen Shot 1.png") && f.includes("[Image #1: shot.png]"),
      "the last one dropped",
    );
    await r.t.mockInput.pasteBracketedText("what is this");
    r.t.mockInput.pressEnter();
    await r.until(
      (f) => f.includes("codex heard: what is this") && !f.includes("[Image #"),
      "the message sent",
    );
    expect(r.world.sent.at(-1)).toMatchObject({ text: "what is this", images: [shot] });
  });

  test("a failed /ask keeps its images; an image attached while a send is in flight stays for the next one", async () => {
    const dir = tempHome();
    const [first, second] = [nodePath.join(dir, "first.png"), nodePath.join(dir, "second.png")];
    await Bun.write(first, "png");
    await Bun.write(second, "png");
    const held = { release: () => {} };
    const gate = new Promise<void>((resolve) => {
      held.release = resolve;
    });
    const wrap = (client: PanClient): PanClient =>
      new Proxy(client, {
        get: (target, key, receiver) => {
          if (key === "ask") return async () => Promise.reject(new Error("ask failed"));
          if (key !== "send") return Reflect.get(target, key, receiver);
          return async (req: Parameters<PanClient["send"]>[0]) => {
            await gate;
            return target.send(req);
          };
        },
      });
    const r = await rig(100, { wrap });
    r.t.mockInput.pressTab();
    await r.t.mockInput.typeText("/ask what");
    await r.t.mockInput.pasteBracketedText(first);
    await r.until((f) => f.includes("[Image #1: first.png]"), "the first image");
    r.t.mockInput.pressEnter();
    await r.until(
      (f) => f.includes("ask failed") && f.includes("[Image #1: first.png]"),
      "the kept image",
    );
    r.t.mockInput.pressKey("u", { ctrl: true });
    await r.until(emptyComposer, "the cleared draft");
    await r.t.mockInput.typeText("look");
    await r.t.mockInput.pasteBracketedText(first);
    await r.until((f) => f.includes("[Image #1: first.png]"), "the reattached image");
    r.t.mockInput.pressEnter();
    await r.frame();
    await r.t.mockInput.pasteBracketedText(second);
    await r.until((f) => f.includes("[Image #2: second.png]"), "the second image");
    held.release();
    const sent = await r.until(
      (f) => f.includes("codex heard: look") && !f.includes("first.png"),
      "the sent message",
    );
    expect(sent).toContain("[Image #2: second.png]");
    expect(r.world.sent.at(-1)).toMatchObject({ text: "look", images: [first] });
  });

  test("sessions started outside pan join the list every listRefreshMs", async () => {
    const r = await rig(100, { listRefreshMs: 200 });
    const { session } = [...r.world.saved.values()][0]!;
    const outside = { ...session, nativeId: "outside", title: "started outside" };
    r.world.saved.set("claude:outside", { session: outside, items: [] });
    await r.until(
      (f) => f.includes("sessions (2)") && f.includes("started outside"),
      "the new session",
      // the host lists from a cache for 3s
      6000,
    );
  }, 10_000);

  test("text typed before the session list loads stays in the composer", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const wrap = (client: PanClient) =>
      new Proxy(client, {
        get: (target, key, receiver) =>
          key === "sessions"
            ? async (query?: SessionQuery) => {
                await gate;
                return target.sessions(query);
              }
            : Reflect.get(target, key, receiver),
      });
    const r = await rig(100, { wrap, ready: (f) => f.includes("sessions (0)") });
    r.t.mockInput.pressTab();
    await r.t.mockInput.typeText("early");
    await r.until((f) => composerRow(f).includes("early "), "the early text");
    release();
    await r.until(
      (f) => f.includes("codex ·") && composerRow(f).includes("early "),
      "the list, the text kept",
    );
  });

  test("a list row shows the session's short id, the one `pan` commands take", async () => {
    const r = await rig(100);
    const [session] = await r.pan.sessions();
    const short = session?.nativeId.slice(0, 6) ?? "";
    const frame = await r.until((f) => f.includes(WIDE), "the seeded session");
    expect(frame).toMatch(new RegExp(`codex +${short} +日本語`, "u"));
  });

  test("/rename shows the name in the list instead of the session's text; /rename alone clears it", async () => {
    const r = await rig(100);
    r.t.mockInput.pressTab();
    await r.t.mockInput.typeText("/rename release notes");
    r.t.mockInput.pressEnter();
    const named = await r.until(
      (f) => emptyComposer(f) && f.includes("release notes"),
      "the name in the list",
    );
    expect(named).not.toContain(WIDE);
    expect((await r.pan.sessions())[0]?.name).toBe("release notes");
    await r.t.mockInput.typeText("/rename");
    r.t.mockInput.pressEnter();
    await r.until((f) => !f.includes("release notes") && f.includes(WIDE), "the name cleared");
  });

  test("/ask answers above the composer: ctrl+y dismisses and deletes its session, opt+o lists it, opt+shift+o opens it (Finnish layout: œ Œ)", async () => {
    const r = await rig(100);
    await r.until((f) => f.includes("sessions (1)") && f.includes("codex ·"), "the seeded session");
    r.t.mockInput.pressTab();
    await r.t.mockInput.typeText("/ask what is the capital");
    r.t.mockInput.pressEnter();
    const answered = await r.until(
      (f) => f.includes("codex heard: what is the capital"),
      "the answer",
    );
    expect(answered).toContain(WIDE);
    expect(answered).toContain("⌃y ok");
    expect(r.world.saved.size).toBe(2);
    r.t.mockInput.pressKey("y", { ctrl: true });
    await r.until((f) => !f.includes("heard: what is the capital"), "the answer dismissed");
    await r.until(() => r.world.saved.size === 1, "its session deleted");
    await r.t.mockInput.typeText("/ask claude second");
    r.t.mockInput.pressEnter();
    await r.until((f) => f.includes("claude heard: second"), "claude's answer");
    await r.t.mockInput.typeText("œ");
    await r.until((f) => f.includes("sessions (2)") && !f.includes("⌃y ok"), "kept, listed");
    await r.t.mockInput.typeText("/ask agy third");
    r.t.mockInput.pressEnter();
    await r.until((f) => f.includes("agy heard: third"), "agy's answer");
    await r.t.mockInput.typeText("Œ");
    await r.until((f) => f.includes("sessions (3)") && f.includes("agy ·"), "kept and opened");
  });

  test("an /ask answer wraps to the bar; quick ctrl+y presses dismiss one answer each; opt+shift+o leaves the groups view", async () => {
    const r = await rig(40);
    r.t.mockInput.pressTab();
    await r.t.mockInput.typeText("/ask one two three four five six seven eight nine");
    r.t.mockInput.pressEnter();
    await r.until(
      (f) => linesOf(f).some((l) => l.includes("six seven eight") && !l.includes("heard")),
      "the answer's second row",
    );
    await r.t.mockInput.typeText("/ask again");
    r.t.mockInput.pressEnter();
    await r.until((f) => f.includes("(+1 more)"), "two answers");
    expect(r.world.saved.size).toBe(3);
    r.t.mockInput.pressKey("y", { ctrl: true });
    r.t.mockInput.pressKey("y", { ctrl: true });
    await r.until(
      (f) => !f.includes("heard:") && r.world.saved.size === 1,
      "both dismissed and deleted",
    );
    await r.t.mockInput.typeText("/ask open me");
    r.t.mockInput.pressEnter();
    await r.until((f) => f.includes("heard: open me"), "the third answer");
    r.t.mockInput.pressEscape();
    await r.until((f) => statusRow(f).includes("enter write"), "the list focused");
    r.t.mockInput.pressKey("G");
    await r.until((f) => f.includes("groups ("), "the groups view");
    await r.t.mockInput.typeText("Œ");
    await r.until(
      (f) => f.includes("sessions (2)") && !f.includes("heard: open me ─"),
      "the session list, opened",
    );
  });

  test("an /ask answer renders markdown and leaves room for command hints; /ask without a question is refused; quitting deletes answers still shown", async () => {
    const r = await rig(100, { height: 24 });
    r.t.mockInput.pressTab();
    await r.t.mockInput.typeText("/ask");
    r.t.mockInput.pressEnter();
    await r.until((f) => f.includes("usage: /ask"), "the usage notice");
    await clearComposer(r);
    await r.t.mockInput.typeText("/ask claude,codex");
    r.t.mockInput.pressEnter();
    await r.until(
      (f) => f.includes("usage: /ask") && composerRow(f).includes("/ask claude,codex"),
      "the usage notice again, the draft kept",
    );
    await clearComposer(r);
    expect(r.world.saved.size).toBe(1);
    await r.t.mockInput.typeText("/ask is **this** bold");
    r.t.mockInput.pressEnter();
    const answered = await r.until(
      (f) => f.includes("codex heard: is this bold"),
      "the rendered answer",
    );
    expect(linesOf(answered).find((l) => l.includes("heard:"))).not.toContain("**");
    await r.t.mockInput.typeText("/mo");
    await r.until(
      (f) => f.includes("/model") && f.includes("heard: is this bold"),
      "hints beside the answer",
    );
    expect(r.world.saved.size).toBe(2);
    r.t.mockInput.pressCtrlC();
    await r.done;
    expect(r.world.saved.size).toBe(1);
  });

  test("each session keeps its own draft: switching away and back brings it back, sending elsewhere leaves it", async () => {
    const r = await rig(100);
    await r.pan.start({ agents: [{ profile: "claude" }], cwd: "/work", text: "alpha" });
    await r.until((f) => f.includes("sessions (2)") && f.includes("codex ·"), "two sessions");
    r.t.mockInput.pressTab();
    await r.t.mockInput.typeText("for codex");
    r.t.mockInput.pressKey("k", { meta: true });
    await r.until((f) => f.includes("claude ·") && emptyComposer(f), "claude's empty draft");
    await r.t.mockInput.typeText("for claude");
    r.t.mockInput.pressKey("j", { meta: true });
    await r.until((f) => composerRow(f).includes("for codex "), "codex's draft back");
    r.t.mockInput.pressKey("k", { meta: true });
    await r.until((f) => composerRow(f).includes("for claude "), "claude's draft back");
    r.t.mockInput.pressEnter();
    await r.until(
      (f) => f.includes("claude heard: for claude") && emptyComposer(f),
      "the sent draft",
    );
    r.t.mockInput.pressKey("j", { meta: true });
    await r.until((f) => composerRow(f).includes("for codex "), "codex's draft kept");
  });

  test("shift+tab steps the selected session's permission mode at the start of the status line; / starts a command, ctrl+f the filter", async () => {
    const r = await rig(120);
    const id = (await r.pan.sessions())[0]!.id;
    r.t.mockInput.pressTab({ shift: true });
    await r.until((f) => /^auto /u.test(statusRow(f)), "the next mode");
    expect((await r.pan.detail(id)).session.permissions).toBe("auto");
    r.t.mockInput.pressTab({ shift: true });
    r.t.mockInput.pressTab({ shift: true });
    const asking = await r.until((f) => /^ask /u.test(statusRow(f)), "the first mode again");
    expect(statusRow(asking)).not.toContain("perm");
    r.t.mockInput.pressKey("/");
    await r.t.mockInput.typeText("perm full");
    await r.until((f) => composerRow(f).includes("│› /perm full"), "the command typed after /");
    r.t.mockInput.pressEnter();
    await r.until((f) => /^full +.*enter send/u.test(statusRow(f)), "the command's mode");
    expect((await r.pan.detail(id)).session.permissions).toBe("full");
    r.t.mockInput.pressKey("f", { ctrl: true });
    await r.until((f) => composerRow(f).includes("│› /filter "), "the filter started");
    await r.t.mockInput.typeText("zzz");
    r.t.mockInput.pressEnter();
    await r.until((f) => f.includes('no sessions match "zzz"'), "the filtered list");
  });

  test("the list starts with the default filter; ctrl+f prefills it; /filter --set-default saves a new one and applies it", async () => {
    const r = await rig(120, {
      filter: "agy",
      ready: (f) => f.includes('no sessions match "agy"'),
    });
    const initial = await r.frame();
    expect(initial).toContain('sessions (0/1) · filter "agy"');
    const initialComposerTop = linesOf(initial).findLast((l) => l.includes("╭─ "));
    expect(initialComposerTop).not.toContain('filter "agy"');
    r.t.mockInput.pressKey("f", { ctrl: true });
    await r.until((f) => composerRow(f).includes("│› /filter agy "), "prefilled filter");
    r.t.mockInput.pressKey("a", { meta: true });
    r.t.mockInput.pressBackspace();
    await r.t.mockInput.typeText("/filter --set-default codex 2d");
    r.t.mockInput.pressEnter();
    const updated = await r.until((f) => f.includes("sessions (1/1)"), "the codex session listed");
    expect(updated).toContain('sessions (1/1) · filter "codex 2d"');
    expect(r.saved).toEqual(["codex 2d"]);
  });

  test("when saving the default filter fails, the filter still reselects a visible session and reports the error", async () => {
    const r = await rig(120, {
      filter: "agy",
      ready: (f) => f.includes('no sessions match "agy"'),
      saveConfig: async () => {
        throw new Error("disk full");
      },
    });
    r.t.mockInput.pressKey("/");
    await r.t.mockInput.typeText("filter --set-default codex");
    r.t.mockInput.pressEnter();
    await r.until(
      (f) => f.includes("sessions (1/1)") && f.includes("disk full") && f.includes("╭─ codex · "),
      "visible session selected and save error shown",
    );
  });

  test("shift+G opens the groups view; space marks a group as send targets", async () => {
    const r = await rig(120);
    await r.pan.start({
      agents: [{ profile: "claude" }, { profile: "agy" }],
      cwd: "/work",
      text: "hello both",
    });
    await r.until((f) => f.includes("sessions (3)"), "group sessions");
    r.t.mockInput.pressKey("G");
    const groups = await r.until((f) => f.includes("groups (1)"), "groups view");
    expect(statusRow(groups)).toMatch(/^ask +.*enter write to group/u);
    r.t.mockInput.pressTab();
    const draft = await r.until((f) => statusRow(f).includes("enter send"), "composer focused");
    expect(draft).not.toContain("2 marked");
    r.t.mockInput.pressEscape();
    await r.until((f) => statusRow(f).includes("enter write to group"), "groups focused");
    r.t.mockInput.pressKey("u");
    r.t.mockInput.pressKey(" ");
    const marked = await r.until((f) => f.includes("2 marked"), "marked group");
    expect(marked).toMatch(/2× hello both +(agy,claude|claude,agy)/u);
    r.t.mockInput.pressKey("G");
    await r.until((f) => f.includes("sessions (3)"), "sessions view");
  });

  test("shift+O outside Rex says it needs Rex and leaves the session in pan", async () => {
    const r = await rig(100);
    r.t.mockInput.pressKey("O");
    await r.until((f) => f.includes("O opens a Rex pane; this terminal is not Rex"), "notice");
  });

  test("failing client calls become a notice, not an unhandled rejection", async () => {
    const r = await rig(100, {
      wrap: (client) =>
        new Proxy(client, {
          get: (target, key, receiver) =>
            key === "interrupt"
              ? async () => Promise.reject(new Error("boom interrupt"))
              : Reflect.get(target, key, receiver),
        }),
    });
    r.t.mockInput.pressKey("x");
    await r.until((f) => f.includes("boom interrupt"), "error notice");
  });

  test("queued text survives the agent's crash and coming back to its session", async () => {
    const r = await rig(100);
    const id = await startPermit(r);
    r.t.mockInput.pressKey("k");
    await r.pan.send({ ids: [id], text: "keep this text", delivery: "queue" });
    await r.until((f) => f.includes("1 queued"), "the queue");
    r.world.sinks.get(id)!({ type: "exit", error: "crash" });
    await r.until((f) => f.includes("1. keep this text"), "the notice");
    r.t.mockInput.pressKey("j");
    await r.until((f) => !f.includes("1. keep this text"), "the other session");
    r.t.mockInput.pressKey("k");
    await r.until((f) => f.includes("1. keep this text"), "the notice after a reload");
  });

  test("a refresh asks for everything at once and keeps what arrives before the replies", async () => {
    const reads = new SlowReads();
    const r = await rig(100, { wrap: reads.wrap });
    const release = reads.hold();
    r.t.mockInput.pressKey("r");
    await r.until(() => reads.asked.length === REFRESHED.size, "every read");
    await startPermit(r);
    release();
    await r.frame();
    const after = await r.frame();
    expect(after).toContain("sessions (2)");
    expect(after).toContain("waiting elsewhere");
  });

  test("an older refresh never replaces what a newer one showed", async () => {
    const reads = new SlowReads();
    const r = await rig(100, { wrap: reads.wrap });
    const release = reads.hold("groups");
    r.t.mockInput.pressKey("r");
    await r.frame();
    reads.gate = null;
    const agents = [{ profile: "claude" }, { profile: "agy" }];
    await r.pan.start({ agents, cwd: "/work", text: "FAST both" });
    r.t.mockInput.pressKey("G");
    r.t.mockInput.pressKey("r");
    await r.until((f) => f.includes("groups (1)"), "the group");
    release();
    await r.frame();
    expect(await r.frame()).toContain("groups (1)");
  });

  test("connection events: reconnecting shows a warning, open resyncs", async () => {
    const spy = new Spy();
    const r = await rig(100, { wrap: spy.wrap });
    spy.emit({ type: "connection", state: "reconnecting" });
    await r.until((f) => f.includes("host lost, reconnecting"), "reconnect warning");
    spy.emit({ type: "connection", state: "open", resync: true });
    const after = await r.until((f) => f.includes("reconnected"), "resync notice");
    expect(after).not.toContain("host lost");
    expect(after).toContain("日本語");
    expect(spy.details).toBe(2);
  });

  test("a reconnect whose missed events were replayed fetches nothing again", async () => {
    const spy = new Spy();
    const r = await rig(100, { wrap: spy.wrap });
    spy.emit({ type: "connection", state: "reconnecting" });
    await r.until((f) => f.includes("host lost, reconnecting"), "reconnect warning");
    spy.emit({ type: "connection", state: "open", resync: false });
    await r.until((f) => f.includes("reconnected") && !f.includes("host lost"), "warning cleared");
    expect(spy.details).toBe(1);
  });

  test("a transcript that failed to load while the host was lost loads on reconnect", async () => {
    const spy = new Spy();
    const r = await rig(100, { wrap: spy.wrap });
    await r.pan.start({ agents: [{ profile: "claude" }], cwd: "/work", text: "before the drop" });
    await r.until((f) => f.includes("sessions (2)"), "the attached session");
    spy.down = true;
    spy.emit({ type: "connection", state: "reconnecting" });
    r.t.mockInput.pressKey("k");
    await r.until((f) => f.includes("host lost") && f.includes("claude ·"), "the failed load");
    spy.down = false;
    spy.emit({ type: "connection", state: "open", resync: false });
    await r.until((f) => f.includes("claude heard: before the drop"), "the history");
  });

  test("a session picked while the reconnect fetches another transcript loads when it is done", async () => {
    const listeners: Listener[] = [];
    const held = { on: false, release: () => {} };
    const gate = new Promise<void>((resolve) => {
      held.release = resolve;
    });
    const detail = async (client: PanClient, id: string) => {
      if (held.on) await gate;
      return client.detail(id);
    };
    const wrap = (client: PanClient): PanClient =>
      new Proxy(client, {
        get: (target, key, receiver) => {
          if (key === "subscribe") {
            return (listener: Listener) => {
              listeners.push(listener);
              return target.subscribe(listener);
            };
          }
          return key === "detail"
            ? async (id: string) => detail(target, id)
            : Reflect.get(target, key, receiver);
        },
      });
    const r = await rig(100, {
      wrap,
      items: [assistant("first transcript")],
      sessions: [
        {
          provider: "claude",
          session: { nativeId: WORKER_ID, title: "Worker", updatedAt: 1 },
          items: [assistant("worker transcript")],
        },
      ],
      ready: (f) => f.includes("sessions (2)") && f.includes("first transcript"),
    });
    held.on = true;
    for (const listener of listeners) listener({ type: "connection", state: "open", resync: true });
    await r.until((f) => f.includes("loading…"), "the reload");
    r.t.mockInput.pressKey("j");
    await r.frame();
    held.on = false;
    held.release();
    await r.until((f) => f.includes("worker transcript"), "the picked transcript");
  });

  test("the configured permission mode reaches sessions started from the TUI", async () => {
    const r = await rig(100, { permissions: "full" });
    await r.until((f) => /^full /u.test(statusRow(f)), "the mode in the status line");
    r.t.mockInput.pressTab();
    await r.t.mockInput.typeText("/new claude hello");
    r.t.mockInput.pressEnter();
    await r.until((f) => f.includes("claude heard: hello"), "the reply");
    expect(r.world.opened.at(-1)?.permissions).toBe("full");
  });

  test("work between messages sums up as runs of similar calls under the latest thought; e shows it all", async () => {
    const r = await rig(100, { height: 46, items: WORK });
    const collapsed = await r.until((f) => f.includes("Explored"), "the work");
    const rows = collapsed.split("\n").map((row) => row.trim());
    expect(rows).toContain("thinking · Second idea");
    expect(rows).toContain("✓ Explored 2 files, 1 search  a.ts · b.ts · TODO");
    expect(rows).toContain("✗ Ran 3 commands  make · ls ×2");
    expect(rows).toContain("✓ Edited 2 files  plan.md ×2");
    expect(rows).toContain("cd /work && make");
    expect(collapsed).toContain("err-3");
    expect(collapsed).toContain("… 4 more lines");
    expect(collapsed).not.toMatch(/err-5|file-5|first idea/u);
    r.t.mockInput.pressKey("e");
    const expanded = await r.until((f) => f.includes("file-5"), "every call");
    expect(expanded).toContain("first idea");
    expect(expanded).toContain("✓ Read /src/a.ts");
    r.t.mockInput.pressKey("e");
    await r.until((f) => f.includes("Explored") && !f.includes("file-5"), "collapsed again");
  });
});

/** Rows of the list box, borders included. */
/** The composer row holds the glyph alone: no draft, no placeholder. */
function emptyComposer(frame: string) {
  return /^│› +│/u.test(composerRow(frame));
}

/** A failed command keeps its draft: opt+a and backspace clear it. */
async function clearComposer(r: Rig) {
  r.t.mockInput.pressKey("a", { meta: true });
  r.t.mockInput.pressBackspace();
  await r.until((f) => emptyComposer(f), "the cleared composer");
}

function listBoxWidth(frame: string) {
  const top = frame.split("\n").find((l) => l.includes(" sessions ("))!;
  return Bun.stringWidth(top.slice(0, top.lastIndexOf("╮") + 1));
}

/** The list box's bottom border row. */
function listBoxBottom(frame: string) {
  const lines = frame.split("\n");
  const top = lines.findIndex((l) => l.includes(" sessions ("));
  return lines.slice(top + 1).find((l) => l.startsWith("╰")) ?? "";
}

function listBoxRows(frame: string) {
  const lines = frame.split("\n");
  const top = lines.findIndex((l) => l.includes(" sessions ("));
  return lines.findIndex((l, i) => i > top && l.startsWith("╰")) - top + 1;
}

/** Rows of the transcript: from below the list box down to the line with `below`, the composer's top border if not given. */
function transcriptRows(frame: string, below = "╭─ ") {
  const lines = frame.split("\n");
  const listTop = lines.findIndex((l) => l.includes(" sessions ("));
  const top = listTop + listBoxRows(frame);
  return lines.findIndex((l, i) => i >= top && l.includes(below)) - top;
}

/** The composer's text row: the status line is last, the composer box's bottom border above it. */

describe("composer and list pane", () => {
  test("the list pane follows its row count under the usage rows; the transcript gets the rest", async () => {
    const r = await rig(80, { height: 40 });
    const first = await r.until((f) => f.includes("42%"), "usage");
    expect(listBoxRows(first)).toBe(5);
    // the usage box above: three sources and its borders
    const usage = 5;
    // a 7-row mascot row leaves 5 rows below info (info, padTop, draft, padBottom, border) plus status
    expect(transcriptRows(first)).toBe(40 - usage - 5 - 5 - 1);
    const lines = linesOf(first);
    const border = lines.findLastIndex((l) => l.includes("╭─ "));
    expect(lines[border - 1]?.slice(MASCOT_SLOT).trim()).toBe("");
    expect(lines[border + 1]?.slice(MASCOT_SLOT)).toMatch(/^│ +│/u);
    for (const text of ["one", "two", "three", "four", "five"]) {
      await r.pan.start({ agents: [{ profile: "claude" }], cwd: "/work", text });
    }
    const grown = await r.until((f) => f.includes("sessions (6)"), "six sessions");
    expect(listBoxRows(grown)).toBe(8);
    expect(transcriptRows(grown)).toBe(40 - usage - 8 - 5 - 1);
  });

  test("a small terminal keeps the composer and status line; slash hints give way first", async () => {
    const r = await rig(70, { height: 15 });
    await startPermit(r);
    r.t.mockInput.pressKey("g", { ctrl: true });
    await r.until((f) => f.includes("⚠ run Bash"), "the own prompt");
    r.t.mockInput.pressTab();
    await r.t.mockInput.typeText("/");
    const frame = await r.until((f) => composerRow(f).includes("│› /"), "the slash");
    const lines = linesOf(frame);
    expect(lines).toHaveLength(15);
    expect(lines.at(-1)).toContain("enter send");
    expect(lines.at(-2)).toMatch(/^╰─+╯$/u);
    expect(frame).toContain("rm -rf build");
    expect(frame).toContain("/1  Allow");
    expect(frame).not.toContain("/handoff");
    expect(transcriptRows(frame, "⚠ run Bash")).toBeGreaterThanOrEqual(3);
  });

  test.each([8, 10, 12])(
    "%i rows: the selected prompt keeps its header and options",
    async (height) => {
      const r = await rig(80, { height });
      await r.pan.start({ agents: [{ profile: "claude" }], cwd: "/work", text: "PERMIT rm" });
      await r.until((f) => f.includes("⚑ 1 waiting"), "the prompt");
      r.t.mockInput.pressKey("g", { ctrl: true });
      const frame = await r.until(
        (f) => f.includes("⚠ run Bash") && f.includes("/1  Allow ⌃y   /2  Deny ⌃n"),
        "the own prompt",
      );
      const lines = linesOf(frame);
      expect(lines).toHaveLength(height);
      expect(lines.at(-2)).toMatch(/^╰─+╯$/u);
      expect(frame).not.toContain("no sessions");
      for (const line of lines) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(80);
    },
  );

  test("a pasted text keeps its lines and length; ↑ moves up a line before it recalls", async () => {
    const r = await rig(80);
    r.t.mockInput.pressTab();
    await r.t.mockInput.typeText("earlier");
    r.t.mockInput.pressEnter();
    await r.until((f) => f.includes("codex heard: earlier"), "the first reply");
    await r.t.mockInput.pasteBracketedText("first line\nsecond line");
    const pasted = await r.until((f) => f.includes("│  second line"), "the second line");
    expect(pasted).toContain("│› first line");
    r.t.mockInput.pressArrow("up");
    expect(await r.frame()).toContain("│  second line");
    r.t.mockInput.pressArrow("up");
    await r.until((f) => composerRow(f).includes("│› earlier"), "the recalled line");
    r.t.mockInput.pressArrow("down");
    await r.until((f) => f.includes("│  second line"), "the draft again");
    r.t.mockInput.pressEnter({ meta: true });
    const long = "x".repeat(1500);
    await r.t.mockInput.pasteBracketedText(long);
    r.t.mockInput.pressEnter();
    await r.until(() => r.world.sent.length === 2, "the send");
    expect(r.world.sent[1]?.text).toBe(`first line\nsecond line\n${long}`);
  });

  test("? opens help at its top; ?, esc and sending close it", async () => {
    const r = await rig(100, { height: 24, items: [assistant(numbered("line", 40))] });
    await r.until((f) => f.includes("line-40"), "the transcript");
    const closed = (f: string) => f.includes("line-40") && !f.includes("closes this");
    r.t.mockInput.pressKey("?");
    expect(await r.until((f) => f.includes("esc or ? closes this"), "help")).not.toContain(
      "line-40",
    );
    r.t.mockInput.pressKey("?");
    await r.until(closed, "help closed by ?");
    r.t.mockInput.pressKey("?");
    await r.until((f) => f.includes("closes this"), "help again");
    r.t.mockInput.pressEscape();
    await r.until(closed, "help closed by esc");
    r.t.mockInput.pressKey("?");
    await r.until((f) => f.includes("closes this"), "help again");
    r.t.mockInput.pressTab();
    await r.t.mockInput.typeText("hello");
    r.t.mockInput.pressEnter();
    await r.until(
      (f) => f.includes("codex heard: hello") && !f.includes("closes this"),
      "help closed by sending",
    );
  });

  test("↑ / ↓ recall sent lines; the info line names where enter sends, the composer and notice don't repeat it", async () => {
    const r = await rig(100);
    const first = await r.until((f) => /╭─ codex · (?:.* · )?日本語/u.test(f), "the target");
    expect(emptyComposer(first)).toBe(true);
    r.t.mockInput.pressTab();
    for (const text of ["first note", "second note"]) {
      await r.t.mockInput.typeText(text);
      r.t.mockInput.pressEnter();
      const replied = await r.until((f) => f.includes(`codex heard: ${text}`), "the reply");
      expect(replied).not.toContain("sent to");
    }
    await r.t.mockInput.typeText("draft");
    const recalled = [];
    for (const key of ["up", "up", "up", "down", "down"] as const) {
      r.t.mockInput.pressArrow(key);
      recalled.push(
        composerRow(await r.frame())
          .slice(3)
          .trim()
          .split("  ")[0],
      );
    }
    expect(recalled).toEqual(["second note", "first note", "first note", "second note", "draft"]);
  });

  test("a slash shows matching commands with usage; tab completes a unique one", async () => {
    const r = await rig(100);
    r.t.mockInput.pressTab();
    await r.t.mockInput.typeText("/");
    const all = await r.until(
      (f) => f.includes("/handoff [--workers MODE] PROFILE [TEXT]"),
      "the command list",
    );
    expect(all).toContain("/new [P1,P2/MODEL@EFFORT [TEXT]]");
    await r.t.mockInput.typeText("ha");
    r.t.mockInput.pressTab();
    const done = await r.until((f) => composerRow(f).includes("/handoff "), "the completion");
    expect(done).toContain("continue the selected session's task in another agent");
    expect(done).not.toContain("/new [P1,P2/MODEL@EFFORT [TEXT]]");
    r.t.mockInput.pressEscape();
    await r.until((f) => !f.includes("continue the selected session's task"), "hints gone");
  });

  test("the selected session's own commands follow pan's in the hints; enter runs one, // forces one", async () => {
    const r = await rig(100);
    r.t.mockInput.pressTab();
    await r.t.mockInput.typeText("/new claude hello");
    r.t.mockInput.pressEnter();
    await r.until((f) => f.includes("claude heard: hello"), "the claude session");
    await r.t.mockInput.typeText("/re");
    const both = await r.until((f) => f.includes("/review"), "the session's command");
    expect(both).toMatch(/\/rename \[NAME\] +\/review/u);
    await r.t.mockInput.typeText("v");
    const hints = await r.until((f) => f.includes("/review —"), "only the session's command");
    expect(hints).toContain("/review — review the changes");
    r.t.mockInput.pressTab();
    await r.t.mockInput.typeText("now");
    r.t.mockInput.pressEnter();
    await r.until((f) => f.includes("claude heard: /review now"), "the command's turn");
    await r.t.mockInput.typeText("/nope");
    r.t.mockInput.pressEnter();
    await r.until((f) => f.includes("unknown command /nope"), "the unknown command");
    await clearComposer(r);
    await r.t.mockInput.typeText("//nope x");
    r.t.mockInput.pressEnter();
    await r.until((f) => f.includes("claude heard: /nope x"), "the forced command");
  });

  test("/model and /effort offer the session's models and its model's efforts; tab completes one", async () => {
    const r = await rig(100);
    r.t.mockInput.pressTab();
    await r.t.mockInput.typeText("/new claude hello");
    r.t.mockInput.pressEnter();
    await r.until((f) => f.includes("claude heard: hello"), "the claude session");
    await r.t.mockInput.typeText("/model ");
    const models = await r.until((f) => f.includes("fake-haiku"), "the models");
    expect(models).toContain("fake-opus Fake Opus");
    await r.t.mockInput.typeText("fake-o");
    r.t.mockInput.pressTab();
    await r.until((f) => composerRow(f).includes("/model fake-opus "), "the model completed");
    r.t.mockInput.pressEnter();
    await r.until((f) => linesOf(f).at(-1)!.includes("fake-opus"), "the switch");
    await r.t.mockInput.typeText("/effort ");
    await r.until((f) => /low +high +max/u.test(f), "the model's efforts");
    await r.t.mockInput.typeText("m");
    r.t.mockInput.pressTab();
    await r.until((f) => composerRow(f).includes("/effort max "), "the effort completed");
  });

  test("/model and /effort autocomplete on a detached session from the saved model catalog", async () => {
    const r = await rig(100);
    r.t.mockInput.pressTab();
    await r.t.mockInput.typeText("/new codex hello");
    r.t.mockInput.pressEnter();
    await r.until((f) => f.includes("codex heard: hello"), "the new codex session");
    // move back to the seeded detached codex session (not attached)
    r.t.mockInput.pressTab();
    r.t.mockInput.pressArrow("down");
    await r.until((f) => f.includes("saved ─╮"), "detached session selected");
    r.t.mockInput.pressTab();
    await r.t.mockInput.typeText("/model ");
    const models = await r.until((f) => f.includes("fake-haiku"), "detached models from catalog");
    expect(models).toContain("fake-opus Fake Opus");
    await r.t.mockInput.typeText("fake-o");
    r.t.mockInput.pressTab();
    await r.until(
      (f) => composerRow(f).includes("/model fake-opus "),
      "detached model tab completion",
    );
  });

  test("tab with a message typed keeps the composer focused", async () => {
    const r = await rig(100);
    r.t.mockInput.pressTab();
    await r.t.mockInput.typeText("hello");
    r.t.mockInput.pressTab();
    await r.t.mockInput.typeText("q");
    await r.until((f) => composerRow(f).includes("helloq"), "the typed text");
    expect(r.t.renderer.isDestroyed).toBe(false);
  });
});

async function editorRig(options: RigOptions = {}) {
  const r = await rig(120, options);
  spyOn(r.t.renderer, "suspend").mockResolvedValue(undefined);
  spyOn(r.t.renderer, "resume").mockResolvedValue(undefined);
  r.t.mockInput.pressTab();
  return r;
}

async function submitEditor(r: Rig, visual: string) {
  process.env["VISUAL"] = visual;
  await r.t.mockInput.typeText("/editor");
  r.t.mockInput.pressEnter();
}

async function expectEditorTarget(kind: string) {
  const spy = new Spy();
  const r = await editorRig({ wrap: spy.wrap });
  const cwd = nodePath.join(r.home, "work tree $HOME");
  if (kind === "present") {
    mkdirSync(cwd);
  }
  if (kind === "a file") {
    await Bun.write(cwd, "");
  }
  spy.emit({ type: "session", session: { ...(await seededSession(r)), cwd } });
  const args = Bun.file(nodePath.join(r.home, "args"));
  await submitEditor(r, `printf '%s\\n' flag > "${args.name}"`);
  await r.until(() => args.size > 0, "editor arguments");
  expect(await args.text()).toBe(`flag\n${kind === "present" ? cwd : r.home}\n`);
}

describe("/editor", () => {
  const visual = process.env["VISUAL"];

  afterEach(() => {
    if (visual === undefined) {
      delete process.env["VISUAL"];
    } else {
      process.env["VISUAL"] = visual;
    }
  });

  test.each(["present", "missing", "a file"])(
    "opens the right folder when the worktree path is %s",
    expectEditorTarget,
  );

  test("shows the exit code and accepts input again after an editor failure", async () => {
    const r = await editorRig();
    await submitEditor(r, "/bin/sh -c 'exit 7'");
    await r.until((f) => f.includes("editor exited with code 7"), "editor failure");
    await r.t.mockInput.typeText("/ver");
    r.t.mockInput.pressTab();
    expect(composerRow(await r.frame())).toContain("/version");
  });

  test("without a selection, reports a launch failure if the /cd folder is missing", async () => {
    const r = await editorRig({ filter: "agy", ready: (f) => f.includes("no sessions match") });
    const gone = nodePath.join(r.home, "gone");
    mkdirSync(gone);
    await r.t.mockInput.typeText(`/cd ${gone}`);
    r.t.mockInput.pressEnter();
    await r.until((f) => f.includes("cwd ") && f.includes("/gone ─"), "the /cd folder");
    rmSync(gone, { recursive: true });
    await submitEditor(r, "true");
    await r.until(
      (f) => f.includes("could not start editor") && f.includes("ENOENT"),
      "editor launch failure",
    );
  });

  test("suspending pauses polls, ticks, and redraws while applying events, then refreshes on resume", async () => {
    const spy = new Spy();
    let sessionsCalls = 0;
    let renameOnRefresh = false;
    const wrap = (client: PanClient): PanClient => {
      const spied = spy.wrap(client);
      return new Proxy(spied, {
        get: (target, key, receiver) => {
          if (key === "sessions") {
            return async (query?: SessionQuery) => {
              sessionsCalls += 1;
              const list = await target.sessions(query);
              return list.map((s) => ({
                ...s,
                attached: true,
                state: "running" as const,
                ...(renameOnRefresh ? { name: "refreshed-after-editor" } : {}),
              }));
            };
          }
          return Reflect.get(target, key, receiver);
        },
      });
    };
    const r = await editorRig({ wrap, listRefreshMs: 60 });
    const session = await seededSession(r);
    await r.until((f) => /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/u.test(f), "spinner running");

    const started = nodePath.join(r.home, "started");
    const release = nodePath.join(r.home, "release");
    await submitEditor(
      r,
      `/bin/sh -c 'touch "${started}"; while [ ! -f "${release}" ]; do sleep 0.02; done'`,
    );
    await r.until(() => existsSync(started), "editor started");

    const callsAtSuspend = sessionsCalls;
    renameOnRefresh = true;
    spy.emit({
      type: "item",
      sessionId: session.id,
      item: { id: "bg-1", kind: "assistant", text: "arrived while suspended", at: Date.now() },
    });
    await Bun.sleep(220);
    await r.t.renderOnce();
    const whileSuspended = r.t.captureCharFrame();
    expect(sessionsCalls).toBe(callsAtSuspend);
    expect(whileSuspended).not.toContain("arrived while suspended");

    await Bun.write(release, "go");
    const resumed = await r.until(
      (f) => f.includes("arrived while suspended") && f.includes("refreshed-after-editor"),
      "resumed with buffered event and refreshed session",
    );
    expect(resumed).toContain("arrived while suspended");
    expect(sessionsCalls).toBeGreaterThan(callsAtSuspend);
  });

  test("returning from /editor refreshes sessions even when list polling is disabled", async () => {
    let rename = false;
    const wrap = (client: PanClient): PanClient =>
      new Proxy(client, {
        get: (target, key, receiver) => {
          if (key !== "sessions") {
            return Reflect.get(target, key, receiver);
          }
          return async (query?: SessionQuery) => {
            const list = await target.sessions(query);
            return rename ? list.map((s) => ({ ...s, name: "updated-in-editor" })) : list;
          };
        },
      });
    const r = await editorRig({ wrap, listRefreshMs: 0 });
    rename = true;
    await submitEditor(r, "true");
    await r.until((f) => f.includes("updated-in-editor"), "refreshed after editor");
  });
});

describe("rapid move coalescing", () => {
  test("single move loads immediately; rapid moves coalesce uncached fetches without flashing empty hint and cancel on click", async () => {
    const detailCalls: string[] = [];
    const gitCalls: string[] = [];
    let holdId: string | null = null;
    let releaseHold = () => {};
    const wrap = (client: PanClient): PanClient =>
      new Proxy(client, {
        get: (target, key, receiver) => {
          if (key === "detail") {
            return async (id: string) => {
              detailCalls.push(id);
              if (id === holdId) {
                await new Promise<void>((resolve) => {
                  releaseHold = resolve;
                });
              }
              return target.detail(id);
            };
          }
          if (key === "gitStatus") {
            return async (cwd: string) => {
              gitCalls.push(cwd);
              return MAIN;
            };
          }
          return Reflect.get(target, key, receiver);
        },
      });
    const r = await rig(120, { height: 34, wrap });
    const ids: string[] = [];
    const dirs: string[] = [];
    for (const label of ["s1", "s2", "s3", "s4"]) {
      const dir = nodePath.join(r.home, label);
      mkdirSync(dir);
      dirs.push(dir);
      const started = await r.pan.start({
        agents: [{ profile: "claude" }],
        cwd: dir,
        text: `FAST ${label}`,
      });
      ids.push(started.sessions[0]!.id);
      await Bun.sleep(5);
    }
    const [s1, s2, s3, s4] = ids as [string, string, string, string];
    const [d1, d2, d3, d4] = dirs as [string, string, string, string];
    await r.until(
      (f) => f.includes("sessions (5)") && f.includes("claude heard: FAST s4"),
      "five sessions",
    );
    detailCalls.length = 0;
    gitCalls.length = 0;

    // Rapid upward burst from seeded bottom row: s1 (immediate tap) -> s2, s3 (skipped) -> s4 (settled).
    holdId = s4;
    r.t.mockInput.pressKey("k");
    r.t.mockInput.pressKey("k");
    r.t.mockInput.pressKey("k");
    r.t.mockInput.pressKey("k");
    const mid = await r.until(
      (f) => f.includes("loading…") && !f.includes("↑ ↓ pick a session"),
      "loading placeholder while coalescing",
    );
    expect(mid).toContain("loading…");
    expect(mid).not.toContain("↑ ↓ pick a session");
    await r.until(() => detailCalls.includes(s4), "s4 detail requested");
    holdId = null;
    releaseHold();

    await r.until(
      (f) => /▎ claude ─+.*\n *▎ claude heard: FAST s4/u.test(f),
      "settled on s4 transcript",
    );
    expect(detailCalls).toEqual([s1, s4]);
    expect(gitCalls).toContain(d1);
    expect(gitCalls).toContain(d4);
    expect(gitCalls).not.toContain(d2);
    expect(gitCalls).not.toContain(d3);

    // Rapid downward move followed immediately by a click cancels the deferred fetch for s2.
    detailCalls.length = 0;
    await Bun.sleep(80);
    r.t.mockInput.pressKey("j");
    r.t.mockInput.pressKey("j");
    await r.t.renderOnce();
    const frameNow = r.t.captureCharFrame();
    await r.t.mockMouse.click(10, rowOf(frameNow, "日本"));
    await Bun.sleep(100);
    expect(detailCalls).toContain(s3);
    expect(detailCalls).not.toContain(s2);
  });
});

describe("transcript loading", () => {
  test("text streamed while the transcript loads shows once", async () => {
    const spy = new Spy("events-first");
    const items = [assistant("hello")];
    const r = await rig(100, { wrap: spy.wrap, items });
    await r.until((f) => f.includes("loading…"), "the pending load");
    const [codex] = await r.pan.sessions();
    spy.emit({ type: "delta", sessionId: codex!.id, itemId: "a1", text: " world" });
    // the core's transcript has the streamed text too
    items[0] = assistant("hello world");
    spy.release();
    const shown = await r.until((f) => f.includes("hello world"), "the streamed text");
    expect(shown).not.toContain("world world");
  });

  test("a slow older transcript response doesn't replace a newer one", async () => {
    const spy = new Spy("snapshot-first");
    const items = [assistant("first snapshot")];
    const r = await rig(100, { wrap: spy.wrap, items });
    await r.until((f) => f.includes("loading…"), "the held first load");
    items[0] = assistant("second snapshot");
    spy.emit({ type: "connection", state: "open", resync: true });
    await r.until((f) => f.includes("second snapshot"), "the newer transcript");
    spy.release();
    await r.frame();
    expect(await r.frame()).toContain("second snapshot");
    expect(spy.details).toBe(2);
  });
});

describe("transcript", () => {
  test("narrow transcripts drop the date and keep both times at the right", async () => {
    const at = new Date(2020, 0, 1, 8, 3, 5).getTime();
    const r = await rig(30, {
      height: 40,
      items: [
        { id: "u", kind: "user", text: "hello", at },
        { id: "a", kind: "assistant", text: "hi there", at: at + 1000 },
      ],
    });
    const frame = await r.until((f) => f.includes("hi there"), "the reply");
    expect(frame).toMatch(/▌ hello +08:03:05 {2}\n/u);
    expect(frame).toMatch(/▎ \w+ ─+ 08:03:06 {2}\n +▎ hi there/u);
  });

  test("markdown without fences, a timed block per turn, thinking collapsed until e", async () => {
    const at = new Date().setHours(14, 5, 7, 0);
    const thinking = `${"step ".repeat(30)}TAIL`;
    const r = await rig(100, {
      height: 40,
      items: [
        { id: "u1", kind: "user", text: "stream the parser", at },
        { id: "r1", kind: "reasoning", text: `**Planning** ${thinking}`, at },
        {
          id: "a1",
          kind: "assistant",
          text: "## Plan\n```ts\nconst x = 1;\n```\n- **lex** chunks [spec](vscode://file/a/spec.md)",
          at: at + 12_000,
        },
      ],
    });
    const collapsed = await r.until((f) => f.includes("• lex chunks spec"), "the reply");
    expect(collapsed).toMatch(/▌ stream the parser +14:05:07 /u);
    expect(collapsed).toMatch(/▎ \w+ ─+ 14:05:19 *\n *▎ Plan/u);
    expect(collapsed).toContain("thinking · Planning step step");
    expect(collapsed).not.toContain("TAIL");
    expect(collapsed).toContain("╭ ts");
    expect(collapsed).toContain("▎ │ const x = 1;");
    expect(collapsed).toContain("• lex chunks spec");
    expect(collapsed).not.toContain("vscode://file/a/spec.md");
    expect(collapsed).not.toMatch(/```|##|\*\*/u);
    const lines = collapsed.split("\n");
    const row = lines.findIndex((line) => line.includes("• lex chunks spec"));
    const col = lines[row]!.indexOf("spec");
    const linkId = r.t.renderer.currentRenderBuffer.withBuffers((buf) =>
      getLinkId(buf.attributes[row * 100 + col] ?? 0),
    );
    expect(linkId).toBeGreaterThan(0);
    r.t.mockInput.pressKey("e");
    await r.until((f) => f.includes("TAIL"), "the whole thinking");
    r.t.mockInput.pressKey("t");
    expect(await r.frame()).toMatch(/14:05:19 +assistant +Plan/u);
  });

  test("the info line shows the selection's state; a running turn's elapsed time ticks", async () => {
    const spy = new Spy();
    const r = await rig(100, { wrap: spy.wrap });
    const [codex] = await r.pan.sessions();
    const id = codex!.id;
    await r.until((f) => / saved ─╮/u.test(f), "a saved session's state at the border's end");
    spy.emit({ type: "session", session: { ...codex!, attached: true, state: "running" } });
    spy.emit({ type: "turn", sessionId: id, phase: "started", error: null });
    await r.until((f) => /[⠋-⠿] running 0s/u.test(f), "the running indicator");
    await r.until((f) => /[⠋-⠿] running 1s/u.test(f), "a tick");
    spy.emit({ type: "turn", sessionId: id, phase: "ended", error: null });
    spy.emit({ type: "session", session: { ...codex!, attached: true, state: "idle" } });
    const idle = await r.until((f) => f.includes("● idle"), "the idle state");
    expect(idle).not.toContain("running");
  });

  test("output arriving while scrolled up shows a hint until end", async () => {
    const spy = new Spy();
    const r = await rig(100, { wrap: spy.wrap, items: [assistant(numbered("line", 60))] });
    await r.until((f) => f.includes("line-60"), "the bottom of the transcript");
    r.t.mockInput.pressKey("\u001B[5~");
    await r.until((f) => !f.includes("line-60"), "scrolled up");
    const [codex] = await r.pan.sessions();
    spy.emit({ type: "delta", sessionId: codex!.id, itemId: "a1", text: "\nNEWEST" });
    const hinted = await r.until((f) => f.includes("↓ new output"), "the hint");
    expect(hinted).not.toContain("NEWEST");
    r.t.mockInput.pressTab();
    const latest = process.platform === "darwin" ? "fn+→" : "end";
    expect(await r.frame()).toContain(`↓ new output · esc ${latest}`);
    r.t.mockInput.pressEscape();
    await r.until((f) => f.includes(`↓ new output · ${latest}`), "back to the list");
    r.t.mockInput.pressKey("END");
    const bottom = await r.until((f) => f.includes("NEWEST"), "the new output");
    expect(bottom).not.toContain("new output");
  });

  test("an older host rejecting amphetamine() still loads the session list", async () => {
    const wrap = (client: PanClient) =>
      new Proxy(client, {
        get: (target, key, receiver) =>
          key === "amphetamine"
            ? async () => Promise.reject(new Error("unknown method amphetamine"))
            : Reflect.get(target, key, receiver),
      });
    const r = await rig(100, { wrap });
    const frame = await r.frame();
    expect(frame).toContain("sessions (1)");
  });

  test("links whose URL exceeds 512 bytes keep the URL visible instead of hiding it", async () => {
    const longUrl = `https://example.com/${"a".repeat(520)}`;
    const r = await rig(100, { items: [assistant(`See [big](${longUrl}) now`)] });
    const frame = await r.until((f) => f.includes("See big"), "the long link");
    expect(frame).toContain("https://example.com/");
  });

  test("sub-agents start collapsed with a count badge on their root and toggle with `-` (opt+- from the composer)", async () => {
    const spy = new Spy();
    const r = await rig(100, { wrap: spy.wrap });
    const [root] = await r.pan.sessions();
    const now = Date.now();
    spy.emit({
      type: "session",
      session: {
        ...root!,
        id: "codex:sub-1",
        nativeId: "sub-1",
        title: "Subagent Alpha",
        parentId: root!.id,
        transcriptOnly: true,
        updatedAt: now,
      },
    });
    spy.emit({
      type: "session",
      session: {
        ...root!,
        id: "codex:sub-2",
        nativeId: "sub-2",
        title: "Subagent Beta",
        parentId: root!.id,
        transcriptOnly: true,
        updatedAt: now - 1000,
      },
    });
    const collapsed = await r.until((f) => f.includes("▸2 "), "the collapsed sub-agent count");
    expect(collapsed).toContain("sessions (1)");
    expect(collapsed).not.toContain("Subagent Alpha");

    r.t.mockInput.pressKey("-");
    const expanded = await r.until((f) => f.includes("Subagent Alpha"), "expanded sub-agents");
    expect(expanded).toContain("sessions (3)");
    expect(expanded).toContain("▾2 ");
    expect(expanded).toContain("├─ Subagent Alpha");
    expect(expanded).toContain("└─ Subagent Beta");

    // Pressing `-` while on a sub-agent collapses back onto its parent.
    r.t.mockInput.pressKey("j");
    await r.until((f) => /▌.*├─ Subagent Alpha/u.test(f), "sub-agent selected");
    r.t.mockInput.pressKey("-");
    const refolded = await r.until(
      (f) => f.includes("▸2 ") && !f.includes("Subagent Alpha"),
      "refolded onto root",
    );
    expect(refolded).toContain("sessions (1)");

    // From the composer opt+- toggles too, as meta or as the Finnish layout's `–`, typing nothing.
    r.t.mockInput.pressEnter();
    await r.until((f) => statusRow(f).includes("enter send"), "composer focused");
    r.t.mockInput.pressKey("-", { meta: true });
    await r.until((f) => f.includes("Subagent Alpha"), "opt+- expands");
    r.t.mockInput.pressKey("–");
    const typed = await r.until((f) => !f.includes("Subagent Alpha"), "opt+- (–) collapses");
    expect(typed).not.toContain("› –");
    expect(typed).toContain("enter send");
  });

  test("a list refresh shows a category changed by another client and keeps the selected session visible", async () => {
    const home = tempHome();
    try {
      await Bun.write(
        nodePath.join(home, "tui.json"),
        JSON.stringify({
          categorized: true,
          categories: { "codex:one": "original" },
          categoryColors: { original: "red" },
        }),
      );
      const tui = await tuiPersistence(home);
      const r = await rig(100, { ...tui, nativeId: "one", ready: (f) => f.includes("1 original") });
      r.t.mockInput.pressKey("-");
      await r.until((f) => f.includes("▾1 original"), "original assignment");
      r.t.mockInput.pressKey("j");
      await r.until((f) => /▌.*└─/u.test(f), "session selected");
      const other = await tuiPersistence(home);
      await other.saveStore({
        ...other.store,
        categories: { "codex:one": "new" },
        categoryColors: {},
      });
      r.t.mockInput.pressKey("r");
      const refreshed = await r.until((f) => f.includes("▾1 new"), "new category expanded");
      expect(refreshed).toMatch(/▌.*└─/u);
      expect(refreshed).not.toContain("1 original");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("c lists categories: /category files the selection, `-` opens it, /rename renames it, all kept for the next run", async () => {
    const stores: TuiStore[] = [];
    const r = await rig(100, {
      saveStore: async (store) => {
        stores.push(store);
      },
    });
    const [only] = await r.pan.sessions();
    r.t.mockInput.pressTab();
    await r.t.mockInput.typeText("/category release");
    r.t.mockInput.pressEnter();
    await r.until((f) => f.includes('1 in category "release"'), "filed in the category");
    r.t.mockInput.pressEscape();
    await r.until((f) => !statusRow(f).includes("enter send"), "the list focused");
    r.t.mockInput.pressKey("c");
    const filed = await r.until(
      (f) => f.includes("sessions (2) · categorized"),
      "the category opened onto the selected session",
    );
    expect(filed).toMatch(/≡ .*▾1 release/u);
    expect(filed).toContain("└─ ");
    const accent = rowSpan(r, "release")!.fg;

    r.t.mockInput.pressKey("-");
    const closed = await r.until((f) => f.includes("sessions (1) · categorized"), "closed");
    expect(closed).toMatch(/▌≡ .*▸1 release/u);
    expect(closed).toContain("release · 1 sessions");
    expect(rowSpan(r, "release")!.fg.equals(accent)).toBe(true);

    r.t.mockInput.pressKey("-");
    await r.until((f) => f.includes("sessions (2) · categorized"), "opened again");

    r.t.mockInput.pressTab();
    await r.t.mockInput.typeText("/rename shipping");
    r.t.mockInput.pressEnter();
    await r.until((f) => f.includes("▾1 shipping"), "the category renamed");
    expect(rowSpan(r, "shipping")!.fg.equals(accent)).toBe(false);
    expect(stores.at(-1)).toEqual({
      categorized: true,
      categories: { [only!.id]: "shipping" },
      categoryColors: {},
    });
  });

  test("/color tints the selected category's row at once and steps without an argument, kept for the next run", async () => {
    const stores: TuiStore[] = [];
    const r = await rig(100, {
      sessionBackgrounds: { category: "#403120", inactive: "#151515", selected: "#554466" },
      saveStore: async (store) => {
        stores.push(store);
      },
    });
    r.t.mockInput.pressTab();
    await r.t.mockInput.typeText("/color blue");
    r.t.mockInput.pressEnter();
    await r.until((f) => f.includes("select a category first"), "a session selected");
    for (const _ of "/color blue") r.t.mockInput.pressBackspace();
    await r.t.mockInput.typeText("/category release");
    r.t.mockInput.pressEnter();
    await r.until((f) => f.includes('1 in category "release"'), "filed");
    r.t.mockInput.pressEscape();
    await r.until((f) => !statusRow(f).includes("enter send"), "the list focused");
    r.t.mockInput.pressKey("c");
    await r.until((f) => f.includes("sessions (2) · categorized"), "categorized");
    const header = rowSpan(r, "release")!;
    expect(header.attributes & TextAttributes.BOLD).toBe(0);
    expect(header.bg.equals(RGBA.fromHex("#403120"))).toBe(true);

    r.t.mockInput.pressArrow("up");
    await r.until((f) => /▌≡ .*release/u.test(f), "the category selected");
    expect(rowSpan(r, "release")?.bg.equals(RGBA.fromHex("#554466"))).toBe(true);
    expect(rowSpan(r, "日本語")?.bg.equals(RGBA.fromHex("#151515"))).toBe(true);
    r.t.mockInput.pressTab();
    await r.t.mockInput.typeText("/color blue");
    r.t.mockInput.pressEnter();
    await r.until((f) => f.includes('category "release" · blue'), "tinted");
    const blue = rowSpan(r, "release")!;
    expect(blue.bg.equals(RGBA.fromHex("#132f59"))).toBe(true);
    expect(blue.fg.equals(RGBA.fromHex("#80bcff"))).toBe(true);
    await r.t.mockInput.typeText("/color");
    r.t.mockInput.pressEnter();
    await r.until((f) => f.includes('category "release" · cyan'), "stepped");
    const cyan = rowSpan(r, "release")!;
    expect(cyan.bg.equals(RGBA.fromHex("#063c46"))).toBe(true);
    expect(cyan.fg.equals(RGBA.fromHex("#4dedee"))).toBe(true);
    expect(stores.at(-1)?.categoryColors).toEqual({ release: "cyan" });
    await r.t.mockInput.typeText("/color default");
    r.t.mockInput.pressEnter();
    await r.until((f) => f.includes('category "release" · default'), "reset");
    expect(rowSpan(r, "release")?.bg.equals(RGBA.fromHex("#403120"))).toBe(true);
    expect(rowSpan(r, "release")?.fg.equals(header.fg)).toBe(true);
    expect(stores.at(-1)?.categoryColors).toEqual({});
  });

  test("a different host version is available on request", async () => {
    const wrap = (client: PanClient): PanClient =>
      new Proxy(client, {
        get: (target, key, receiver) =>
          key === "version"
            ? async () => Promise.resolve("0.5.0")
            : Reflect.get(target, key, receiver),
      });
    const r = await rig(120, { wrap });
    r.t.mockInput.pressEnter();
    await r.t.mockInput.typeText("/version");
    r.t.mockInput.pressEnter();
    await r.until((f) => f.includes("host 0.5.0"), "host version");
  });

  test("opt+p toggles panchestrator mode, isolates drafts and shift+tab permissions, and launches on enter", async () => {
    const calls: unknown[] = [];
    const r = await rig(120, { wrap: recordingOrchestrate(calls) });
    // Draft something in normal composer first
    r.t.mockInput.pressEnter();
    await r.until((f) => statusRow(f).includes("enter send"), "composer focused");
    await r.t.mockInput.typeText("session draft");
    await r.until((f) => f.includes("session draft"), "session draft typed");

    r.t.mockInput.pressKey("π");
    const orchFrame = await r.until((f) => f.includes(" panchestrator "), "panchestrator mode");
    expect(orchFrame).toContain("◈ panchestrator");
    expect(statusRow(orchFrame)).toMatch(/^ask +enter launch/u);
    expect(orchFrame).not.toContain("session draft");

    // shift+tab in orchestrate mode steps launch permissions without touching selected session
    r.t.mockInput.pressTab({ shift: true });
    await r.until((f) => f.includes(" panchestrator ") && f.includes("auto"), "launch perm auto");
    await r.t.mockInput.typeText("orchestrate task");
    await r.until((f) => f.includes("orchestrate task"), "orchestrate draft typed");

    // esc cancels back to list, restoring session draft and original ask perm
    r.t.mockInput.pressEscape();
    const back = await r.until(
      (f) => statusRow(f).includes("enter write") && f.includes("session draft"),
      "back",
    );
    expect(back).toContain("ask");

    // Re-enter via opt+p: orchestrateDraft and launch perm preserved, enter launches
    r.t.mockInput.pressKey("π");
    await r.until((f) => f.includes("orchestrate task"), "orchestrate draft restored");
    r.t.mockInput.pressEnter();
    await r.until((f) => f.includes("panchestrator started"), "orchestrator launched");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ text: "orchestrate task", permissions: "auto" });

    // Stashed draft on the original session survives launching an orchestrator
    r.t.mockInput.pressEscape();
    await r.until((f) => statusRow(f).includes("enter write"), "back to list");
    r.t.mockInput.pressKey("j");
    await r.until((f) => f.includes("session draft"), "original session draft preserved");
  });

  test("launching from opt+p returns the draft written to the marked sessions", async () => {
    const r = await rig(120, { wrap: recordingOrchestrate([]) });
    const input = r.t.mockInput;
    input.pressKey(" ");
    input.pressEnter();
    await r.until((f) => statusRow(f).includes("enter send"), "composer focused");
    await input.typeText("marked draft");
    await r.until((f) => f.includes("marked draft"), "marked draft typed");
    input.pressKey("π");
    await r.until((f) => f.includes(" panchestrator ") && !f.includes("marked draft"), "stashed");
    await input.typeText("orchestrate task");
    input.pressEnter();
    const launched = await r.until((f) => f.includes("panchestrator started"), "launched");
    expect(composerRow(launched)).toContain("marked draft");
  });

  test("opt+p changes coordinator and workers independently and sends the displayed launch options", async () => {
    const calls: unknown[] = [];
    const r = await rig(150, { wrap: recordingOrchestrate(calls) });
    const input = r.t.mockInput;
    input.pressKey("p", { meta: true });
    const first = await r.until((f) => f.includes("◈ panchestrator"), "launch mode");
    expect(first).toMatch(/panchestrator .*claude.*⌥←→.*max 4.*⌥↑↓.*perm ask.*⇧tab/u);
    expect(first).toMatch(/allow .*\[✓\] claude +\[✓\] codex +\[✓\] agy.*tab allow/u);
    input.pressArrow("left", { meta: true });
    await r.until((f) => infoRow(f).includes("· agy ·"), "previous coordinator");
    input.pressArrow("right", { hyper: true });
    await r.until((f) => infoRow(f).includes("· claude ·"), "hyper next");
    input.pressArrow("right", { meta: true });
    input.pressArrow("up", { meta: true });
    input.pressTab({ shift: true });
    input.pressKey("1", { meta: true });
    const changed = await r.until((f) => f.includes("[ ] claude"), "direct toggle");
    expect(infoRow(changed)).toContain("codex · max 5 · allow codex, agy");
    expect(changed).toContain("perm auto");
    await input.typeText("review @${[]");
    input.pressTab();
    input.pressArrow("right");
    input.pressKey(" ");
    const picked = await r.until((f) => f.includes("[ ] codex"), "worker deselected");
    expect(picked).toContain("←→ move · space toggle · a all · tab done");
    expect(statusRow(picked)).not.toContain("enter launch");
    input.pressEnter();
    await r.until((f) => statusRow(f).includes("enter launch"), "back to draft");
    expect(calls).toHaveLength(0);
    input.pressEnter();
    await r.until((f) => f.includes("panchestrator started"), "launch");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      text: "review @${[]",
      profile: "codex",
      allowedProfiles: ["agy"],
      maxAgents: 5,
      permissions: "auto",
    });
    input.pressKey("π");
    const next = await r.until((f) => f.includes("tab allow"), "next launch");
    expect(next).toMatch(/panchestrator claude .*max 4 .*perm ask/u);
    expect(next).toMatch(/\[✓\] claude +\[✓\] codex +\[✓\] agy/u);
  });

  test("the allow strip protects the last worker, restores all and returns to the composer", async () => {
    const r = await rig(120);
    const input = r.t.mockInput;
    input.pressKey("π");
    input.pressTab();
    await r.until((f) => f.includes("space toggle"), "worker picker on an empty draft");
    input.pressArrow("left");
    input.pressKey(" ");
    await r.until((f) => f.includes("[ ] agy"), "wrapped left");
    input.pressKey("h");
    input.pressKey(" ");
    input.pressKey("l");
    input.pressArrow("right");
    input.pressKey(" ");
    const guarded = await r.until(
      (f) => f.includes("at least one profile must stay allowed"),
      "last worker",
    );
    expect(guarded).toMatch(/\[✓\] claude +\[ \] codex +\[ \] agy/u);
    input.pressKey("a");
    const restored = await r.until((f) => f.includes("[✓] codex"), "all workers");
    expect(restored).toContain("[✓] agy");
    expect(restored).not.toContain("must stay allowed");
    expect(infoRow(restored)).not.toContain("· allow");
    input.pressTab();
    await r.until((f) => statusRow(f).includes("enter launch"), "tab returns");
    input.pressTab();
    input.pressEscape();
    await r.until((f) => statusRow(f).includes("enter launch"), "esc returns");
    await input.typeText("draft");
    await r.until((f) => f.includes("◈ draft"), "typing after esc");
    input.pressEscape();
    await r.until((f) => statusRow(f).includes("enter write"), "esc leaves");
  });

  test("global chords leave the worker picker and panchestrator mode in place; F2 renames nothing there", async () => {
    const r = await rig(120);
    const input = r.t.mockInput;
    input.pressKey("p", { meta: true });
    await r.until((f) => statusRow(f).includes("enter launch"), "panchestrator mode");
    input.pressKey("F2");
    await r.frame();
    await input.typeText("task");
    await r.until((f) => f.includes("◈ task"), "typing stays in the launch draft");
    input.pressTab();
    await r.until((f) => f.includes("space toggle"), "the worker picker");
    input.pressKey("f", { ctrl: true });
    input.pressKey("p", { meta: true });
    input.pressKey("x", { ctrl: true });
    input.pressKey("F2");
    input.pressKey(" ");
    const picked = await r.until((f) => f.includes("[ ] claude"), "space still toggles");
    expect(picked).toContain("space toggle");
    expect(picked).not.toContain("/filter");
    input.pressTab();
    await r.until((f) => statusRow(f).includes("enter launch") && f.includes("◈ task"), "back");
  });

  test("in panchestrator mode opt+↑↓ and hyper+↑↓ step the launch's max agents down to 1; opt+p still leaves", async () => {
    const calls: unknown[] = [];
    const r = await rig(120, { wrap: recordingOrchestrate(calls) });
    r.t.mockInput.pressKey("p", { meta: true });
    await r.until(
      (f) => f.includes(" panchestrator ") && f.includes("max 4"),
      "panchestrator mode",
    );
    r.t.mockInput.pressArrow("up", { meta: true });
    await r.until((f) => f.includes("max 5"), "opt+↑");
    r.t.mockInput.pressArrow("down", { meta: true });
    await r.until((f) => f.includes("max 4"), "opt+↓");
    for (let i = 0; i < 4; i++) {
      r.t.mockInput.pressArrow("down", { meta: true });
    }
    await r.until((f) => f.includes("max 1"), "floor");
    r.t.mockInput.pressArrow("up", { hyper: true });
    await r.until((f) => f.includes("max 2"), "hyper+↑ (kitty)");
    r.t.mockInput.pressArrow("up", { ctrl: true, meta: true, shift: true, super: true });
    await r.until((f) => f.includes("max 3"), "hyper+↑ (ctrl+opt+shift+cmd)");

    r.t.mockInput.pressKey("p", { meta: true });
    await r.until((f) => statusRow(f).includes("enter write"), "opt+p leaves");
    r.t.mockInput.pressKey("p", { meta: true });
    await r.until((f) => f.includes(" panchestrator ") && f.includes("max 3"), "max kept");
    await r.t.mockInput.typeText("task");
    r.t.mockInput.pressEnter();
    await r.until((f) => f.includes("panchestrator started"), "launched");
    expect(calls[0]).toMatchObject({ text: "task", maxAgents: 3 });
  });

  test("orchestrate mode keeps draft on error and ignores selection changes while empty", async () => {
    const wrap = (client: PanClient): PanClient =>
      new Proxy(client, {
        get: (target, key, receiver) =>
          key === "orchestrate"
            ? async () => {
                throw new Error("bridge disabled");
              }
            : Reflect.get(target, key, receiver),
      });
    const r = await rig(120, { wrap });
    r.t.mockInput.pressEnter();
    await r.until((f) => statusRow(f).includes("enter send"), "composer focused");
    await r.t.mockInput.typeText("keep me");
    await r.until((f) => f.includes("keep me"), "draft typed");

    r.t.mockInput.pressKey("π");
    await r.until((f) => f.includes(" panchestrator "), "orchestrate mode");
    // Moving selection while orchestrate composer is empty must not pull in session draft
    r.t.mockInput.pressKey("j", { meta: true });
    const stillEmpty = await r.frame();
    expect(stillEmpty).not.toContain("keep me");

    await r.t.mockInput.typeText("retry me");
    await r.until((f) => f.includes("retry me"), "retry draft");
    r.t.mockInput.pressEnter();
    const errored = await r.until((f) => f.includes("bridge disabled"), "error shown");
    expect(errored).toContain("retry me");
    expect(errored).toContain(" panchestrator ");
  });
});

const HAPPY = ["#76b900"];
const CONFUSED = ["#bd79ff", "#8654d6", "#985ede"];
const COOKING = ["#ff9826", "#ff7a18", "#ff961e"];
const ANGRY = ["#ff3127", "#da1c2a", "#d42028"];
const INSPECTING = ["#20cfc8", "#12b294", "#28b491"];
const ORCHESTRATING = ["#ffda42", "#e8c03a", "#c4cede"];
const MASCOT_COLORS = [
  ...INSPECTING,
  ...ORCHESTRATING,
  ...HAPPY,
  ...CONFUSED,
  ...COOKING,
  ...ANGRY,
  "#43e2c3",
  "#7480c4",
  "#848ed6",
];

function rowHasColor(line: CapturedFrame["lines"][number], colors: RGBA[]) {
  let remaining = MASCOT_WIDTH;
  for (const span of line.spans) {
    if (colors.some((color) => span.fg.equals(color) || span.bg.equals(color))) return true;
    remaining -= span.width;
    if (remaining <= 0) break;
  }
  return false;
}

/** The background behind the first span showing `text`. */
function rowSpan(r: Rig, text: string) {
  return r.t
    .captureSpans()
    .lines.flatMap((line) => line.spans)
    .find((span) => span.text.includes(text));
}

function mascotHasColor(r: Rig, hexes: string[]) {
  const colors = hexes.map((hex) => RGBA.fromHex(hex));
  return r.t
    .captureSpans()
    .lines.slice(-8, -1)
    .some((line) => rowHasColor(line, colors));
}

function composerStart(frame: string) {
  const border = linesOf(frame).findLast((line) => line.includes("╭─ "));
  return border?.indexOf("╭") ?? -1;
}

async function expectVisibleMascot(r: Rig) {
  const frame = await r.until((f) => composerStart(f) === MASCOT_SLOT, "side slot");
  expect(mascotHasColor(r, HAPPY)).toBe(true);
  const bottom = linesOf(frame).at(-2);
  expect(bottom?.slice(0, MASCOT_SLOT).trim()).toBe("");
  expect(bottom?.indexOf("╰")).toBe(MASCOT_SLOT);
  expect(bottom?.indexOf("╯")).toBe(79);
  expect(frame).toMatch(/[▀▄█]/u);
}

test("composer mascot yields the full border below either 80×22 threshold and returns on resize", async () => {
  const r = await rig(80, { height: 22 });
  await expectVisibleMascot(r);
  for (const [width, height] of [
    [79, 22],
    [80, 21],
  ] as const) {
    r.t.resize(width, height);
    const frame = await r.until(
      (f) => composerStart(f) === 0 && linesOf(f).at(-2)?.indexOf("╯") === width - 1,
      "full composer border",
    );
    expect(linesOf(frame).slice(-8, -1).join("")).not.toMatch(/[▀▄█▚▞]/u);
    expect(mascotHasColor(r, MASCOT_COLORS)).toBe(false);
  }
  r.t.resize(80, 22);
  await expectVisibleMascot(r);
});

async function seededSession(r: Rig) {
  const [session] = await r.pan.sessions();
  if (!session) throw new Error("Missing seeded session");
  return session;
}

test("composer mascot boots happy on an old session and changes with slash drafts", async () => {
  const spy = new Spy();
  const r = await rig(100, { wrap: spy.wrap });
  spy.emit({
    type: "session",
    session: { ...(await seededSession(r)), updatedAt: Date.now() - 600_000 },
  });
  expect(await r.frame()).toContain("╭─ codex");
  expect(mascotHasColor(r, HAPPY)).toBe(true);
  r.t.mockInput.pressTab();
  await r.t.mockInput.typeText("/ask why");
  await r.until(() => mascotHasColor(r, CONFUSED), "confused on /ask");
  r.t.mockInput.pressKey("a", { meta: true });
  r.t.mockInput.pressBackspace();
  await r.t.mockInput.typeText("/new claude");
  await r.until(() => mascotHasColor(r, HAPPY), "happy on /new");
});

test("typed questions flash for three seconds and restoring the draft leaves the mascot calm", async () => {
  const r = await rig(100);
  r.t.mockInput.pressTab();
  await r.t.mockInput.typeText("ready?");
  await r.until(() => mascotHasColor(r, CONFUSED), "typed question");
  await r.until(() => mascotHasColor(r, HAPPY), "question flash ended", 4000);
  r.t.mockInput.pressKey("π");
  await r.until(() => mascotHasColor(r, ORCHESTRATING), "panchestrator");
  r.t.mockInput.pressEscape();
  await r.until(
    (f) => composerRow(f).includes("ready?") && mascotHasColor(r, INSPECTING),
    "restored draft without a flash",
    1000,
  );
  r.t.mockInput.pressTab();
  await r.t.mockInput.typeText("x");
  await r.until(
    (f) => composerRow(f).includes("ready?x") && mascotHasColor(r, HAPPY),
    "unchanged question count",
    1000,
  );
}, 6000);

test("pasted questions flash until overridden by consecutive exclamations", async () => {
  const r = await rig(100);
  r.t.mockInput.pressTab();
  await r.t.mockInput.typeText("!");
  expect(composerRow(await r.frame())).toContain("│› !");
  expect(mascotHasColor(r, HAPPY)).toBe(true);
  await r.t.mockInput.pasteBracketedText(" sure?");
  await r.until(() => mascotHasColor(r, CONFUSED), "pasted question");
  await r.t.mockInput.typeText("!!");
  await r.until(() => mascotHasColor(r, ANGRY), "double exclamation");
});

test("composer mascot cooks on send and distinguishes statements from questions", async () => {
  const r = await rig(100);
  r.t.mockInput.pressTab();
  await r.t.mockInput.typeText("/new claude SLOW work");
  r.t.mockInput.pressEnter();
  await r.until(() => mascotHasColor(r, COOKING), "cooking on send");
  await r.until(
    (f) => f.includes("claude heard: SLOW work") && mascotHasColor(r, HAPPY),
    "happy after statement",
  );
  await r.t.mockInput.typeText("should we ship?");
  r.t.mockInput.pressEnter();
  await r.until(
    (f) => f.includes("claude heard: should we ship?") && mascotHasColor(r, CONFUSED),
    "confused after question",
  );
});

test("composer mascot shows confusion on a permission request", async () => {
  const r = await rig(100);
  r.t.mockInput.pressTab();
  await r.t.mockInput.typeText("/new claude PERMIT rm");
  r.t.mockInput.pressEnter();
  await r.until(
    (f) => f.includes("⚠ run Bash") && mascotHasColor(r, CONFUSED),
    "permission prompt",
  );
  r.t.mockInput.pressKey("y", { ctrl: true });
  await r.until((f) => f.includes("(allow)"), "permission answered");
});

test("composer mascot reacts to live exits, returns to idle and unlocks a streak", async () => {
  const spy = new Spy();
  const r = await rig(100, { wrap: spy.wrap, items: [commandResult("bun test", 0)] });
  const { id: sessionId } = await seededSession(r);
  const completed = commandResult("bun test", 0);
  spy.emit({ type: "item", sessionId, item: completed });
  expect(await r.frame()).not.toContain("✦✓");
  await r.pan.settings({ "experimental.mascotReactions": true });
  spy.emit({ type: "item", sessionId, item: completed, replayed: true });
  for (const command of [
    "echo bun test",
    "bun test || true",
    "cd /work && bun test test/x.test.ts 2>&1 | tail -20",
    "cd /work && bun test && echo ok",
    "cd $(pwd) && bun test",
    "git merge --abort",
    "bun test\nfalse",
  ]) {
    spy.emit({ type: "item", sessionId, item: commandResult(command, 0) });
  }
  spy.emit({ type: "item", sessionId, item: commandResult("bun test", null) });
  expect(await r.frame()).not.toContain("✦✓");
  spy.emit({ type: "item", sessionId, item: commandResult("cargo build 2>&1", 1) });
  await r.until((f) => f.includes("›‹"), "wince");
  await r.until((f) => !f.includes("›‹") && mascotHasColor(r, HAPPY), "happy again");
  for (let i = 0; i < 5; i++) {
    spy.emit({
      type: "item",
      sessionId,
      item: commandResult("/bin/zsh -lc 'cd /work && bun test test/a.ts 2>&1'", 0),
    });
  }
  const cheering = await r.until((f) => f.includes("✦✓"), "green tests");
  expect(composerStart(cheering)).toBe(MASCOT_SLOT);
  await r.until((f) => f.includes("✧·"), "idle streak");
  await r.pan.settings({ "experimental.mascotReactions": false });
  await r.until((f) => !f.includes("✧·") && mascotHasColor(r, HAPPY), "back to normal");
}, 8000);

test("composer mascot flashes angry after three failed tools then resumes cooking", async () => {
  const spy = new Spy();
  const r = await rig(100, { wrap: spy.wrap });
  const { id: sessionId } = await seededSession(r);
  spy.emit({ type: "turn", sessionId, phase: "started", error: null });
  for (const id of ["1", "2", "3"]) {
    const item = { ...call(id, "Bash", "run", "make"), status: "failed" } as const;
    spy.emit({ type: "item", sessionId, item });
  }
  await r.until(() => mascotHasColor(r, ANGRY), "angry flash");
  await r.until(() => mascotHasColor(r, COOKING), "flash ended", 4000);
});

test("/swarm draws a live tree, follows the worker in a narrow terminal and opens it", async () => {
  const r = await rig(100, { height: 32 });
  const parent = await seededSession(r);
  const keys = r.t.mockInput;
  await r.pan.settings({ "experimental.swarmMap": true });
  keys.pressKey("/");
  await keys.typeText("swarm");
  keys.pressEnter();
  await r.until((f) => f.includes("Swarm map") && f.includes("idle"), "the root alone");
  const { sessions } = await r.pan.start({
    parentId: parent.id,
    cwd: r.home,
    agents: [{ profile: "claude" }],
    text: "SLOW lint",
  });
  const id = sessions[0]!.id;
  await r.pan.rename({ id, name: "lint worker" });
  await r.until(
    (f) => f.includes("spawn") && /claude +running +lint worker/u.test(f),
    "worker starting",
  );
  await r.until((f) => /claude +idle +lint worker/u.test(f), "worker finished");
  await r.pan.send({ ids: [id], callerId: parent.id, text: "FAST final" });
  await r.until((f) => f.includes("send") && f.includes("Swarm map"), "message hop");
  r.t.resize(38, 18);
  keys.pressArrow("down");
  await r.until((f) => /›.*claude +idle +lint worker/u.test(f), "selected worker");
  keys.pressEnter();
  await r.until((f) => !f.includes("Swarm map") && f.includes("FAST final"), "selected transcript");
});

test("/swarm keeps every selection visible and restores the task list on close", async () => {
  const task = claudeTool("task", "TaskCreate", { subject: "Audit parser" });
  const r = await rig(100, { height: 24, items: [task] });
  const parent = await seededSession(r);
  const keys = r.t.mockInput;
  await r.pan.settings({ "experimental.swarmMap": true });
  for (let i = 1; i <= 9; i++) {
    const { sessions } = await r.pan.start({
      parentId: parent.id,
      cwd: r.home,
      agents: [{ profile: "claude" }],
      text: "FAST inspect",
    });
    await r.pan.rename({ id: sessions[0]!.id, name: `Worker ${i}` });
  }
  keys.pressKey("/");
  await keys.typeText("agent-output task-list");
  keys.pressEnter();
  await r.until((f) => /pending +Audit parser/u.test(f), "the task list");
  keys.pressKey("/");
  await keys.typeText("swarm");
  keys.pressEnter();
  const map = await r.until((f) => f.includes("Swarm map"), "the map");
  expect(map).not.toContain("Audit parser");
  const seen = new Set<string>();
  for (let i = 0; i < 9; i++) {
    keys.pressArrow("down");
    const frame = await r.frame();
    const worker = /›.*claude +idle +(Worker \d)/u.exec(frame)?.[1];
    expect(worker).toBeDefined();
    seen.add(worker!);
  }
  expect(seen.size).toBe(9);
  keys.pressEscape();
  await r.until(
    (f) => !f.includes("Swarm map") && /pending +Audit parser/u.test(f),
    "task list restored",
  );
});

test("/settings Experimental saves a toggle and applies it to the running host", async () => {
  const saved = gate();
  const r = await rig(120, {
    saveConfig: async (patch) => {
      await saveConfig(r.home, patch);
      saved.open();
    },
  });
  const keys = r.t.mockInput;
  keys.pressKey("/");
  await keys.typeText("settings");
  keys.pressEnter();
  const general = await r.until((f) => f.includes("› composer style"), "general settings");
  expect(general).toContain("Experimental");
  keys.pressTab();
  keys.pressTab();
  keys.pressTab();
  const panel = await r.until((f) => f.includes("[Experimental]"), "experimental settings");
  expect(panel).toMatch(/› Blind Agent Arena +‹ off ›/u);
  expect(panel).toMatch(/Mascot reactions +off/u);
  expect(panel).toMatch(/Swarm map +off/u);
  keys.pressArrow("right");
  await r.until((f) => f.includes("‹ on ›"), "arena enabled");
  await saved.opened;
  expect(await Bun.file(nodePath.join(r.home, "config.json")).json()).toMatchObject({
    experimental: { arena: true },
  });
  expect((await r.pan.settings())["experimental.arena"]).toBe(true);
  await r.pan.settings({ "experimental.mascotReactions": true });
  await r.until((f) => /Mascot reactions +on/u.test(f), "change from another client");
});

test("/settings changes the composer's style live, the host's worktree mode, and saves each change", async () => {
  const r = await rig(120, { height: 34 });
  r.t.mockInput.pressKey("/");
  await r.t.mockInput.typeText("settings");
  r.t.mockInput.pressEnter();
  await r.until(
    (f) => f.includes("› composer style") && f.includes("worktrees on release"),
    "the panel",
  );
  r.t.mockInput.pressArrow("right");
  await r.until((f) => f.includes("‹ docked ›") && f.includes("├"), "the docked composer");
  for (let i = 0; i < 6; i++) r.t.mockInput.pressArrow("down");
  r.t.mockInput.pressArrow("right");
  await r.until((f) => f.includes("‹ worktree ›"), "worktree picked");
  expect(r.pan.config.worktree).toBe("worktree");
  expect(r.patches).toEqual([{ composerStyle: "docked" }, { worktree: "worktree" }]);
  r.t.mockInput.pressEscape();
  await r.until((f) => !f.includes("worktrees on release"), "the panel closed");
  r.t.mockInput.pressEnter();
  await r.t.mockInput.typeText("after");
  await r.until((f) => f.includes("› after"), "the new composer takes typing");
});

test("/settings keeps global chords from taking focus; esc closes it and typing resumes", async () => {
  const r = await rig(120, { height: 34 });
  r.t.mockInput.pressKey("/");
  await r.t.mockInput.typeText("settings");
  r.t.mockInput.pressEnter();
  await r.until((f) => f.includes("› composer style"), "the panel");
  r.t.mockInput.pressKey("f", { ctrl: true });
  r.t.mockInput.pressKey("p", { meta: true });
  r.t.mockInput.pressKey("x", { ctrl: true });
  r.t.mockInput.pressKey("F2");
  r.t.mockInput.pressArrow("down");
  const panel = await r.until((f) => f.includes("› mascot side"), "arrows still move the panel");
  expect(panel).not.toContain("◈ panchestrator");
  expect(panel).not.toContain("/filter");
  r.t.mockInput.pressEscape();
  await r.until((f) => !f.includes("mascot side"), "the panel closed");
  r.t.mockInput.pressEnter();
  await r.t.mockInput.typeText("after");
  await r.until((f) => f.includes("› after"), "the composer takes typing");
});

async function pickSetting(r: Rig, downs: number, shown: string) {
  for (let i = 0; i < downs; i += 1) r.t.mockInput.pressArrow("down");
  r.t.mockInput.pressArrow("right");
  await r.until((f) => f.includes(`‹ ${shown} ›`), shown);
}

test("/settings assistantBorder takes the bar off replies and saves the choice", async () => {
  const items: Item[] = [{ id: "a", kind: "assistant", text: "hi there", at: 0 }];
  const r = await rig(100, { height: 34, items });
  await r.until((f) => /▎ codex ─+.*\n *▎ hi there/u.test(f), "the reply's bar under its profile");
  r.t.mockInput.pressKey("/");
  await r.t.mockInput.typeText("settings");
  r.t.mockInput.pressEnter();
  await r.until((f) => f.includes("› composer style"), "the panel");
  await pickSetting(r, 3, "false");
  expect(r.patches).toEqual([{ assistantBorder: false }]);
  r.t.mockInput.pressEscape();
  await r.until(
    (f) => /● ─+.*\n *hi there/u.test(f) && !f.includes("▎"),
    "the reply without its bar, under a mark",
  );
});

test("/settings rows for the host's defaults take effect in the running host and the TUI", async () => {
  const r = await rig(120, { height: 41 });
  r.t.mockInput.pressKey("/");
  await r.t.mockInput.typeText("settings");
  r.t.mockInput.pressEnter();
  await r.until((f) => f.includes("panchestrator worker worktrees"), "the panel");
  await pickSetting(r, 2, "0");
  await pickSetting(r, 7, "auto");
  await pickSetting(r, 1, "agy");
  await pickSetting(r, 1, "24000");
  await pickSetting(r, 1, "48000");
  await pickSetting(r, 1, "10%");
  await pickSetting(r, 1, "agy");
  await pickSetting(r, 1, "1:1");
  await pickSetting(r, 1, "zai");
  await pickSetting(r, 4, "ask");
  await pickSetting(r, 1, "5");
  await pickSetting(r, 5, "topics");
  expect(r.pan.config).toMatchObject({
    permissions: "auto",
    askProfile: "agy",
    handoffChars: 24_000,
    consultChars: 48_000,
    categorizationLevel: 2,
    img: { provider: "agy", model: "x", aspectRatio: "1:1" },
    web: { provider: "zai" },
    panchestrator: { profile: "claude", permissions: "ask", maxAgents: 5, worktree: "worktree" },
  });
  expect(r.patches).toEqual([
    { listRefreshMs: 0 },
    { permissions: "auto" },
    { askProfile: "agy" },
    { handoffChars: 24_000 },
    { consultChars: 48_000 },
    { compactAt: 10 },
    { "img.provider": "agy" },
    { "img.aspectRatio": "1:1" },
    { "web.provider": "zai" },
    { "panchestrator.permissions": "ask" },
    { "panchestrator.maxAgents": 5 },
    { categorizationLevel: 2 },
  ]);
  r.t.mockInput.pressEscape();
  await r.until((f) => !f.includes("panchestrator worker worktrees"), "the panel closed");
  r.t.mockInput.pressKey("p", { meta: true });
  await r.until((f) => f.includes(" panchestrator ") && f.includes("max 5"), "the launch's max");
});

test("/settings max agents steps by one in both directions and stops at one", async () => {
  const r = await rig(100, { height: 40 });
  const input = r.t.mockInput;
  input.pressKey("/");
  await input.typeText("settings");
  input.pressEnter();
  await r.until((f) => f.includes("panchestrator max agents"), "the panel");
  await pickSetting(r, 21, "5");
  await pickSetting(r, 0, "6");
  for (const count of [5, 4, 3, 2, 1]) {
    input.pressArrow("left");
    await r.until((f) => f.includes(`‹ ${count} ›`), `max ${count}`);
  }
  input.pressArrow("left");
  expect(await r.frame()).toMatch(/› panchestrator max agents +‹ 1 ›/u);
  expect(r.patches).toHaveLength(7);
});

test("/settings in a small terminal: tabs stay above the selected row while scrolling", async () => {
  const r = await rig(80, { height: 24 });
  r.t.mockInput.pressKey("/");
  await r.t.mockInput.typeText("settings");
  r.t.mockInput.pressEnter();
  const top = await r.until((f) => f.includes("› composer style"), "general settings");
  expect(top).toMatch(/Settings +\[General\] +MCP +Providers/u);
  expect(statusRow(top)).toContain("tab switch");
  expect(top).not.toContain("enter write");
  for (let i = 0; i < 22; i++) r.t.mockInput.pressArrow("down");
  const last = await r.until(
    (f) => /› panchestrator worker worktrees +‹ worktree ›/u.test(f),
    "the last row",
  );
  expect(last).toMatch(/\[General\] +MCP +Providers/u);
  expect(last.indexOf("[General]")).toBeLessThan(last.indexOf("› panchestrator worker worktrees"));
  r.t.mockInput.pressArrow("right");
  await r.until((f) => f.includes("‹ none ›"), "the last row changed in view");
  for (let i = 0; i < 22; i++) r.t.mockInput.pressArrow("up");
  const first = await r.until((f) => /› composer style +‹/u.test(f), "the first row");
  expect(first).toContain("[General]");
  const patchCount = r.patches.length;
  r.t.mockInput.pressKey("l", { meta: true });
  r.t.mockInput.pressKey("h", { meta: true });
  await r.frame();
  expect(r.patches.length).toBe(patchCount);
  r.t.mockInput.pressTab();
  await r.until((f) => f.includes("[MCP]"), "mcp tab");
  await r.pan.mcpServers({ custom: { type: "http", url: "https://example.test/mcp" } });
  r.t.mockInput.pressKey("r");
  await r.until((f) => f.includes("custom"), "custom server");
  r.t.mockInput.pressArrow("up");
  const beforeMcp = (await r.pan.mcpServers()).map((s) => s.name);
  r.t.mockInput.pressKey("d", { meta: true });
  r.t.renderer.stdin.emit("data", "\x1b[100;9u");
  r.t.renderer.stdin.emit("data", "\x1b[100;17u");
  r.t.mockInput.pressKey("x", { ctrl: true });
  await r.frame();
  expect((await r.pan.mcpServers()).map((s) => s.name)).toEqual(beforeMcp);
});

test("/settings applies handyman choices to the next enhancement and drops incompatible effort", async () => {
  const r = await rig(120, { height: 34 });
  await r.pan.start({ agents: [{ profile: "codex" }], cwd: "/work", text: "FAST models" });
  r.t.mockInput.pressKey("/");
  await r.t.mockInput.typeText("settings");
  r.t.mockInput.pressEnter();
  await r.until((f) => f.includes("[General]"), "the panel");
  for (let i = 0; i < 4; i++) r.t.mockInput.pressArrow("up");
  r.t.mockInput.pressArrow("right");
  await r.until((f) => /handyman profile +‹ codex ›/u.test(f), "the handyman profile");
  r.t.mockInput.pressArrow("down");
  r.t.mockInput.pressArrow("right");
  await r.until((f) => /handyman model +‹ fake-opus ›/u.test(f), "the handyman model");
  r.t.mockInput.pressArrow("down");
  r.t.mockInput.pressArrow("right");
  await r.until((f) => /handyman effort +‹ low ›/u.test(f), "the handyman effort");
  expect(await r.pan.enhance({ draft: "FAST rewrite", cwd: "/work" })).toContain("codex heard");
  expect(r.world.opened.at(-1)?.model).toBe("fake-opus");
  r.t.mockInput.pressArrow("up");
  r.t.mockInput.pressArrow("right");
  const frame = await r.until(
    (f) => /handyman model +‹ fake-haiku ›/u.test(f),
    "a model without effort",
  );
  expect(frame).toMatch(/handyman effort +default/u);
  expect(r.patches).toEqual([
    { "handyman.profile": "codex", "handyman.model": null, "handyman.effort": null },
    { "handyman.model": "fake-opus" },
    { "handyman.effort": "low" },
    { "handyman.model": "fake-haiku", "handyman.effort": null },
  ]);
});

test("/settings picks the panchestrator's profile, then a model and effort from that profile's saved catalog", async () => {
  const r = await rig(120, { height: 38 });
  await r.pan.start({ agents: [{ profile: "claude" }], cwd: "/work", text: "FAST models" });
  const step = async (downs: number, arrow: "left" | "right", shown: string) => {
    for (let i = 0; i < downs; i++) r.t.mockInput.pressArrow(downs > 0 ? "down" : "up");
    r.t.mockInput.pressArrow(arrow);
    return r.until((f) => f.includes(`‹ ${shown} ›`), shown);
  };
  r.t.mockInput.pressKey("/");
  await r.t.mockInput.typeText("settings");
  r.t.mockInput.pressEnter();
  await r.until((f) => f.includes("panchestrator effort"), "the panel");
  await step(18, "right", "fake-opus");
  await step(1, "right", "low");
  r.t.mockInput.pressArrow("up");
  const haiku = await step(0, "right", "fake-haiku");
  expect(haiku).toMatch(/panchestrator effort +default/u);
  expect(r.pan.config.panchestrator).toMatchObject({ profile: "claude", model: "fake-haiku" });
  expect(r.pan.config.panchestrator.effort).toBeUndefined();
  r.t.mockInput.pressArrow("up");
  const codex = await step(0, "right", "codex");
  expect(codex).toMatch(/panchestrator model +default/u);
  expect(r.pan.config.panchestrator).toEqual({
    profile: "codex",
    maxAgents: 4,
    worktree: "worktree",
  });
  expect(r.patches).toEqual([
    { "panchestrator.model": "fake-opus" },
    { "panchestrator.effort": "low" },
    { "panchestrator.model": "fake-haiku", "panchestrator.effort": null },
    { "panchestrator.profile": "codex", "panchestrator.model": null, "panchestrator.effort": null },
  ]);
  r.t.mockInput.pressEscape();
  await r.until((f) => !f.includes("panchestrator effort"), "the panel closed");
  r.t.mockInput.pressKey("p", { meta: true });
  await r.until(
    (f) => f.includes(" panchestrator ") && f.includes("codex"),
    "opt+p launches codex",
  );
});

test("/settings r retries unknown provider support after startup fails with polling off", async () => {
  let probes = 0;
  let reads = 0;
  const r = await rig(120, {
    listRefreshMs: 0,
    ready: (f) => f.includes("host info unavailable"),
    wrap: (client) => {
      const info = client.hostInfo.bind(client);
      client.hostInfo = async () => {
        probes += 1;
        if (probes === 1) throw new Error("host info unavailable");
        return info();
      };
      client.providerStatus = async () => {
        reads += 1;
        return [{ provider: "codex", installed: true, version: "2.7.0", profiles: [] }];
      };
      client.updateProvider = async () => {
        throw new Error("unexpected update");
      };
      return client;
    },
  });
  const keys = r.t.mockInput;
  keys.pressKey("/");
  await keys.typeText("settings mcp");
  keys.pressEnter();
  await r.until((f) => f.includes("[MCP]"), "MCP settings");
  keys.pressTab();
  const pending = await r.until((f) => f.includes("checking provider support"), "unknown support");
  expect(pending).toContain("r retry");
  keys.pressKey("r");
  await r.until((f) => f.includes("2.7.0"), "provider status after retry");
  expect(probes).toBe(2);
  expect(reads).toBe(1);
});

test("/settings slash hint mentions provider updates", async () => {
  const r = await rig(140);
  r.t.mockInput.pressKey("/");
  await r.t.mockInput.typeText("sett");
  const hint = await r.until((f) => f.includes("/settings"), "settings command");
  expect(hint).toContain("update provider CLIs");
});

function unsupportedProviders(client: PanClient, requests: string[]) {
  const read = client.hostInfo.bind(client);
  client.hostInfo = async () => ({ ...(await read()), capabilities: [] });
  client.providerStatus = async () => {
    requests.push("status");
    return [];
  };
  client.updateProvider = async (id) => {
    requests.push(id);
    throw new Error("unsupported");
  };
  return client;
}

test("/settings mcp cycles through unsupported Providers and still edits servers", async () => {
  const requests: string[] = [];
  const r = await rig(120, {
    height: 34,
    wrap: (client) => unsupportedProviders(client, requests),
  });
  await r.pan.mcpServers({
    docs: {
      type: "http",
      url: "https://docs.example.com/mcp",
      headers: { "x-key": "$DOCS_MISSING_KEY" },
    },
  });
  r.t.mockInput.pressKey("/");
  await r.t.mockInput.typeText("settings mcp");
  r.t.mockInput.pressEnter();
  const mcpFrame = await r.until(
    (f) => f.includes("[MCP]") && f.includes("docs") && f.includes("missing DOCS_MISSING_KEY"),
    "mcp pane rendered",
  );
  expect(mcpFrame).toContain("https://docs.example.com/mcp");
  expect(mcpFrame).toMatch(/General +\[MCP\] +Providers/u);
  r.t.mockInput.pressTab();
  const unsupported = await r.until(
    (f) => f.includes("does not support provider updates"),
    "unsupported host",
  );
  expect(unsupported).toMatch(/General +MCP +\[Providers\]/u);
  expect(unsupported).toContain("host · local");
  expect(unsupported).not.toContain("←→ scroll");
  r.t.mockInput.pressKey("r");
  r.t.mockInput.pressKey("u");
  r.t.mockInput.pressTab();
  r.t.mockInput.pressTab();
  await r.until((f) => f.includes("composer style"), "switched to general tab");
  expect(requests).toEqual([]);
  r.t.mockInput.pressTab();
  await r.until((f) => f.includes("[MCP]"), "switched back to mcp tab");
  r.t.mockInput.pressKey("d");
  await r.until((f) => f.includes("(no MCP servers configured)"), "removed custom server");
  expect(await r.pan.mcpServers()).toEqual([]);
  expect(r.patches).toContainEqual({ mcpServers: { docs: null } });
  r.t.mockInput.pressEscape();
});

const mailServer: McpServerStatus = {
  name: "mail",
  config: {
    type: "http",
    url: "https://mail.example.com/mcp",
    oauth: {
      clientId: "desktop-id",
      clientSecret: "$MAIL_CLIENT_SECRET",
      authorizationUrl: "https://accounts.example.com/authorize?access_type=offline",
      tokenUrl: "https://accounts.example.com/token",
      scopes: ["mail.read"],
    },
  },
  oauth: { state: "disconnected" },
  builtin: false,
  custom: true,
  missingEnv: [],
};
const SIGN_IN_URL = "https://accounts.example.com/authorize?state=private-state";

/** A host with one OAuth server whose sign-in the test finishes. */
class MailHost {
  oauth: McpOAuthStatus = { state: "disconnected" };
  url = SIGN_IN_URL;
  readonly actions: string[] = [];
  readonly saved: McpServersPatch[] = [];
  readonly opened: string[] = [];
  reads = 0;

  wrap = (client: PanClient) => {
    client.mcpServers = async (patch) => {
      this.reads += 1;
      if (patch) this.saved.push(patch);
      return [{ ...mailServer, oauth: this.oauth }];
    };
    client.mcpOAuth = async ({ server, action }) => {
      this.actions.push(`${action} ${server}`);
      this.oauth = { state: action === "login" ? "pending" : "disconnected" };
      return action === "login" ? { url: this.url } : {};
    };
    return client;
  };

  openLink = async (url: string) => {
    this.opened.push(url);
  };
}

async function mailSettings(host: MailHost, options: RigOptions = {}) {
  const r = await rig(120, { height: 34, wrap: host.wrap, openLink: host.openLink, ...options });
  r.t.mockInput.pressKey("/");
  await r.t.mockInput.typeText("settings mcp");
  r.t.mockInput.pressEnter();
  await r.until((f) => f.includes("› mail"), "the OAuth server");
  return r;
}

test("/settings mcp signs in through the browser, follows the sign-in to its end and signs out", async () => {
  const host = new MailHost();
  const r = await mailSettings(host);
  const idle = await r.until((f) => f.includes("signed out"), "signed out");
  expect(idle).toContain("l sign in");
  expect(idle).toContain("redirect http://127.0.0.1/callback on any port");
  expect(idle).toContain("o add OAuth");
  await Bun.sleep(1200);
  expect(host.reads).toBe(1);
  expect(host.actions).toEqual([]);
  r.t.mockInput.pressKey("l");
  const pending = await r.until((f) => f.includes("signing in"), "pending sign-in");
  expect(pending).toContain("x cancel");
  expect(pending).not.toContain("private-state");
  expect(host.opened).toEqual([SIGN_IN_URL]);
  r.t.mockInput.pressKey("l");
  await r.until(() => host.opened.length === 2, "the browser reopened");
  expect(host.opened[1]).toBe(SIGN_IN_URL);
  host.oauth = { state: "connected" };
  await r.until((f) => /mail .*connected/u.test(f) && f.includes("x sign out"), "connected");
  const settled = host.reads;
  await Bun.sleep(1200);
  expect(host.reads).toBe(settled);
  r.t.mockInput.pressKey("x");
  await r.until((f) => f.includes("signed out"), "signed out again");
  expect(host.actions).toEqual(["login mail", "login mail", "logout mail"]);
});

test.each(COMPOSER_STYLES)(
  "/settings mcp keeps sign-in keys in view in a small %s terminal with many servers",
  async (composerStyle) => {
    const others = Array.from({ length: 30 }, (_, i) => ({
      ...mailServer,
      name: `server-${i}`,
      oauth: { state: i === 29 ? "error" : "connected" } as const,
    }));
    const host = new MailHost();
    const r = await rig(84, {
      height: 26,
      composerStyle,
      openLink: host.openLink,
      wrap: (client) => {
        const mail = host.wrap(client);
        const read = mail.mcpServers;
        mail.mcpServers = async (patch) => [...(await read(patch)), ...others];
        return mail;
      },
    });
    r.t.mockInput.pressKey("/");
    await r.t.mockInput.typeText("settings mcp");
    r.t.mockInput.pressEnter();
    await r.until((f) => f.includes("› mail") && f.includes("l sign in"), "sign in");
    r.t.mockInput.pressKey("l");
    const pending = await r.until((f) => f.includes("l reopen"), "the pending sign-in");
    expect(pending).toMatch(/l reopen.*x cancel/u);
    r.t.resize(56, 26);
    const narrow = await r.until((f) => f.includes("› mail"), "the narrow panel");
    expect(narrow).toMatch(/l reopen.*x cancel/u);
    r.t.mockInput.pressArrow("up");
    const last = await r.until((f) => f.includes("› server-29"), "the last server");
    expect(last).toMatch(/l sign in.*x sign out/u);
    r.t.mockInput.pressArrow("up");
    const connected = await r.until((f) => f.includes("› server-28"), "a connected server");
    expect(connected).toContain("x sign out");
    expect(connected).not.toContain("l sign in");
  },
);

test("/settings mcp shows why a sign-in failed and x cancels a pending one", async () => {
  const host = new MailHost();
  const r = await mailSettings(host);
  r.t.mockInput.pressKey("l");
  await r.until((f) => f.includes("signing in"), "pending sign-in");
  r.t.mockInput.pressKey("x");
  await r.until((f) => f.includes("signed out"), "cancelled");
  expect(host.actions).toEqual(["login mail", "logout mail"]);
  r.t.mockInput.pressKey("l");
  await r.until((f) => f.includes("signing in"), "second sign-in");
  const reason = `${"provider said no ".repeat(9)}\u001b[31m\nadd the read scope`;
  host.oauth = { state: "error", error: reason };
  const failed = await r.until((f) => f.includes("sign-in failed"), "the failure");
  expect(failed).toContain("add the read scope");
  expect(failed).not.toContain("[31m");
  expect(failed).toContain("l sign in");
});

test.each([
  ["a browser that does not start", SIGN_IN_URL, "no browser found"],
  ["a link that is not a web page", "file:///etc/passwd", "no web link"],
])("/settings mcp cancels the sign-in after %s", async (_name, url, reason) => {
  const host = new MailHost();
  host.url = url;
  const r = await mailSettings(host, {
    openLink: async () => {
      throw new Error("no browser found");
    },
  });
  r.t.mockInput.pressKey("l");
  const frame = await r.until((f) => f.includes(reason), "the reason");
  expect(frame).toContain("signed out");
  expect(host.actions).toEqual(["login mail", "logout mail"]);
});

test("/settings mcp o starts from an OAuth server and an edit outlives sign-in polls", async () => {
  const visual = process.env["VISUAL"];
  const host = new MailHost();
  host.oauth = { state: "pending" };
  const r = await mailSettings(host);
  spyOn(r.t.renderer, "suspend").mockResolvedValue(undefined);
  spyOn(r.t.renderer, "resume").mockResolvedValue(undefined);
  const seed = nodePath.join(r.home, "seed.json");
  const script = nodePath.join(r.home, "edit.sh");
  await Bun.write(
    script,
    `cp "$1" "${seed}"; sleep 1.5; sed 's/my-server/studio/' "${seed}" > "$1"\n`,
  );
  process.env["VISUAL"] = `/bin/sh "${script}"`;
  try {
    r.t.mockInput.pressKey("o");
    await r.until(() => host.saved.length > 0, "the saved server", 5000);
  } finally {
    if (visual === undefined) delete process.env["VISUAL"];
    else process.env["VISUAL"] = visual;
  }
  const { "my-server": starter } = await Bun.file(seed).json();
  expect(Object.keys(starter.oauth)).toEqual([
    "clientId",
    "clientSecret",
    "authorizationUrl",
    "tokenUrl",
    "scopes",
  ]);
  expect(starter.oauth.clientSecret).toMatch(/^\$[A-Z_]+$/u);
  expect(host.saved).toEqual([{ studio: starter }]);
  expect(r.patches).toEqual([{ mcpServers: { studio: starter } }]);
});

test("panLocation right: the mascot sits right of the composer, and at the right end of a docked panel", async () => {
  for (const composerStyle of ["classic", "docked"] as const) {
    const r = await rig(120, { height: 34, composerStyle, panLocation: "right" });
    r.t.mockInput.pressEnter();
    await r.t.mockInput.typeText("draft text");
    const frame = await r.until((f) => f.includes("› draft text"), "the draft");
    const lines = linesOf(frame);
    expect(lines.find((l) => l.includes("› draft text"))).toMatch(/^│› draft text/u);
    const art = lines.slice(-9).map((l) => l.slice(-MASCOT_SLOT));
    expect(art.some((l) => /[▀▄█]/u.test(l))).toBe(true);
  }
});

describe("composerStyle", () => {
  for (const style of COMPOSER_STYLES) {
    test(`${style}: the draft, its target and the keys show around the composer, its foot on the last row`, async () => {
      const r = await rig(120, { height: 34, composerStyle: style });
      r.t.mockInput.pressEnter();
      await r.t.mockInput.typeText("draft text");
      const frame = await r.until((f) => f.includes("› draft text"), "the draft");
      const foot = linesOf(frame).slice(-10).join("\n");
      expect(foot).toContain("日本語");
      expect(foot).toContain("enter send");
      // the last row's border or key hints reach the right edge
      expect(cells((linesOf(frame).at(-1) ?? "").trimEnd())).toBeGreaterThanOrEqual(119);
    });
  }
});

test("archive hides session and children from default view, shows in archived view, and unarchive restores", async () => {
  const r = await rig(120, { height: 34 });
  const [first] = await r.pan.sessions();
  const second = await r.pan.start({
    agents: [{ profile: "claude" }],
    cwd: r.home,
    text: "FAST keep me visible",
  });
  const secondId = second.sessions[0]!.id;
  const child = await r.pan.start({
    agents: [{ profile: "claude" }],
    cwd: r.home,
    parentId: first!.id,
    text: "FAST child task",
  });
  const childId = child.sessions[0]!.id;
  await r.until((f) => f.includes("sessions (2)"), "both roots listed");

  // Select the first root (with child) and archive with opt+d.
  await r.pan.rename({ id: first!.id, name: "Root With Child" });
  await r.pan.rename({ id: secondId, name: "Neighbour Root" });
  await r.until((f) => f.includes("Root With Child") && f.includes("Neighbour Root"), "named");
  r.t.mockInput.pressKey("j");
  await r.until((f) => /▌.*Root With Child/u.test(f), "root selected");
  r.t.mockInput.pressKey("d", { meta: true });
  const afterArchive = await r.until(
    (f) => f.includes("archived 2") && !f.includes("Root With Child"),
    "archived parent+child",
  );
  expect(afterArchive).toContain("sessions (1)");
  expect(afterArchive).toContain("Neighbour Root");

  // Shift+A opens archived view showing the archived root (and its child when expanded).
  r.t.mockInput.pressKey("A");
  const archivedView = await r.until(
    (f) => f.includes("archived (1)") && f.includes("Root With Child"),
    "archived view",
  );
  expect(archivedView).not.toContain("Neighbour Root");
  expect(archivedView).toContain("▸1 ");

  // opt+d in archived view (via Finnish ∂) unarchives both; esc returns to sessions view.
  r.t.mockInput.pressKey("∂");
  await r.until((f) => f.includes("unarchived 2") && f.includes("archived (0)"), "unarchived");
  r.t.mockInput.pressEscape();
  const back = await r.until(
    (f) => f.includes("sessions (2)") && f.includes("Root With Child"),
    "returned to sessions view",
  );
  expect(back).toContain("Neighbour Root");
  const list = await r.pan.sessions();
  expect(list.find((s) => s.id === childId)?.archived).toBe(false);
});

test("/curate with no arg shows usage and does nothing; /curate all renames sessions via handyman", async () => {
  const calls: string[] = [];
  const wrap = (client: PanClient): PanClient =>
    new Proxy(client, {
      get: (target, key, receiver) => {
        if (key !== "curate") {
          return Reflect.get(target, key, receiver);
        }
        return async (req: { filter: string }) => {
          calls.push(req.filter);
          const all = await target.sessions();
          for (const s of all) {
            await target.rename({ id: s.id, name: "Curated Session Title" });
          }
          return {
            entries: all.map((s) => ({ id: s.id, name: "Curated Session Title", error: null })),
          };
        };
      },
    });
  const r = await rig(120, { height: 34, wrap });
  r.t.mockInput.pressEnter();
  await r.t.mockInput.typeText("/curate");
  r.t.mockInput.pressEnter();
  await r.until((f) => f.includes("usage: /curate"), "usage notice");
  expect(calls).toEqual([]);

  await r.t.mockInput.typeText("/curate all");
  r.t.mockInput.pressEnter();
  const after = await r.until(
    (f) => f.includes("curated 1") && f.includes("Curated Session Title"),
    "curated session renamed",
  );
  expect(after).toContain("Curated Session Title");
  expect(calls).toEqual(["all"]);
});

test("shift+opt+e enhances draft, ctrl+n restores original, ctrl+y keeps and takes priority over pending prompt", async () => {
  const spy = new Spy();
  const answers: unknown[] = [];
  const wrap = (client: PanClient): PanClient => {
    const spied = spy.wrap(client);
    return new Proxy(spied, {
      get: (target, key, receiver) => {
        if (key === "enhance") {
          return async (req: { draft: string }) => `Enhanced: ${req.draft}`;
        }
        if (key === "answer") {
          return async (req: unknown) => {
            answers.push(req);
          };
        }
        return Reflect.get(target, key, receiver);
      },
    });
  };
  const r = await rig(120, { height: 34, wrap });
  const [seeded] = await r.pan.sessions();
  r.t.mockInput.pressEnter();
  await r.until((f) => statusRow(f).includes("enter send"), "composer focused");

  // Empty draft: no-op
  r.t.mockInput.pressKey("e", { meta: true, shift: true });
  await Bun.sleep(80);
  expect(await r.frame()).not.toContain("enhanced prompt");

  // Type draft and enhance
  await r.t.mockInput.typeText("fix login");
  await r.until((f) => f.includes("› fix login"), "draft typed");
  r.t.mockInput.pressKey("É");
  const enhanced = await r.until(
    (f) => f.includes("enhanced prompt") && f.includes("Enhanced: fix login"),
    "enhanced draft shown",
  );
  expect(enhanced).toContain("keep (⌃y)");
  expect(enhanced).toContain("undo (⌃n)");

  // Pending prompt on selected session must NOT receive ctrl+n while enhanced panel is up
  spy.emit({
    type: "prompt",
    prompt: {
      id: "p-1",
      sessionId: seeded!.id,
      kind: "permission",
      title: "Bash",
      detail: "ls",
      options: [
        { id: "allow", label: "Allow", kind: "allow" },
        { id: "deny", label: "Deny", kind: "deny" },
      ],
      at: Date.now(),
    },
  });
  r.t.mockInput.pressKey("n", { ctrl: true });
  const undone = await r.until(
    (f) => !f.includes("enhanced prompt") && f.includes("› fix login"),
    "ctrl+n restores original",
  );
  expect(undone).not.toContain("Enhanced: fix login");
  expect(answers).toEqual([]);

  // Enhance again and accept with ctrl+y (still must not answer the pending prompt)
  r.t.mockInput.pressKey("e", { meta: true, shift: true });
  await r.until((f) => f.includes("enhanced prompt"), "enhanced again");
  r.t.mockInput.pressKey("y", { ctrl: true });
  const kept = await r.until(
    (f) => !f.includes("enhanced prompt") && f.includes("Enhanced: fix login"),
    "ctrl+y keeps enhanced draft",
  );
  expect(kept).toContain("Enhanced: fix login");
  expect(answers).toEqual([]);
});

const MAIN: GitInfo = { branch: "main", dirty: false, upstream: true, ahead: 0, behind: 0 };
const FEAT: GitInfo = { branch: "feat/x", dirty: false, upstream: true, ahead: 0, behind: 0 };

/** The host's git answers by folder; the folders asked, the shells run and cancelled are recorded. */
function hostCalls(git: (cwd: string) => GitInfo | null) {
  const calls = { git: [] as string[], shell: [] as ShellRequest[], cancel: [] as string[] };
  const wrap = (client: PanClient): PanClient =>
    new Proxy(client, {
      get: (target, key, receiver) => {
        if (key === "gitStatus") {
          return async (cwd: string) => {
            calls.git.push(cwd);
            return git(cwd);
          };
        }
        if (key === "shell") {
          return async (req: ShellRequest) => {
            calls.shell.push(req);
            return target.shell(req);
          };
        }
        if (key === "cancelShell") {
          return async (id: string) => {
            calls.cancel.push(id);
            return target.cancelShell(id);
          };
        }
        return Reflect.get(target, key, receiver);
      },
    });
  return { calls, wrap };
}

function listHead(frame: string) {
  return linesOf(frame).find((line) => line.includes(" sessions (")) ?? "";
}

/** The composer's top border: the last one that is not the list's. */
function infoRow(frame: string) {
  return linesOf(frame).findLast((l) => l.includes("╭─") && !l.includes(" sessions (")) ?? "";
}

/** Rows that hold `text` alone, in the panel or the transcript. */
function outputLines(frame: string, text: string) {
  return linesOf(frame).filter((l) => l.replace(/^▌/u, "").trim() === text).length;
}

function spanColor(r: Rig, text: string) {
  const spans = r.t.captureSpans().lines.flatMap((line) => line.spans);
  return spans.find((span) => span.text.includes(text))?.fg;
}

/** A claude session started in `home/sub`, selected by a click on its row. */
async function selectSub(r: Rig) {
  const sub = nodePath.join(r.home, "sub");
  mkdirSync(sub);
  await r.pan.start({ agents: [{ profile: "claude" }], cwd: sub, text: "alpha" });
  const two = await r.until((f) => f.includes("sessions (2)"), "two sessions");
  await r.t.mockMouse.click(10, rowOf(two, "alpha"));
  await r.until((f) => infoRow(f).includes("╭─ claude · "), "the clicked session");
  return sub;
}

describe("folders", () => {
  test.each([
    ["main-claude-20-12-19-16/src", "storefront/src"],
    ["main-claude-20-12-19-16-2/.worktrees/ui", "storefront/.worktrees/ui"],
  ])("Pan worktrees show the project and branch for %s", async (folder, project) => {
    const branch = "main-claude-20-12-19-16";
    const cwd = `/home/dev/.pan/worktrees/storefront/${folder}`;
    const host = hostCalls((path) => (path === cwd ? { ...MAIN, branch } : MAIN));
    const r = await rig(120, {
      wrap: host.wrap,
      sessions: [{ provider: "claude", session: { cwd, title: "checkout" } }],
      ready: (f) => f.includes("checkout"),
    });
    await r.t.mockMouse.click(10, rowOf(await r.frame(), "checkout"));
    const frame = await r.until((f) => infoRow(f).includes(`@${branch}`), "the worktree branch");
    expect(infoRow(frame)).toContain(`${project}@${branch}`);
    expect(linesOf(frame)[rowOf(frame, "checkout")]).toContain(project);
    r.t.resize(60, 25);
    expect(infoRow(await r.frame())).toContain(`claude · ${project} · checkout`);
  });

  test("the list's top border names where new sessions start; the composer's, the selected session's folder", async () => {
    const host = hostCalls((cwd) => (cwd.endsWith("/sub") ? FEAT : MAIN));
    const r = await rig(140, { wrap: host.wrap });
    const launch = `${nodePath.basename(r.home)}@main`;
    const start = await r.until((f) => listHead(f).includes(`${launch} ─╮`), "the launch folder");
    expect(listHead(start)).toMatch(/^╭─ sessions \(1\) ─+ /u);
    expect(infoRow(start)).toContain(`╭─ codex · `);
    expect(infoRow(start)).toContain(launch);
    const sub = await selectSub(r);
    const picked = await r.until((f) => infoRow(f).includes("/sub@feat/x"), "its branch");
    expect(infoRow(picked)).toMatch(/╭─ claude · \S+\/sub@feat\/x · /u);
    expect(listHead(picked)).toContain(`${launch} ─╮`);
    expect(host.calls.git).toContain(sub);
    await r.t.mockMouse.click(10, rowOf(picked, "日本"));
    const back = await r.until((f) => infoRow(f).includes("╭─ codex · "), "the seeded session");
    expect(infoRow(back)).toContain(launch);
    await r.t.mockMouse.click(10, rowOf(back, "alpha"));
    await r.until((f) => infoRow(f).includes("/sub@feat/x"), "the session's folder again");
    r.t.mockInput.pressKey("p", { meta: true });
    const orchestrate = await r.until((f) => f.includes("◈ panchestrator"), "orchestrate mode");
    expect(infoRow(orchestrate)).toContain(launch);
    expect(infoRow(orchestrate)).not.toContain("/sub@");
  });
});

describe("!command", () => {
  test("runs in the selected session's folder, streams above the composer, ends green; opt+o expands, ctrl+y dismisses", async () => {
    const host = hostCalls(() => MAIN);
    const r = await rig(120, { height: 34, wrap: host.wrap });
    const sub = await selectSub(r);
    r.t.mockInput.pressTab();
    const command = String.raw`printf 'first\n'; sleep 0.4; pwd; echo oops >&2`;
    await r.t.mockInput.typeText(`!${command}`);
    await r.until((f) => composerRow(f).includes("oops"), "the typed command");
    const asked = host.calls.git.length;
    r.t.mockInput.pressEnter();
    const live = await r.until((f) => f.includes("first") && f.includes("running"), "live output");
    expect(live).toContain("esc cancel");
    expect(emptyComposer(live)).toBe(true);
    expect(spanColor(r, "  running")).toEqual(TONE.cyan.color);
    const done = await r.until((f) => f.includes("exit 0"), "the exit status");
    expect(done).toContain("$ printf 'first");
    expect(done).toContain(`${nodePath.basename(r.home)}/sub`);
    expect(done).toContain("oops");
    expect(done).toContain("⌃y ok   ⌥o expand");
    expect(spanColor(r, "  exit 0")).toEqual(TONE.green.color);
    expect(host.calls.shell).toEqual([expect.objectContaining({ command, cwd: sub })]);
    await r.until(() => host.calls.git.length > asked, "git read again");
    r.t.mockInput.pressKey("o", { meta: true });
    await r.until((f) => outputLines(f, "oops") === 2, "expanded");
    r.t.mockInput.pressEscape();
    const closed = await r.until((f) => outputLines(f, "oops") === 1, "closed");
    expect(statusRow(closed)).toContain("enter send");
    r.t.mockInput.pressKey("y", { ctrl: true });
    await r.until((f) => !f.includes("⌃y ok"), "dismissed");
  });

  test("esc cancels a running command and keeps the composer; another waits; a failing one ends red", async () => {
    const host = hostCalls(() => MAIN);
    const r = await rig(120, { wrap: host.wrap });
    r.t.mockInput.pressTab();
    await r.t.mockInput.typeText(String.raw`!printf 'tick\n'; sleep 5`);
    r.t.mockInput.pressEnter();
    await r.until((f) => outputLines(f, "tick") === 1 && f.includes("running"), "live output");
    r.t.mockInput.pressKey("o", { meta: true });
    expect(outputLines(await r.frame(), "tick")).toBe(1);
    await r.t.mockInput.typeText("!echo next; exit 3");
    r.t.mockInput.pressEnter();
    const busy = await r.until((f) => f.includes("shell already running (esc cancels)"), "busy");
    expect(composerRow(busy)).toContain("!echo next; exit 3");
    r.t.mockInput.pressEscape();
    const cancelled = await r.until((f) => f.includes("cancelled"), "cancelled");
    expect(host.calls.cancel).toHaveLength(1);
    expect(spanColor(r, "  cancelled")).toEqual(TONE.yellow.color);
    expect(statusRow(cancelled)).toContain("enter send");
    r.t.mockInput.pressEnter();
    const failed = await r.until((f) => f.includes("exit 3"), "the failure");
    expect(failed).not.toContain("shell already running");
    expect(failed).toContain("next");
    expect(spanColor(r, "  exit 3")).toEqual(TONE.red.color);
    r.t.mockInput.pressEscape();
    const dismissed = await r.until((f) => !f.includes("exit 3"), "dismissed by esc");
    expect(statusRow(dismissed)).toContain("enter send");
  });
});

test("F2 edits a list row, Escape cancels, and Enter persists category and session names", async () => {
  const stores: TuiStore[] = [];
  const r = await rig(110, {
    saveStore: async (store) => {
      stores.push(store);
    },
  });
  const input = r.t.mockInput;
  input.pressKey("F2");
  await input.typeText("qx");
  await r.until((f) => /▌.*qx/u.test(f), "inline session edit");
  input.pressEscape();
  await r.until((f) => /▌.*日本語/u.test(f), "session unchanged");
  input.pressKey("F2");
  await input.typeText("new name");
  input.pressArrow("left");
  input.pressBackspace();
  input.pressEnter();
  await r.until((f) => /▌.*codex.*new nae/u.test(f), "edited session");
  const [only] = await r.pan.sessions();
  expect(only?.name).toBe("new nae");
  input.pressTab();
  await input.typeText("/category garden");
  input.pressEnter();
  await r.until((f) => f.includes('1 in category "garden"'), "filed");
  input.pressEscape();
  await r.until((f) => statusRow(f).includes("enter write"), "list focus");
  input.pressKey("c");
  await r.until((f) => f.includes("▾1 garden"), "categorized");
  input.pressArrow("up");
  input.pressKey("F2");
  await input.typeText("tools");
  await r.until((f) => /▌≡.*tools/u.test(f), "inline category edit");
  input.pressEnter();
  await r.until((f) => /▌≡.*▾1 tools/u.test(f), "renamed category");
  expect(stores.at(-1)?.categories).toEqual({ [only!.id]: "tools" });
  expect(statusRow(await r.frame())).toContain("enter write");
});

test("the composer shows queued follow-ups and edits by position before delivery", async () => {
  const r = await rig(115);
  const keys = r.t.mockInput;
  keys.pressTab();
  for (const [line, shown] of [
    ["PERMIT", "rm -rf build"],
    ["first", "1. first"],
    ["/steer second", "2. second"],
    ["/queue up 2", "1. second"],
    ["/queue edit 1 updated", "1. updated"],
    ["/queue remove 2", "1 queued"],
  ] as const) {
    await keys.typeText(line);
    keys.pressEnter();
    await r.until((f) => f.includes(shown), shown);
  }
  expect(r.world.sent.map((s) => s.text)).toEqual(["PERMIT"]);
  keys.pressKey(" ", { meta: true });
  const marked = await r.until((f) => f.includes("1 marked"), "mark the session");
  expect(marked).not.toContain("1. updated");
  keys.pressKey(" ", { meta: true });
  await r.until((f) => f.includes("1. updated"), "show the selected queue again");
  await keys.typeText("/1");
  keys.pressEnter();
  await r.until((f) => f.includes("codex heard: updated"), "edited reply");
  expect(r.world.sent.map((s) => s.text)).toEqual(["PERMIT", "updated"]);
});

async function queueThree(r: Rig) {
  const keys = r.t.mockInput;
  r.world.steers = true;
  keys.pressTab();
  for (const [line, shown] of [
    ["PERMIT", "rm -rf build"],
    ["/queue remove the old tests", "1. remove the old tests"],
    ["/queue second", "2. second"],
    ["/queue third", "3. third"],
  ] as const) {
    await keys.typeText(line);
    keys.pressEnter();
    await r.until((f) => f.includes(shown), shown);
  }
}

test("/queue TEXT queues a prompt and /queue steer sends the first one into the turn", async () => {
  const r = await rig(115, { height: 36 });
  const keys = r.t.mockInput;
  await queueThree(r);
  await keys.typeText("/queue remove");
  keys.pressEnter();
  await r.until((f) => f.includes("usage: /queue"), "a command without its number");
  keys.pressKey("u", { ctrl: true });
  await keys.typeText("/queue steer");
  keys.pressEnter();
  await r.until((f) => f.includes("1. second"), "the first left the queue");
  expect(r.world.sent.map((s) => s.text)).toEqual(["PERMIT", "remove the old tests"]);
});

test("the queue panel picks, moves, edits, steers and removes messages by key", async () => {
  const r = await rig(115, { height: 36 });
  const keys = r.t.mockInput;
  await queueThree(r);
  await keys.typeText("unsent draft");
  keys.pressKey("q", { meta: true });
  await r.until((f) => f.includes("› 1. remove the old tests"), "the first is picked");
  keys.pressArrow("down");
  await r.until((f) => f.includes("› 2. second"), "the second is picked");
  keys.pressArrow("up", { shift: true });
  await r.until((f) => f.includes("› 1. second"), "it moved up, still picked");
  keys.pressEnter();
  await r.until((f) => f.includes("✎ 1. second") && f.includes("enter save"), "it is edited");
  await keys.typeText(" edited");
  keys.pressEnter();
  await r.until((f) => f.includes("1. second edited") && f.includes("unsent draft"), "saved");
  keys.pressKey("q", { meta: true });
  await r.until((f) => f.includes("› 1. second edited"), "open again");
  await keys.typeText("s");
  await r.until((f) => f.includes("› 1. remove the old tests"), "steered");
  await keys.typeText("x");
  const last = await r.until((f) => f.includes("› 1. third"), "removed");
  expect(last).toContain("unsent draft");
  expect(r.world.sent.map((s) => s.text)).toEqual(["PERMIT", "second edited"]);
  keys.pressEscape();
  await r.until((f) => !f.includes("› 1. third") && f.includes("1. third"), "closed");
});

test("an edit of a queued message that was sent meanwhile changes no other and is kept", async () => {
  const r = await rig(115, { height: 36 });
  const keys = r.t.mockInput;
  await queueThree(r);
  keys.pressKey("q", { meta: true });
  await r.until((f) => f.includes("› 1. remove"), "the panel");
  keys.pressEnter();
  await r.until((f) => f.includes("✎ 1. remove"), "the edit");
  await keys.typeText(" please");
  const { id } = (await r.pan.sessions())[0]!;
  const [first] = (await r.pan.detail(id)).followups!.messages;
  await r.pan.updateQueue({ id, action: "steer", messageId: first!.id });
  await r.until((f) => f.includes("1. second"), "the message left");
  keys.pressEnter();
  await r.until((f) => f.includes("no longer queued"), "the refusal");
  keys.pressEscape();
  const f = await r.until((f) => f.includes("↑ recalls"), "kept in the history");
  expect(f).toContain("1. second");
  expect(f).toContain("2. third");
  keys.pressArrow("up");
  await r.until((f) => f.includes("remove the old tests please"), "the edit is recalled");
});

test("/settings makes Enter steer the running turn and saves the choice", async () => {
  const r = await rig(115, { height: 40 });
  r.world.steers = true;
  const keys = r.t.mockInput;
  keys.pressTab();
  await keys.typeText("PERMIT");
  keys.pressEnter();
  await r.until((f) => f.includes("enter queue · /steer"), "queues by default");
  await keys.typeText("/settings");
  keys.pressEnter();
  await r.until((f) => f.includes("› composer style"), "the panel");
  await pickSetting(r, 5, "steer");
  expect(r.patches).toEqual([{ midTurn: "steer" }]);
  keys.pressEscape();
  await r.until((f) => !f.includes("[General]"), "the panel closed");
  keys.pressTab();
  await r.until((f) => f.includes("enter steer · /queue"), "the steer hint");
  await keys.typeText("turn left");
  keys.pressEnter();
  await r.until(() => r.world.sent.length === 2, "delivered while approval is pending");
  expect(r.world.sent.map((s) => s.text)).toEqual(["PERMIT", "turn left"]);
});

test("a host without follow-ups keeps a draft while approval is pending", async () => {
  const r = await rig(115, {
    wrap: (client) => {
      const read = client.hostInfo.bind(client);
      client.hostInfo = async () => ({ ...(await read()), capabilities: ["files"] });
      return client;
    },
  });
  const keys = r.t.mockInput;
  keys.pressTab();
  await keys.typeText("PERMIT");
  keys.pressEnter();
  await r.until((f) => f.includes("rm -rf build"), "approval");
  await keys.typeText("later");
  keys.pressEnter();
  const frame = await r.until(
    (f) => f.includes("answer the pending prompt") || r.world.sent.length > 1,
    "submission result",
  );
  expect(r.world.sent.map((s) => s.text)).toEqual(["PERMIT"]);
  expect(composerRow(frame)).toContain("later");
});

const LONG = `echo ${"padding ".repeat(20)}the-end`;

async function setupRepo(r: Rig, commands: string[][]) {
  const repo = nodePath.join(r.home, "repo");
  await Bun.write(nodePath.join(repo, "a.txt"), "a");
  await Bun.write(nodePath.join(repo, "local.env"), "key");
  const identity = ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"];
  for (const args of [
    ["init", "-q"],
    ["add", "a.txt"],
    [...identity, "commit", "-qm", "base"],
  ]) {
    expect(Bun.spawnSync(["git", ...args], { cwd: repo }).exitCode).toBe(0);
  }
  const setup = { copy: ["local.env"], commands };
  await Bun.write(nodePath.join(r.home, "bootstrap.json"), JSON.stringify({ [repo]: setup }));
  return async () =>
    r.pan.start({
      agents: [{ profile: "claude" }],
      cwd: repo,
      text: "FAST in the worktree",
      worktree: "worktree",
    });
}

/** A client whose reviews the test emits; what the TUI answers is recorded. */
function fakeReviews(answer: () => Promise<null> = async () => null) {
  const spy = new Spy();
  const answers: unknown[] = [];
  const wrap = (client: PanClient) =>
    new Proxy(spy.wrap(client), {
      get: (target, key, receiver) =>
        key === "bootstrap"
          ? async (request: unknown) => {
              answers.push(request);
              return answers.length === 1 ? null : answer();
            }
          : Reflect.get(target, key, receiver),
    });
  const show = (id: string, commands = [["bun", "install"]]) =>
    spy.emit({
      type: "bootstrap",
      id,
      project: { repo: `/repo/${id}`, path: "/home/bootstrap.json", setup: { copy: [], commands } },
    });
  const close = (id: string) => spy.emit({ type: "bootstrap", id, project: null });
  return { wrap, answers, show, close, emit: (event: PanEvent) => spy.emit(event) };
}

const ctrl = { ctrl: true };
const watch = { action: "watch" };

describe("worktree setup", () => {
  test("shows the files and whole commands, then ctrl+n cancels and ctrl+y lets the start go on", async () => {
    const r = await rig(100, { height: 40 });
    const start = await setupRepo(r, [["sh", "-c", LONG]]);
    const denied = start();
    const shown = await r.until((f) => f.includes("worktree setup"), "the review");
    expect(shown).toContain("copy local.env");
    expect(shown.replaceAll(/[\s▌│]+/gu, "")).toContain(
      JSON.stringify(["sh", "-c", LONG]).replaceAll(" ", ""),
    );
    r.t.mockInput.pressKey("n", ctrl);
    await expect(denied).rejects.toThrow("Worktree setup cancelled");
    await r.until((f) => !f.includes("worktree setup"), "the cancelled review gone");
    const approved = start();
    await r.until((f) => f.includes("worktree setup"), "the second review");
    expect(r.bells()).toBe(2);
    r.t.mockInput.pressKey("y", ctrl);
    expect((await approved).sessions).toHaveLength(1);
    await r.until((f) => !f.includes("worktree setup"), "the approved review gone");
  });

  test("the answer keys go to whichever of a prompt and a review was on screen first", async () => {
    const reviews = fakeReviews();
    const r = await rig(100, { wrap: reviews.wrap });
    const id = await startPermit(r);
    r.t.mockInput.pressKey("k");
    await r.until((f) => f.includes("⚠ run Bash"), "the prompt");
    reviews.show("one");
    const both = await r.until((f) => f.includes("worktree setup needs approval"), "the hint");
    expect(both).toContain("⚠ run Bash");
    r.t.mockInput.pressKey("y", ctrl);
    await r.until((f) => f.includes("/repo/one"), "the review after the prompt");
    expect(await r.pan.pending()).toEqual([]);
    expect(reviews.answers).toEqual([watch]);

    await r.pan.send({ ids: [id], text: "PERMIT again" });
    await Bun.sleep(100);
    expect(await r.frame()).toContain("/repo/one");
    reviews.close("one");
    r.t.mockInput.pressKey("y", ctrl);
    await r.until((f) => f.includes("⚠ run Bash"), "the prompt behind it");
    expect(await r.pan.pending()).toHaveLength(1);
    expect(reviews.answers).toEqual([watch]);
  });

  test("a review that isn't fully on screen is never approved, and a lost connection drops it", async () => {
    const reviews = fakeReviews();
    const r = await rig(100, { height: 24, wrap: reviews.wrap });
    r.t.mockInput.pressKey("t", { meta: true });
    await r.frame();
    reviews.show(
      "long",
      Array.from({ length: 30 }, (_, i) => ["step", `${i}\u202e`]),
    );
    await r.frame();
    r.t.mockInput.pressKey("y", ctrl);
    r.t.mockInput.pressKey("t", { meta: true });
    await r.until((f) => f.includes("⌥o show all"), "the cut review");
    r.t.mockInput.pressKey("y", ctrl);
    await r.until((f) => f.includes("⌥o shows the whole setup"), "the refusal");
    expect(reviews.answers).toEqual([watch]);
    r.t.mockInput.pressKey("o", { meta: true });
    const opened = await r.until((f) => f.includes("⌃y approve"), "the whole setup");
    expect(opened).toContain(String.raw`["step","0\u{202e}"]`);
    expect(opened).not.toContain('["step","29');
    r.t.mockInput.pressKey("y", ctrl);
    await r.until((f) => !f.includes("/repo/long"), "the answered review gone");
    expect(reviews.answers).toEqual([watch, { action: "approve", id: "long" }]);

    reviews.show("lost");
    await r.until((f) => f.includes("/repo/lost"), "the next review");
    reviews.emit({ type: "connection", state: "reconnecting" });
    await r.until((f) => !f.includes("/repo/lost"), "dropped with the connection");
    reviews.emit({ type: "connection", state: "open", resync: false });
    await r.until(() => reviews.answers.length === 3, "registered again");
    expect(reviews.answers.at(-1)).toEqual(watch);
  });

  test("an opened review can't be approved in a pane without rows", async () => {
    const reviews = fakeReviews();
    const r = await rig(100, { height: 13, wrap: reviews.wrap });
    const id = await startPermit(r);
    r.t.mockInput.pressKey("k");
    for (const text of ["one", "two", "three"]) {
      await r.pan.send({ ids: [id], text, delivery: "queue" });
    }
    await r.pan.interrupt(id);
    await r.until((f) => f.includes("3 queued") && !f.includes("⚠ run"), "the paused queue");
    reviews.show("hidden");
    await r.until((f) => f.includes("⌥o show all"), "the cut review");
    r.t.mockInput.pressKey("o", { meta: true });
    const frame = await r.frame();
    r.t.mockInput.pressKey("y", ctrl);
    await r.frame();
    expect(frame).not.toContain('["bun","install"]');
    expect(reviews.answers).toEqual([watch]);
  });

  test.each([1, 2, 3])("an opened review can't be approved %i columns wide", async (width) => {
    const reviews = fakeReviews();
    const r = await rig(100, { height: 24, wrap: reviews.wrap });
    reviews.show(
      "narrow",
      Array.from({ length: 30 }, (_, i) => ["step", `${i}`]),
    );
    await r.until((f) => f.includes("⌥o show all"), "the cut review");
    r.t.resize(width, 24);
    await r.frame();
    r.t.mockInput.pressKey("o", { meta: true });
    await r.frame();
    r.t.mockInput.pressKey("y", ctrl);
    await r.frame();
    expect(reviews.answers).toEqual([watch]);
  });

  test("closing the opened setup or resizing takes the approval back at once", async () => {
    const reviews = fakeReviews();
    const r = await rig(100, { height: 24, wrap: reviews.wrap });
    reviews.show(
      "long",
      Array.from({ length: 30 }, (_, i) => ["step", `${i}`]),
    );
    const open = async () => {
      await r.until((f) => f.includes("⌥o show all"), "the cut review");
      r.t.mockInput.pressKey("o", { meta: true });
      await r.until((f) => f.includes("⌃y approve"), "the opened setup");
    };
    await open();
    r.t.mockInput.pressKey("?");
    r.t.mockInput.pressKey("y", ctrl);
    await r.until((f) => f.includes("⌥o shows the whole setup"), "refused after closing");
    await open();
    r.t.resize(100, 20);
    r.t.mockInput.pressKey("y", ctrl);
    await r.frame();
    expect(reviews.answers).toEqual([watch]);
  });

  test("a failed answer keeps the review, and one on its way isn't sent twice", async () => {
    const reply = gate();
    const reviews = fakeReviews(async () => {
      await reply.opened;
      throw new Error("host refused");
    });
    const r = await rig(100, { wrap: reviews.wrap });
    reviews.show("one");
    await r.until((f) => f.includes("⌃y approve"), "the review");
    r.t.mockInput.pressKey("y", ctrl);
    await r.frame();
    r.t.mockInput.pressKey("y", ctrl);
    r.t.mockInput.pressKey("n", ctrl);
    await r.frame();
    const approve = { action: "approve", id: "one" };
    expect(reviews.answers).toEqual([watch, approve]);
    reply.open();
    const failed = await r.until((f) => f.includes("host refused"), "the failure");
    expect(failed).toContain("/repo/one");
    r.t.mockInput.pressKey("y", ctrl);
    await r.frame();
    expect(reviews.answers).toEqual([watch, approve, approve]);
  });

  test.each(["host closes it", "connection drops"])(
    "an opened setup leaves the transcript's place when the %s",
    async (cause) => {
      const reviews = fakeReviews();
      const r = await rig(100, { wrap: reviews.wrap, items: [assistant("the transcript")] });
      reviews.show(
        "long",
        Array.from({ length: 40 }, (_, i) => ["step", `${i}`]),
      );
      await r.until((f) => f.includes("⌥o show all"), "the cut review");
      r.t.mockInput.pressKey("o", { meta: true });
      await r.until((f) => f.includes("⌃y approve"), "the opened setup");
      if (cause === "host closes it") {
        reviews.close("long");
      } else {
        reviews.emit({ type: "connection", state: "reconnecting" });
      }
      const after = await r.until((f) => f.includes("the transcript"), "the transcript back");
      expect(after).not.toContain("/repo/long");
    },
  );

  test("short terminal still renders worktree setup summary so it can be cancelled", async () => {
    const reviews = fakeReviews();
    const r = await rig(100, { height: 11, wrap: reviews.wrap });
    reviews.show("short");
    const shown = await r.until((f) => f.includes("worktree setup"), "short review");
    expect(shown).toContain("⌥o show all");
    r.t.mockInput.pressKey("n", ctrl);
    await r.until((f) => !f.includes("worktree setup"), "cancelled short review");
    expect(reviews.answers).toEqual([watch, { action: "cancel", id: "short" }]);
  });
});

function savedTodos(): Item[] {
  const todos = Array.from({ length: 14 }, (_, i) => ({
    content: `check module ${i}`,
    status: "completed",
  }));
  return [
    { kind: "user", id: "first", text: "first request", at: 1 },
    { ...assistant("earlier reply"), id: "reply1" },
    { kind: "user", id: "next", text: "review these", at: 2 },
    { ...assistant("intermediate message"), id: "mid" },
    { kind: "reasoning", id: "thought", text: "hidden thought", at: 3 },
    { ...claudeTool("plan", "TodoWrite", { todos }), status: "done" },
    { kind: "notice", level: "error", text: "retry required", id: "oops", at: 4 },
    assistant("review finished"),
  ];
}

test("task-list output shows saved todos, both replies and errors, and restores hidden work", async () => {
  const r = await rig(92, { height: 46, items: savedTodos() });
  const input = r.t.mockInput;
  await r.until((f) => f.includes("hidden thought"), "full transcript");
  input.pressKey("/");
  await input.typeText("settings");
  input.pressEnter();
  await r.until((f) => f.includes("agent output mode"), "agent output setting");
  await pickSetting(r, 4, "compact");
  await pickSetting(r, 0, "task-list");
  input.pressEscape();
  const shown = await r.until((f) => f.includes("check module 0"), "the saved plan");
  expect(shown).toMatch(/done +check module 0/u);
  for (const text of [
    "first request",
    "earlier reply",
    "review these",
    "retry required",
    "review finished",
  ])
    expect(shown).toContain(text);
  for (const text of ["intermediate message", "hidden thought", "TodoWrite", "check module 13"])
    expect(shown).not.toContain(text);
  const { x, y } = position(shown, "check module 0");
  for (let i = 0; i < 8; i += 1) await r.t.mockMouse.scroll(x, y, "down");
  await r.until((f) => f.includes("check module 13") && f.includes("review finished"), "last row");
  input.pressKey("/");
  await input.typeText("agent-output default");
  input.pressEnter();
  await r.until(
    (f) => f.includes("intermediate message") && f.includes("hidden thought"),
    "work restored",
  );
  expect(r.patches).toEqual([
    { agentOutput: "compact" },
    { agentOutput: "task-list" },
    { agentOutput: "default" },
  ]);
});

async function startWaitingWorker(r: Rig, sessionId: string) {
  const {
    sessions: [worker],
  } = await r.pan.start({
    agents: [{ profile: "claude" }],
    cwd: r.home,
    text: "PERMIT review",
    parentId: sessionId,
  });
  await r.pan.rename({ id: worker!.id, name: "Parser worker" });
}

test("task-list output updates tasks in place and opens the live worker from its row", async () => {
  const spy = new Spy();
  const create = claudeTool("a", "TaskCreate", { subject: "Audit parser" });
  const second = claudeTool("next", "TaskCreate", { subject: "Report issues" });
  const r = await rig(100, { wrap: spy.wrap, items: [create, second] });
  const parent = await seededSession(r);
  const sessionId = parent.id;
  r.t.mockInput.pressKey("/");
  await r.t.mockInput.typeText("agent-output task-list");
  r.t.mockInput.pressEnter();
  const first = await r.until((f) => /pending +Audit parser/u.test(f), "created task");
  spy.emit({
    type: "item",
    sessionId,
    item: { ...create, status: "done", output: "Task #7 created successfully: Audit parser" },
  });
  spy.emit({
    type: "session",
    session: { ...parent, state: "running", status: "Reading parser.ts" },
  });
  spy.emit({
    type: "item",
    sessionId,
    item: {
      ...claudeTool("b", "TaskUpdate", { taskId: "7", status: "in_progress" }),
      status: "done",
    },
  });
  spy.emit({ type: "item", sessionId, item: assistant("live commentary") });
  const run = await r.until(
    (f) => /running +Audit parser.*Reading parser.ts/u.test(f),
    "running task",
  );
  expect(rowOf(run, "Audit parser")).toBe(rowOf(first, "Audit parser"));
  expect(run).not.toContain("live commentary");
  await startWaitingWorker(r, sessionId);
  const frame = await r.until((f) => /Parser worker.*waiting: Bash/u.test(f), "waiting worker");
  const pos = position(frame, "Parser worker");
  await r.t.mockMouse.click(pos.x + 2, pos.y);
  await r.until((f) => f.includes("⚠ run Bash"), "worker permission");
  r.t.mockInput.pressKey("y", { ctrl: true });
  await r.until((f) => f.includes("claude heard: PERMIT review (allow)"), "worker reply");
});

test("task-list output shows a saved Codex checklist in a small terminal", async () => {
  const thread: Thread = await Bun.file(
    nodePath.join(import.meta.dir, "fixtures/codex-thread.json"),
  ).json();
  thread.turns[0]!.items.push({
    type: "plan",
    id: "proposal",
    text: "# Milestone\n- [x] Inspect code\n- [ ] Verify change",
  });
  const r = await rig(50, { height: 22, items: threadItems(thread) });
  r.t.mockInput.pressKey("/");
  await r.t.mockInput.typeText("agent-output task-list");
  r.t.mockInput.pressEnter();
  const shown = await r.until((f) => f.includes("Inspect code"), "the saved checklist");
  expect(shown).toMatch(/done +Inspect code/u);
  expect(shown).toMatch(/pending +Verify change/u);
});

test("task-list output leaves the transcript scroll position alone through plan updates", async () => {
  const spy = new Spy();
  const user = { kind: "user", text: "new request", id: "u2", at: 3 } as const;
  const r = await rig(92, {
    wrap: spy.wrap,
    items: [
      { kind: "user", id: "u1", text: "old request", at: 1 },
      assistant("a lengthy reply\n\n".repeat(50)),
      user,
    ],
  });
  const session = await seededSession(r);
  const input = r.t.mockInput;
  input.pressKey("/");
  await input.typeText("agent-output task-list");
  input.pressEnter();
  await r.until((f) => f.includes("new request"), "latest prompt");
  input.pressEscape();
  await r.until((f) => statusRow(f).includes("enter write"), "list keys");
  input.pressKey("HOME");
  await r.until((f) => f.includes("old request"), "first prompt");
  spy.emit({
    type: "plan",
    sessionId: session.id,
    itemId: user.id,
    steps: [{ title: "Writing tests", status: "pending" }],
  });
  const updated = await r.until((f) => f.includes("Writing tests"), "plan row");
  expect(updated).toContain("old request");
  expect(updated).not.toContain("new output");
  spy.emit({
    type: "item",
    sessionId: session.id,
    item: { ...user, id: "worker", text: "[pan] worker update:\n\nReport received" },
  });
  spy.emit({
    type: "item",
    sessionId: session.id,
    item: claudeTool("c", "TaskCreate", { subject: "Review" }),
  });
  const working = await r.until((f) => f.includes("Review"), "new task");
  expect(working).toContain("old request");
  expect(working).not.toContain("new output");
});

test("task-list output shows only the latest reply per human request across automatic turns", async () => {
  const r = await rig(106, {
    height: 54,
    items: [
      textItem("user", "Check parser"),
      textItem("assistant", "Started checking"),
      textItem("user", "[pan] worker update:\n\nfirst result"),
      textItem("assistant", "Parser verified"),
      textItem("user", "Check build"),
      textItem("assistant", "Started building"),
      textItem("user", deliveryMessage("build?", [{ profile: "agy", ok: true, text: "advice" }])),
      textItem("assistant", "Building with advice"),
      textItem(
        "user",
        "[pan] Your last response was cut off by a backend error (INVALID_ARGUMENT). Check what already ran and continue from where you left off without repeating completed actions.",
      ),
      textItem("assistant", "Build verified"),
      textItem("assistant", "All checks passed"),
      textItem("user", "/compact"),
      textItem("assistant", "Compaction finished"),
      textItem("user", "[pan] worker update:\n\nempty turn"),
      notice("lost connection", "error"),
    ],
  });
  r.t.mockInput.pressKey("/");
  await r.t.mockInput.typeText("agent-output task-list");
  r.t.mockInput.pressEnter();
  const shown = await r.until((f) => f.includes("done    codex"), "agent list");
  expect(shown).toContain("Check parser");
  expect(shown).toContain("Parser verified");
  expect(shown).toContain("Check build");
  expect(shown).toContain("Build verified");
  expect(shown).toContain("All checks passed");
  expect(shown).toContain("lost connection");
  expect(shown).not.toMatch(/Started checking|Started building|advice|\[pan\]|compact/iu);
});

test("task-list output counts failed tools on the plan without adding output or unread alerts", async () => {
  const spy = new Spy();
  const r = await rig(104, {
    wrap: spy.wrap,
    items: [
      textItem("user", "Review"),
      textItem("assistant", "a long reply\n\n".repeat(55)),
      { ...textItem("user", "Test"), plan: [{ title: "Check code", status: "running" }] },
    ],
  });
  const session = await seededSession(r);
  const sessionId = session.id;
  r.t.mockInput.pressKey("/");
  await r.t.mockInput.typeText("agent-output task-list");
  r.t.mockInput.pressEnter();
  await r.until((f) => f.includes("Check code"), "plan");
  r.t.mockInput.pressEscape();
  await r.until((f) => statusRow(f).includes("enter write"), "list keys");
  r.t.mockInput.pressKey("HOME");
  await r.until((f) => f.includes("Review"), "first prompt");
  spy.emit({
    type: "item",
    sessionId,
    item: textItem("user", "[pan] worker update:\n\ntry again"),
  });
  for (const id of ["a", "b", "c"]) {
    const item = claudeTool(id, "Bash", { command: "grep needle" });
    spy.emit({ type: "item", sessionId, item: { ...item, status: "failed", output: "no hits" } });
  }
  spy.emit({ type: "turn", sessionId, phase: "ended", error: null });
  const shown = await r.until((f) => f.includes("3 failed"), "plan failure count");
  expect(shown).toContain("Review");
  expect(shown).not.toContain("new output");
  spy.emit({ type: "item", sessionId, item: textItem("user", "[pan] worker update:\n\nready") });
  spy.emit({ type: "item", sessionId, item: textItem("assistant", "Verified") });
  spy.emit({ type: "turn", sessionId, phase: "ended", error: null });
  await r.until((f) => f.includes("new output"), "replacement reply alert");
  r.t.mockInput.pressKey("END");
  const latest = await r.until((f) => f.includes("Verified"), "replacement reply");
  expect(latest).not.toContain("no hits");
});

async function cycleOutput(r: Rig, mode: string) {
  r.t.mockInput.pressKey("/");
  await r.t.mockInput.typeText("agent-output");
  r.t.mockInput.pressEnter();
  return r.until((f) => f.includes(`agent output mode · ${mode}`), mode);
}

test("agent output cycles, keeps normal work in compact and switches the next reply style", async () => {
  const r = await rig(104, { height: 54, items: WORK });
  await r.until((f) => f.includes("err-3"), "default failure preview");
  const compact = await cycleOutput(r, "compact");
  expect(compact).toContain("Second idea");
  expect(compact).toContain("err-3");
  const first = "FAST please review the parser and check all its edge cases";
  await r.t.mockInput.typeText(first);
  r.t.mockInput.pressEnter();
  const response = await r.until((f) => f.includes("codex heard"), "compact response");
  expect(r.world.sent.at(-1)?.text).toContain("ISO 24495-1:2023");
  expect(response).not.toMatch(/24495|pan-bridge/u);
  const tasks = await cycleOutput(r, "task-list");
  expect(tasks).not.toContain("err-3");
  await r.t.mockInput.typeText("FAST explain the changes to the parser in more detail");
  r.t.mockInput.pressEnter();
  await r.until((f) => f.includes("codex heard: FAST explain"), "normal response");
  expect(r.world.sent.at(-1)?.text).toContain("Stop applying");
  const normal = await cycleOutput(r, "default");
  expect(normal).toContain("err-3");
  expect(normal).not.toContain("Stop applying");
  expect(r.patches).toEqual([
    { agentOutput: "compact" },
    { agentOutput: "task-list" },
    { agentOutput: "default" },
  ]);
});

test("task-list keeps a finished answer before trailing bookkeeping", async () => {
  const r = await rig(100, {
    items: [
      textItem("user", "Which file?"),
      textItem("assistant", "The file is parser.ts"),
      textItem("reasoning", "Mark the task done"),
      claudeTool("done", "TaskUpdate", { taskId: "7", status: "completed" }),
    ],
  });
  await cycleOutput(r, "compact");
  const frame = await cycleOutput(r, "task-list");
  expect(frame).toContain("The file is parser.ts");
  expect(frame).not.toContain("Mark the task done");
});

test("task-list shows the explanation while waiting for permission", async () => {
  const spy = new Spy();
  const r = await rig(100, { wrap: spy.wrap, items: [textItem("user", "Deploy")] });
  const session = await seededSession(r);
  await cycleOutput(r, "compact");
  await cycleOutput(r, "task-list");
  spy.emit({
    type: "item",
    sessionId: session.id,
    item: { ...textItem("assistant", "This replaces staging"), commentary: true },
  });
  spy.emit({
    type: "item",
    sessionId: session.id,
    item: claudeTool("publish", "Bash", { command: "deploy" }),
  });
  spy.emit({
    type: "session",
    session: { ...session, state: "waiting", status: "waiting: deploy" },
  });
  const frame = await r.until((f) => f.includes("waiting: deploy"), "waiting");
  expect(frame).toContain("This replaces staging");
});

test("task-list respects steers within a saved Codex turn", async () => {
  const thread: Thread = await Bun.file(
    nodePath.join(import.meta.dir, "fixtures/codex-thread.json"),
  ).json();
  const turn = thread.turns[0]!;
  const user = turn.items.find((i) => i.type === "userMessage")!;
  const answer = turn.items.find((i) => i.type === "agentMessage")!;
  turn.items = [
    user,
    { ...answer, text: "Let me check the files first" },
    {
      ...user,
      id: "steer",
      content: [{ type: "text", text: "Focus on config", text_elements: [] }],
    },
    { ...answer, id: "final", text: "Config fixed" },
  ];
  const r = await rig(100, { items: threadItems(thread) });
  await cycleOutput(r, "compact");
  const frame = await cycleOutput(r, "task-list");
  expect(frame).toContain("Focus on config");
  expect(frame).toContain("Config fixed");
  expect(frame).not.toContain("Let me check the files first");
});
