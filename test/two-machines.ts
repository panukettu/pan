import { expect } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { removeDaemonInfo, writeDaemonInfo } from "../src/cli/daemon.ts";
import { Pan } from "../src/core/pan.ts";
import { mcpHttpHandler } from "../src/mcp/server.ts";
import { createPeers } from "../src/native/peers.ts";
import { serve } from "../src/server/server.ts";
import { HOST_PROTOCOL } from "../src/shared/version.ts";
import type { Config, Driver, Peers, ProviderId } from "../src/types.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";

export const ALIAS = "home-macbook";
const REMOTE_USER = "remote-user";
const ROOT = path.join(import.meta.dir, "..");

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

export const net: Network = { hosts: {}, down: false, secrets: [] };
let sshDir = "";
const machines: Machine[] = [];

export function sshPath() {
  return path.join(sshDir, "ssh");
}

export async function setupSsh() {
  sshDir = tempHome();
  await Bun.write(sshPath(), SSH);
  chmodSync(sshPath(), 0o700);
  await setNetwork({});
}

export async function stopMachines() {
  for (const m of machines.splice(0)) await m.stop();
  net.hosts = {};
  net.down = false;
}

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
export class Machine {
  readonly home = tempHome();
  readonly panHome = path.join(this.home, ".pan");
  readonly checkout = path.join(this.home, "projects", "app");
  readonly agents = agentDrivers();
  pan!: Pan;
  token = "";
  port = 0;
  private stopServer: () => Promise<void> = async () => {};
  private readonly links: Peers[] = [];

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
      worktreeCleanup: { release: true, archive: false },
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

  /** Lets the sessions here use the pan of another machine. */
  reach(alias: string) {
    const peers = createPeers([alias], this.pan, { ssh: sshPath() });
    this.links.push(peers);
    return peers;
  }

  async stop() {
    const stop = this.stopServer;
    this.stopServer = async () => {};
    for (const peers of this.links.splice(0)) peers.dispose();
    await stop();
  }
}

export async function machine(alias = ALIAS, protocol = HOST_PROTOCOL) {
  const m = await new Machine(alias).setup();
  await m.start(protocol);
  return m;
}

export async function setNetwork(patch: Partial<Network>) {
  Object.assign(net, patch);
  await Bun.write(path.join(sshDir, "network.json"), JSON.stringify(net));
}

export function calls(): Call[] {
  const log = path.join(sshDir, "calls");
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Call);
}

export function forwards() {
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

export async function eventually(check: () => boolean | Promise<boolean>, what: string, ms = 5000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await Bun.sleep(20);
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Every ssh this run started has exited: discovery, forwards, and any master a shared connection left. */
export async function noSshSurvives() {
  const masters = path.join(sshDir, "masters");
  expect(existsSync(masters) ? readFileSync(masters, "utf8") : "").toBe("");
  await eventually(() => calls().every((call) => !alive(call.pid)), "every ssh to exit");
}

const laptops: Laptop[] = [];

/** The pan here: its sessions have MCP tokens, and its peers dial through the fake ssh. */
export class Laptop {
  readonly world;
  readonly pan: Pan;
  readonly peers: Peers;

  constructor(extra: Partial<Config> = {}) {
    const { world, drivers } = fakeDrivers();
    this.world = world;
    this.pan = new Pan({
      config: testConfig(tempHome(), { remoteHosts: [ALIAS], ...extra }),
      drivers,
      bridge: (token) => ({ url: "", headers: { token }, instructions: "" }),
    });
    this.pan.subscribe((event) => {
      // A quoted PERMIT in an update makes the fake parent ask too.
      if (
        event.type === "prompt" &&
        this.received(event.prompt.sessionId).at(-1)?.startsWith("[")
      ) {
        void this.pan.answer({
          sessionId: event.prompt.sessionId,
          promptId: event.prompt.id,
          optionId: "allow",
        });
      }
    });
    this.peers = createPeers([ALIAS], this.pan, { ssh: sshPath() });
    laptops.push(this);
  }

  async session(text = "FAST parent", parentId?: string) {
    const { sessions } = await this.pan.start({
      agents: [{ profile: "claude" }],
      cwd: "/work",
      text,
      ...(parentId ? { parentId } : {}),
    });
    return { id: sessions[0]!.id, self: `bridge:${this.lastToken()}` };
  }

  lastToken() {
    return this.world.opened.at(-1)?.bridge?.headers["token"] ?? "";
  }

  received(id: string) {
    return this.world.sent.filter((m) => `${m.provider}:${m.nativeId}` === id).map((m) => m.text);
  }

  updates(id: string) {
    return this.received(id).filter((text) => text.startsWith("[pan] worker update:"));
  }

  async updated(id: string, count: number) {
    await eventually(() => this.updates(id).length >= count, `update ${count}`);
    await Bun.sleep(150);
    expect(this.updates(id)).toHaveLength(count);
    return this.updates(id).at(-1)!;
  }

  async mcp(token: string, name: string, args: object) {
    const request = new Request("http://127.0.0.1/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    const response = await mcpHttpHandler(this.pan, { peers: this.peers })(request, token);
    return response.text();
  }

  async stop() {
    this.peers.dispose();
    await this.pan.dispose();
  }
}

export async function startRemote(laptop: Laptop, home: Machine, self: string, text: string) {
  const api = await laptop.peers.api(ALIAS, self);
  const { sessions } = await api.start({
    agents: [{ profile: "codex" }],
    cwd: home.checkout,
    text,
  });
  return { api, id: sessions[0]!.id };
}

/** The link to `alias` drops and nothing reconnects until the network is back up. */
export async function cut(alias = ALIAS) {
  await setNetwork({ down: true });
  process.kill(forwards().findLast((call) => call.args.includes(alias))!.pid, "SIGKILL");
}

export async function stopAll() {
  for (const laptop of laptops.splice(0)) await laptop.stop();
  await stopMachines();
  await noSshSurvives();
}
