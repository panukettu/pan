import { afterAll, afterEach, beforeAll, expect, mock, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";

import { removeDaemonInfo, writeDaemonInfo } from "../src/cli/daemon.ts";
import { Pan } from "../src/core/pan.ts";
import * as remote from "../src/native/remote.ts";
import { serve } from "../src/server/server.ts";
import { COMPOSER_STYLES } from "../src/shared/modes.ts";
import { HOST_PROTOCOL } from "../src/shared/version.ts";
import { type Terminal, TuiApp } from "../src/tui/app.ts";
import type { TuiInit } from "../src/tui/state.ts";
import type { Driver, PanClient, ProviderId } from "../src/types.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";

const ALIAS = "home-macbook";
const REMOTE_USER = "remote-user";
const ROOT = path.join(import.meta.dir, "..");
const PRIVATE_SSH = ["ControlMaster=no", "ControlPath=none", "ControlPersist=no"];
const LAYOUT = { composerStyle: "classic", panLocation: "left" } as const;
/** what the laptop's config.json says about the host's settings: never what a remote TUI shows */
const LAPTOP_CONFIG = {
  ...LAYOUT,
  permissions: "full",
  worktree: "worktree",
  worktreeCleanup: "keep",
  listRefreshMs: 60_000,
  panchestrator: { profile: "codex", maxAgents: 2, worktree: "none" },
};

/**
 * Stands in for the system ssh: an unknown alias does not resolve, `down` refuses connections, a command runs in
 * `/bin/sh` under the alias's home (so `pan discover` is the real CLI), and `-N -L` forwards TCP in its own process
 * until killed; SIGUSR1 swallows the host's replies, as a dying link does. Without `ControlPath=none` it leaves a
 * persistent master behind, as `ControlPersist yes` in ssh_config would.
 */
const SSH = `#!${process.execPath}
import { appendFileSync, readFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
const args = Bun.argv.slice(2);
const dir = import.meta.dir;
const net = JSON.parse(readFileSync(dir + "/network.json", "utf8"));
const leaked = Object.values(process.env).some((value) => net.secrets.some((s) => value.includes(s)));
appendFileSync(dir + "/calls", JSON.stringify({ pid: process.pid, args, leaked }) + "\\n");
const alias = args[args.indexOf("--") + 1];
const home = net.hosts[alias];
if (!home) {
  process.stderr.write("ssh: Could not resolve hostname " + alias + ": nodename nor servname provided\\n");
  process.exit(255);
}
if (net.down) {
  process.stderr.write("ssh: connect to host " + alias + " port 22: Connection refused\\n");
  process.exit(255);
}
if (!args.includes("ControlPath=none")) {
  const master = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "ignore", "ignore"] });
  master.unref();
  appendFileSync(dir + "/masters", master.pid + "\\n");
}
if (!args.includes("-N")) {
  const sh = Bun.spawn(["/bin/sh", "-c", args.at(-1)], {
    cwd: home,
    env: { HOME: home, PATH: "/usr/bin:/bin" },
    stdio: ["ignore", "inherit", "inherit"],
  });
  process.exit(await sh.exited);
}
let frozen = false;
process.on("SIGUSR1", () => { frozen = true; });
const [local, port, remote, target] = args[args.indexOf("-L") + 1].split(":");
createServer((socket) => {
  const upstream = createConnection(Number(target), remote);
  socket.on("error", () => upstream.destroy());
  socket.on("close", () => upstream.destroy());
  upstream.on("error", () => socket.destroy());
  upstream.on("close", () => socket.destroy());
  socket.pipe(upstream);
  upstream.on("data", (data) => { if (!frozen) socket.write(data); });
}).listen(Number(port), local);
`;

interface Network {
  hosts: Record<string, string>;
  down: boolean;
  secrets: string[];
}

interface Call {
  pid: number;
  args: string[];
  leaked: boolean;
}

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

const net: Network = { hosts: {}, down: false, secrets: [] };
let sshDir = "";
let laptopHome = "";
let savedPanHome: string | undefined;
let main: (argv: string[]) => Promise<void>;
let opening: ((opened: Opened) => void) | null = null;
const frames: string[] = [];
const errors: string[] = [];
const machines: Machine[] = [];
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
  connectRemote: async (alias: string) =>
    realConnectRemote(alias, { ssh: path.join(sshDir, "ssh") }),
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

/** An agent that writes `TOUCH name` as a file in its folder and counts the answers it accepts. */
function agentDrivers() {
  const { world, drivers } = fakeDrivers();
  const answers: string[] = [];
  const wrap = (driver: Driver): Driver => ({
    ...driver,
    open: async (opts, sink) => {
      const handle = await driver.open(opts, sink);
      const send = handle.send.bind(handle);
      const answer = handle.answer.bind(handle);
      handle.send = async (input) => {
        const file = /TOUCH (?<name>\S+)/u.exec(input.text)?.groups?.["name"];
        if (file) await Bun.write(path.join(opts.cwd, file), "made by the agent\n");
        await send(input);
      };
      handle.answer = async (promptId, optionId, text) => {
        await answer(promptId, optionId, text);
        answers.push(optionId);
      };
      return handle;
    },
  });
  const wrapped = Object.fromEntries(
    Object.entries(drivers).map(([id, driver]) => [id, wrap(driver)]),
  ) as Record<ProviderId, Driver>;
  return { world, drivers: wrapped, answers };
}

async function git(cwd: string, ...args: string[]) {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "ignore", stderr: "pipe" });
  if ((await proc.exited) !== 0) throw new Error(await new Response(proc.stderr).text());
}

/** The home Mac: its own $HOME with pan on PATH, a project only it has, and a pan host it can restart. */
class Machine {
  readonly home = tempHome();
  readonly panHome = path.join(this.home, ".pan");
  readonly checkout = path.join(this.home, "projects", "app");
  readonly agents = agentDrivers();
  pan!: Pan;
  token = "";
  port = 0;
  private stopServer: () => Promise<void> = async () => {};

  constructor(readonly alias: string) {
    machines.push(this);
    net.hosts[alias] = this.home;
  }

  async setup() {
    const bin = path.join(this.panHome, "bin", "pan");
    mkdirSync(path.dirname(bin), { recursive: true });
    await Bun.write(bin, `#!/bin/sh\nexec "${process.execPath}" "${ROOT}/src/cli/cli.ts" "$@"\n`);
    chmodSync(bin, 0o755);
    mkdirSync(this.checkout, { recursive: true });
    await git(this.checkout, "init", "-q", "-b", "remote-main");
    await Bun.write(path.join(this.checkout, "README"), "home only\n");
    await git(this.checkout, "add", ".");
    await git(this.checkout, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
    return this;
  }

  /** A fresh daemon: new port, new token, the same sessions on disk. */
  async start(protocol = HOST_PROTOCOL) {
    const config = testConfig(this.panHome, {
      bridge: false,
      permissions: "ask",
      worktree: "none",
      worktreeCleanup: "delete",
      panchestrator: { profile: "claude", maxAgents: 7, worktree: "none" },
    });
    const pan = new Pan({ config, drivers: this.agents.drivers });
    const info = pan.hostInfo.bind(pan);
    // The test process is both machines; the host reports its own account.
    pan.hostInfo = async () => ({
      ...(await info()),
      protocol,
      homeDir: this.home,
      username: REMOTE_USER,
    });
    this.token = crypto.randomUUID();
    await setNetwork({ secrets: [...net.secrets, this.token] });
    const server = serve(pan, 0, { token: this.token });
    this.port = server.port ?? 0;
    writeDaemonInfo({ port: this.port, pid: process.pid, token: this.token, home: this.panHome });
    this.pan = pan;
    this.stopServer = async () => {
      await server.stop(true);
      await pan.dispose();
      await removeDaemonInfo(this.panHome);
    };
  }

  async stop() {
    const stop = this.stopServer;
    this.stopServer = async () => {};
    await stop();
  }
}

async function machine(alias = ALIAS, protocol = HOST_PROTOCOL) {
  const m = await new Machine(alias).setup();
  await m.start(protocol);
  return m;
}

async function setNetwork(patch: Partial<Network>) {
  Object.assign(net, patch);
  await Bun.write(path.join(sshDir, "network.json"), JSON.stringify(net));
}

function calls(): Call[] {
  const log = path.join(sshDir, "calls");
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Call);
}

function forwards() {
  return calls().filter((call) => call.args.includes("-N"));
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function eventually(check: () => boolean | Promise<boolean>, what: string, ms = 5000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await Bun.sleep(20);
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Every ssh this run started has exited: discovery, forwards, and any master a shared connection left. */
async function noSshSurvives() {
  const masters = path.join(sshDir, "masters");
  expect(existsSync(masters) ? readFileSync(masters, "utf8") : "").toBe("");
  await eventually(() => calls().every((call) => !alive(call.pid)), "every ssh to exit");
}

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
  sshDir = tempHome();
  await Bun.write(path.join(sshDir, "ssh"), SSH);
  chmodSync(path.join(sshDir, "ssh"), 0o700);
  await setNetwork({});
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
  for (const m of machines.splice(0)) await m.stop();
  net.hosts = {};
  net.down = false;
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
  const panel = await tui.until((f) => f.includes("panchestrator.worktree"), "the panel");
  expect(panel).toContain(`read-only on ${ALIAS}`);
  expect(panel).toMatch(/worktree +none/u);
  expect(panel).toMatch(/worktreeCleanup +delete/u);
  expect(panel).toMatch(/permissions +ask/u);
  expect(panel).toMatch(/panchestrator\.maxAgents +7/u);
  expect(panel).toMatch(/panchestrator\.worktree +none/u);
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
    worktreeCleanup: "delete",
    permissions: "ask",
  });
  await quit(tui);
  await noSshSurvives();
}, 30_000);
