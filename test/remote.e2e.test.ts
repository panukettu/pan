import { afterAll, afterEach, beforeAll, expect, mock, test } from "bun:test";
import { existsSync } from "node:fs";
import path from "node:path";

import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";

import { Pan } from "../src/core/pan.ts";
import * as remote from "../src/native/remote.ts";
import { COMPOSER_STYLES } from "../src/shared/modes.ts";
import { type Terminal, TuiApp } from "../src/tui/app.ts";
import type { TuiInit } from "../src/tui/state.ts";
import type { PanClient } from "../src/types.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";
import {
  ALIAS,
  calls,
  eventually,
  forwards,
  type Machine,
  machine,
  net,
  noSshSurvives,
  setNetwork,
  setupSsh,
  sshPath,
  stopMachines,
} from "./two-machines.ts";

const PRIVATE_SSH = ["ControlMaster=no", "ControlPath=none", "ControlPersist=no"];
const LAYOUT = { composerStyle: "classic", panLocation: "left" } as const;
/** what the laptop's config.json says about the host's settings: never what a remote TUI shows */
const LAPTOP_CONFIG = {
  ...LAYOUT,
  permissions: "full",
  worktree: "worktree",
  worktreeCleanup: { release: false, archive: false },
  listRefreshMs: 60_000,
  panchestrator: { profile: "codex", maxAgents: 2, worktree: "none" },
};

interface Opened {
  t: TestRendererSetup;
  client: PanClient;
  init: TuiInit;
}

interface Tui extends Opened {
  /** settles when the TUI has quit and `pan --host` closed its client */
  done: Promise<void>;
  frame: () => Promise<string>;
  until: (check: (frame: string) => boolean, what: string, ms?: number) => Promise<string>;
}

let laptopHome = "";
let savedPanHome: string | undefined;
let main: (argv: string[]) => Promise<void>;
let opening: ((opened: Opened) => void) | null = null;
const frames: string[] = [];
const errors: string[] = [];
const tuis: Tui[] = [];

const realConnectRemote = remote.connectRemote;
const terminal: Terminal = {
  bell: () => {},
  title: () => {},
  status: () => {},
  beside: null,
  openLink: async () => {},
  clipboardImage: async () => Promise.resolve(null),
};

/** `pan --host` itself; only the ssh executable and the TUI's terminal are the test's. */
mock.module("../src/native/remote.ts", () => ({
  ...remote,
  connectRemote: async (alias: string, ops: Partial<remote.RemoteOps> = {}) =>
    realConnectRemote(alias, { ssh: sshPath(), ...ops }),
}));
mock.module("../src/tui/app.ts", () => ({
  TuiApp,
  runTui: async (client: PanClient, init: TuiInit) => {
    const t = await createTestRenderer({ width: 140, height: 40, exitOnCtrlC: false });
    const run = new TuiApp(client, t.renderer, init, terminal).run();
    opening?.({ t, client, init });
    await run;
  },
}));

/** `pan --host ALIAS` with a test renderer for its terminal. */
async function launch(alias = ALIAS): Promise<Tui> {
  const ready = new Promise<Opened>((resolve) => {
    opening = resolve;
  });
  const done = main(["--host", alias]);
  let opened: Opened | void;
  try {
    opened = await Promise.race([ready, done]);
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
    throw error;
  } finally {
    opening = null;
  }
  if (!opened) throw new Error("pan --host returned without a TUI");
  const { t } = opened;
  const frame = async () => {
    await Bun.sleep(40);
    await t.renderOnce();
    const text = t.captureCharFrame();
    frames.push(text);
    return text;
  };
  const until = async (check: (f: string) => boolean, what: string, ms = 5000) => {
    const deadline = Date.now() + ms;
    let last = "";
    while (Date.now() < deadline) {
      last = await frame();
      if (check(last)) return last;
    }
    throw new Error(`timed out waiting for ${what}:\n${last}`);
  };
  const tui: Tui = { ...opened, done, frame, until };
  tuis.push(tui);
  await until((f) => f.includes(`${alias} · connected`), "the connected host");
  return tui;
}

function composerRow(frame: string) {
  const row = frame.split("\n").findLast((line) => /│[›◈] /u.test(line));
  return row?.slice(row.indexOf("│")) ?? "";
}

async function submit(tui: Tui, text: string) {
  await tui.t.mockInput.typeText(text);
  await tui.until((f) => composerRow(f).includes(text), `"${text}" typed`);
  tui.t.mockInput.pressEnter();
}

async function clearComposer(tui: Tui, text: string) {
  tui.t.mockInput.pressKey("a", { meta: true });
  tui.t.mockInput.pressBackspace();
  await tui.until((f) => !composerRow(f).includes(text), `"${text}" cleared`);
}

/** esc to the list, then q: the TUI quits and `pan --host` closes its client and forward. */
async function quit(tui: Tui) {
  tui.t.mockInput.pressEscape();
  await tui.until((f) => f.split("\n").filter(Boolean).at(-1)!.includes("enter write"), "the list");
  tui.t.mockInput.pressKey("q");
  await tui.done;
  tuis.splice(tuis.indexOf(tui), 1);
}

/** `/new codex TEXT` from the composer, in the folder the TUI shows; resolves with the session the host started. */
async function startSession(tui: Tui, host: Machine, text: string) {
  const before = new Set((await host.pan.sessions()).map((s) => s.id));
  await submit(tui, `/new codex ${text}`);
  let id = "";
  await eventually(async () => {
    id = (await host.pan.sessions()).find((s) => !before.has(s.id))?.id ?? "";
    return id !== "";
  }, "the new session");
  return id;
}

/** A separate local pan host keeps its session running through every test. */
const local = { pan: null as Pan | null, home: "", dir: "", id: "", world: fakeDrivers().world };

async function localUntouched() {
  const pan = local.pan!;
  const sessions = await pan.sessions();
  expect(sessions.map((s) => s.id)).toEqual([local.id]);
  expect(local.world.opened.map((o) => o.cwd)).toEqual([local.dir]);
  expect(local.world.sent.map((s) => s.text)).toEqual(["local work FAST"]);
  expect(existsSync(path.join(laptopHome, "daemon.json"))).toBe(false);
}

function noSecrets() {
  const seen = JSON.stringify({ frames, errors, calls: calls().map((c) => c.args) });
  for (const secret of net.secrets) expect(seen).not.toContain(secret);
  expect(calls().some((call) => call.leaked)).toBe(false);
}

beforeAll(async () => {
  await setupSsh();
  laptopHome = tempHome();
  await Bun.write(path.join(laptopHome, "config.json"), JSON.stringify(LAPTOP_CONFIG));
  savedPanHome = process.env["PAN_HOME"];
  process.env["PAN_HOME"] = laptopHome;
  ({ main } = await import("../src/cli/commands.ts"));
  const { world, drivers } = fakeDrivers();
  local.world = world;
  local.home = tempHome();
  local.dir = tempHome();
  local.pan = new Pan({ config: testConfig(local.home, { bridge: false }), drivers });
  const { sessions } = await local.pan.start({
    agents: [{ profile: "codex" }],
    cwd: local.dir,
    text: "local work FAST",
  });
  local.id = sessions[0]!.id;
});

afterEach(async () => {
  for (const tui of tuis.splice(0)) {
    tui.t.renderer.destroy();
    tui.client.close();
  }
  await stopMachines();
});

afterAll(async () => {
  await local.pan?.dispose();
  if (savedPanHome === undefined) delete process.env["PAN_HOME"];
  else process.env["PAN_HOME"] = savedPanHome;
});

test("choose the right machine: the alias, the host's branch, a session in the home checkout only", async () => {
  const home = await machine();
  const tui = await launch();
  await tui.until((f) => f.includes(`${ALIAS} · ~`), "the remote home");
  tui.t.mockInput.pressTab();
  await submit(tui, "/cd projects/app");
  await tui.until((f) => f.includes(`${ALIAS} · ~/projects/app@remote-main`), "the remote branch");
  const id = await startSession(tui, home, "TOUCH made.txt");
  await tui.until((f) => f.includes("codex heard: TOUCH made.txt"), "the reply");
  expect((await home.pan.detail(id)).session.cwd).toBe(home.checkout);
  expect(home.agents.world.opened.map((o) => o.cwd)).toEqual([home.checkout]);
  expect(existsSync(path.join(home.checkout, "made.txt"))).toBe(true);
  expect(existsSync(path.join(local.dir, "made.txt"))).toBe(false);
  expect(existsSync(path.join(process.cwd(), "made.txt"))).toBe(false);
  await localUntouched();
  await quit(tui);
  await noSshSurvives();
}, 30_000);

/** esc alone: a key pressed right after it would read as opt+key. */
async function toList(tui: Tui) {
  tui.t.mockInput.pressEscape();
  await tui.until((f) => f.split("\n").filter(Boolean).at(-1)!.includes("enter write"), "the list");
}

test("leave and rejoin: the same session, its output and its waiting prompt", async () => {
  const home = await machine();
  const first = await launch();
  first.t.mockInput.pressTab();
  const id = await startSession(first, home, "PERMIT long task");
  await first.until((f) => f.includes("⚠ run"), "the approval");
  await quit(first);
  await noSshSurvives();
  const [prompt] = await home.pan.pending();
  expect(prompt?.sessionId).toBe(id);
  const again = await launch();
  await again.until(
    (f) => f.includes("⚠ run") && f.includes("PERMIT long task"),
    "the session and its prompt",
  );
  expect((await again.client.sessions()).map((s) => s.id)).toEqual([id]);
  expect(await again.client.pending()).toEqual([prompt!]);
  again.t.mockInput.pressKey("y", { ctrl: true });
  await again.until((f) => f.includes("codex heard: PERMIT long task (allow)"), "the turn ending");
  expect(home.agents.answers).toEqual(["allow"]);
  await localUntouched();
  await quit(again);
  await noSshSurvives();
}, 30_000);

test("recover from a drop: delivery unknown keeps the draft, sends wait for the host, nothing goes twice", async () => {
  const home = await machine();
  const tui = await launch();
  tui.t.mockInput.pressTab();
  await startSession(tui, home, "warm up");
  await tui.until((f) => f.includes("codex heard: warm up"), "the first reply");
  const link = forwards().at(-1)!;
  process.kill(link.pid, "SIGUSR1");
  await submit(tui, "deploy now");
  const sent = () => home.agents.world.sent.map((s) => s.text);
  await eventually(() => sent().includes("deploy now"), "the host to get the prompt");
  await setNetwork({ down: true });
  process.kill(link.pid, "SIGKILL");
  let frame = await tui.until((f) => f.includes("Delivery unknown"), "delivery unknown");
  expect(composerRow(frame)).toContain("deploy now");
  await tui.until((f) => f.includes(`${ALIAS} · reconnecting`), "reconnecting");
  tui.t.mockInput.pressEnter();
  frame = await tui.until((f) => f.includes(`${ALIAS} is reconnecting…`), "the blocked send");
  expect(composerRow(frame)).toContain("deploy now");
  await setNetwork({ down: false });
  frame = await tui.until(
    (f) => f.includes(`${ALIAS} · connected`) && f.includes("codex heard: deploy now"),
    "the transcript catching up",
    10_000,
  );
  expect(composerRow(frame)).toContain("deploy now");
  expect(sent()).toEqual(["warm up", "deploy now"]);
  await localUntouched();
  await quit(tui);
  await noSshSurvives();
}, 30_000);

test("restart the host: a new port and token refresh everything; another protocol disconnects", async () => {
  const home = await machine();
  const tui = await launch();
  tui.t.mockInput.pressTab();
  const id = await startSession(tui, home, "PERMIT lost turn");
  await tui.until((f) => f.includes("⚠ run"), "the approval");
  const { port, token } = home;
  await home.stop();
  await tui.until((f) => f.includes(`${ALIAS} · reconnecting`), "reconnecting");
  await home.start();
  const frame = await tui.until(
    (f) => f.includes(`${ALIAS} · connected`) && !f.includes("⚠ run"),
    "the refreshed host",
    10_000,
  );
  expect(frame).toMatch(/PERMIT lost turn.*\n(.*\n)*.*saved ─╮/u);
  expect(home.port).not.toBe(port);
  expect(home.token).not.toBe(token);
  expect(forwards().at(-1)!.args.at(-3)).toEndWith(`:${home.port}`);
  expect(await home.pan.pending()).toEqual([]);
  expect(await tui.client.sessions()).toMatchObject([{ id, attached: false }]);
  await home.stop();
  await home.start(99);
  const gone = await tui.until(
    (f) => f.includes(`✗ ${ALIAS} · disconnected`),
    "the protocol mismatch",
    10_000,
  );
  expect(gone).toContain(`remote pan: incompatible protocol`);
  expect(gone).not.toContain("pan kill");
  await submit(tui, "still there?");
  expect(composerRow(await tui.frame())).toContain("still there?");
  expect(home.agents.world.sent.map((s) => s.text)).toEqual(["PERMIT lost turn"]);
  await localUntouched();
  await quit(tui);
  await noSshSurvives();
}, 30_000);

test("race an approval: the provider hears one answer, both clients clear it, the late one is told", async () => {
  const home = await machine();
  const a = await launch();
  const b = await launch();
  a.t.mockInput.pressTab();
  await startSession(a, home, "PERMIT race");
  await toList(a);
  b.t.mockInput.pressKey("w");
  await Promise.all(
    [a, b].map(async (tui) => tui.until((f) => f.includes("⚠ run"), "the approval")),
  );
  a.t.mockInput.pressKey("y", { ctrl: true });
  b.t.mockInput.pressKey("y", { ctrl: true });
  const settled = (f: string) =>
    f.includes("codex heard: PERMIT race (allow)") && !f.includes("⚠ run");
  await Promise.all([a, b].map(async (tui) => tui.until(settled, "the answered prompt")));
  const late = await Promise.any(
    [a, b].map(async (tui) => tui.until((f) => f.includes("prompt already handled"), "stale")),
  );
  expect(settled(late)).toBe(true);
  expect(home.agents.answers).toEqual(["allow"]);
  await localUntouched();
  await quit(a);
  await quit(b);
  await noSshSurvives();
}, 30_000);

test("fail safely: unknown host, another protocol and a missing project start nothing local and leak nothing", async () => {
  const home = await machine();
  await machine("old-mac", 99);
  await expect(launch("nowhere")).rejects.toThrow("nowhere: Could not resolve hostname");
  await expect(launch("old-mac")).rejects.toThrow(`old-mac: remote pan: incompatible protocol`);
  const tui = await launch();
  tui.t.mockInput.pressTab();
  await submit(tui, "/cd projects/app");
  await tui.until((f) => f.includes(`${ALIAS} · ~/projects/app@remote-main`), "the project");
  await submit(tui, "/cd missing");
  const frame = await tui.until((f) => f.includes("no such directory: missing"), "missing");
  expect(frame).toContain(`${ALIAS} · ~/projects/app@remote-main`);
  await clearComposer(tui, "/cd missing");
  await quit(tui);
  expect(home.agents.world.opened).toEqual([]);
  await localUntouched();
  noSecrets();
  for (const call of calls()) expect(call.args).toEqual(expect.arrayContaining(PRIVATE_SSH));
  await noSshSurvives();
}, 30_000);

test("keep settings apart: layout goes to the laptop, host defaults come from the host and stay read-only", async () => {
  const home = await machine();
  const config = Bun.file(path.join(laptopHome, "config.json"));
  const before = await config.json();
  const tui = await launch();
  tui.t.resize(140, 44);
  tui.t.mockInput.pressKey("/");
  await tui.t.mockInput.typeText("settings");
  tui.t.mockInput.pressEnter();
  const panel = await tui.until((f) => f.includes("panchestrator worker worktrees"), "the panel");
  expect(panel).toContain(`read-only on ${ALIAS}`);
  expect(panel).toMatch(/new worktrees +none/u);
  expect(panel).toMatch(/delete clean worktrees on release +true/u);
  expect(panel).toMatch(/permissions +ask/u);
  expect(panel).toMatch(/panchestrator max agents +7/u);
  expect(panel).toMatch(/panchestrator worker worktrees +none/u);
  for (let i = 0; i < 6; i++) tui.t.mockInput.pressArrow("down");
  tui.t.mockInput.pressArrow("right");
  await tui.until((f) => f.includes(`host setting is read-only on ${ALIAS}`), "read-only");
  const layout = {
    composerStyle: COMPOSER_STYLES[1]!,
    panLocation: "right",
    listRefreshMs: 0,
    assistantBorder: false,
    agentOutput: "compact",
    midTurn: "steer",
  };
  tui.t.mockInput.pressArrow("up");
  tui.t.mockInput.pressArrow("right");
  await tui.until((f) => f.includes(`‹ ${layout.midTurn} ›`), "steer during a turn");
  tui.t.mockInput.pressArrow("up");
  tui.t.mockInput.pressArrow("right");
  await tui.until((f) => f.includes(`‹ ${layout.agentOutput} ›`), "compact output");
  tui.t.mockInput.pressArrow("up");
  tui.t.mockInput.pressArrow("right");
  await tui.until((f) => f.includes(`‹ ${layout.assistantBorder} ›`), "the reply bar off");
  tui.t.mockInput.pressArrow("up");
  tui.t.mockInput.pressArrow("right");
  await tui.until((f) => f.includes(`‹ ${layout.listRefreshMs} ›`), "the list's refresh");
  tui.t.mockInput.pressArrow("up");
  tui.t.mockInput.pressArrow("right");
  await tui.until((f) => f.includes(`‹ ${layout.panLocation} ›`), "the mascot moved");
  tui.t.mockInput.pressArrow("up");
  tui.t.mockInput.pressArrow("right");
  await tui.until((f) => f.includes(`‹ ${layout.composerStyle} ›`), "the composer restyled");
  await eventually(async () => {
    const { composerStyle, panLocation } = await config.json();
    return composerStyle === layout.composerStyle && panLocation === layout.panLocation;
  }, "the layout saved");
  const { $schema: _, ...after } = await config.json();
  expect(after).toEqual({ ...before, ...layout });
  expect(home.pan.config).toMatchObject({
    worktree: "none",
    worktreeCleanup: { release: true, archive: false },
    permissions: "ask",
  });
  await quit(tui);
  await noSshSurvives();
}, 30_000);
