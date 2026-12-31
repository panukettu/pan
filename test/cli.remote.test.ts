import { expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { PermanentConnectError } from "../src/client/client.ts";
import { Pan } from "../src/core/pan.ts";
import { categoryStore } from "../src/native/categories.ts";
import { connectRemote } from "../src/native/remote.ts";
import { serve } from "../src/server/server.ts";
import { VERSION } from "../src/shared/version.ts";
import { tuiPersistence } from "../src/tui/persist.ts";
import type { PanClient, PanEvent } from "../src/types.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";
import { Screen } from "./vt.ts";

const ALIAS = "home-macbook";
const TOKEN = "private-test-token";
const DISCOVER = `sh -c 'PATH="$HOME/.pan/bin:$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH" exec pan discover'`;

const PRIVATE_SSH = ["-o", "ControlMaster=no", "-o", "ControlPath=none", "-o", "ControlPersist=no"];
const FORWARD = [
  "-N",
  "-T",
  "-o",
  "BatchMode=yes",
  ...PRIVATE_SSH,
  "-o",
  "ExitOnForwardFailure=yes",
  "-o",
  "ServerAliveInterval=10",
  "-o",
  "ServerAliveCountMax=3",
  "-o",
  "ConnectTimeout=10",
  "-L",
  expect.stringMatching(/^127\.0\.0\.1:[1-9]\d*:127\.0\.0\.1:\d+$/u),
  "--",
  ALIAS,
];

interface Reply {
  stdout?: string;
  stderr?: string;
  code?: number;
  forwardError?: string;
  hang?: boolean;
}

interface Invocation {
  pid: number;
  args: string[];
}

// Run the forward in its own process so closing it really drops the client's WebSocket.
const SSH = `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
const args = Bun.argv.slice(2);
const dir = import.meta.dir;
const reply = await Bun.file(dir + "/reply").json();
if (Object.values(process.env).some(value => value.includes("${TOKEN}"))) process.exit(1);
appendFileSync(dir + "/calls", JSON.stringify({ pid: process.pid, args }) + "\\n");
if (!args.includes("-N")) {
  process.stdout.write(reply.stdout ?? "");
  process.stderr.write(reply.stderr ?? "");
  process.exit(reply.code ?? 0);
}
if (reply.forwardError) {
  process.stderr.write(reply.forwardError);
  process.exit(255);
}
if (reply.hang) {
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1000);
} else {
  const [local, port, remote, target] = args[args.indexOf("-L") + 1].split(":");
  createServer(socket => {
    const upstream = createConnection(Number(target), remote);
    socket.on("error", () => upstream.destroy());
    upstream.on("error", () => socket.destroy());
    socket.pipe(upstream).pipe(socket);
  }).listen(Number(port), local);
}
`;

async function fakeSsh(reply: Reply) {
  const dir = tempHome();
  const ssh = path.join(dir, "ssh");
  await Bun.write(ssh, SSH);
  chmodSync(ssh, 0o700);
  await setReply(ssh, reply);
  return ssh;
}

async function setReply(ssh: string, reply: Reply) {
  await Bun.write(path.join(path.dirname(ssh), "reply"), JSON.stringify(reply));
}

function calls(ssh: string): Invocation[] {
  const log = path.join(path.dirname(ssh), "calls");
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(done: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!done() && Date.now() < deadline) await Bun.sleep(10);
  expect(done()).toBe(true);
}

async function stopped(ssh: string, count: number) {
  const forwards = calls(ssh).filter((call) => call.args.includes("-N"));
  expect(forwards).toHaveLength(count);
  await until(() => forwards.every((call) => !alive(call.pid)));
}

function daemon(token = TOKEN) {
  const pan = new Pan({ config: testConfig(tempHome()), drivers: fakeDrivers().drivers });
  const server = serve(pan, 0, { token });
  const { port } = server;
  return {
    pan,
    port,
    reply: { stdout: JSON.stringify({ port, version: VERSION, token }) },
    async [Symbol.asyncDispose]() {
      await server.stop(true);
      await pan.dispose();
    },
  };
}

function connections(client: PanClient) {
  const events: Extract<PanEvent, { type: "connection" }>[] = [];
  client.subscribe((event) => {
    if (event.type === "connection") events.push(event);
  });
  return events;
}

async function failure(ssh: string, timeoutMs = 1500) {
  try {
    const client = await connectRemote(ALIAS, { ssh, timeoutMs });
    client.close();
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    expect(error.message).toContain(ALIAS);
    expect(error.message).not.toContain(TOKEN);
    expect(error.message).not.toContain("pan kill");
    return error;
  }
  throw new Error("unexpected connection");
}

test("unsafe aliases never reach ssh", async () => {
  const ssh = await fakeSsh({});
  for (const alias of ["", "-oProxyCommand=x", "two words", "a\tb", "a\u001bb", "a\u007fb"]) {
    await expect(connectRemote(alias, { ssh })).rejects.toThrow(/invalid host alias/iu);
  }
  expect(calls(ssh)).toEqual([]);
});

test("discovery rejects malformed output without echoing credentials", async () => {
  const ssh = await fakeSsh({});
  for (const stdout of [
    TOKEN,
    ...[
      [0, VERSION, TOKEN],
      [1.5, VERSION, TOKEN],
      [1, "", TOKEN],
      [1, VERSION, ""],
    ].map(([port, version, token]) => JSON.stringify({ port, version, token })),
  ]) {
    await setReply(ssh, { stdout });
    expect((await failure(ssh)).message).toContain("invalid");
  }
  expect(calls(ssh).every((call) => !call.args.includes("-N"))).toBe(true);
});

test("SSH authentication, host identity and incompatible helpers fail permanently", async () => {
  const ssh = await fakeSsh({});
  for (const stderr of [
    "Host key verification failed",
    "REMOTE HOST IDENTIFICATION HAS CHANGED",
    "Offending ED25519 key",
    "Permission denied",
    "Authentication failed",
    "Too many authentication failures",
    "pan: command not found",
    "pan: not found",
    'unknown command "discover"',
  ]) {
    await setReply(ssh, { code: 255, stderr: `${stderr} ${TOKEN} pan kill` });
    expect(await failure(ssh)).toBeInstanceOf(PermanentConnectError);
  }
  await setReply(ssh, { code: 127 });
  expect(await failure(ssh)).toBeInstanceOf(PermanentConnectError);
});

test("network errors and a stopped daemon fail the initial dial without retrying", async () => {
  const ssh = await fakeSsh({});
  const errors = [
    "no pan host is running",
    "Connection refused",
    "Connection reset",
    "Broken pipe",
    "Connection timed out",
  ];
  for (const stderr of errors) {
    await setReply(ssh, { code: 1, stderr: `${stderr} ${TOKEN}` });
    const error = await failure(ssh);
    expect(error).not.toBeInstanceOf(PermanentConnectError);
    expect(error.message.toLowerCase()).toContain(stderr.toLowerCase());
  }
  expect(calls(ssh)).toHaveLength(errors.length);
});

test("a private SSH forward carries authenticated RPCs and dies on close", async () => {
  await using host = daemon();
  const ssh = await fakeSsh(host.reply);
  const client = await connectRemote(ALIAS, { ssh });
  try {
    expect(await client.version()).toBe(VERSION);
    const [discover, forward] = calls(ssh);
    expect(discover?.args).toEqual([
      "-T",
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=10",
      ...PRIVATE_SSH,
      "--",
      ALIAS,
      DISCOVER,
    ]);
    expect(forward?.args).toEqual(FORWARD);
    expect(forward?.args.at(-3)).toEndWith(`:${host.port}`);
    expect(JSON.stringify(calls(ssh))).not.toContain(TOKEN);
  } finally {
    client.close();
  }
  await stopped(ssh, 1);
});

test("a remote release can differ, but the authenticated socket must speak our protocol", async () => {
  await using host = daemon();
  const ssh = await fakeSsh({
    stdout: JSON.stringify({ port: host.port, token: TOKEN, version: "1.2.3" }),
  });
  host.pan.version = async () => "1.2.3";
  const client = await connectRemote(ALIAS, { ssh });
  expect(await client.version()).toBe("1.2.3");
  client.close();
  const info = await host.pan.hostInfo();
  host.pan.hostInfo = async () => ({ ...info, protocol: 99 });
  expect(await failure(ssh)).toBeInstanceOf(PermanentConnectError);
  await stopped(ssh, 2);
});

test("a rejected WebSocket, a dead forward and a hung forward release their children", async () => {
  await using host = daemon("different-token");
  const ssh = await fakeSsh({
    stdout: JSON.stringify({ port: host.port, token: TOKEN, version: VERSION }),
  });
  expect(await failure(ssh)).not.toBeInstanceOf(PermanentConnectError);
  await stopped(ssh, 1);
  await setReply(ssh, { ...host.reply, forwardError: `Permission denied ${TOKEN}` });
  expect(await failure(ssh)).toBeInstanceOf(PermanentConnectError);
  await setReply(ssh, { ...host.reply, hang: true });
  expect((await failure(ssh, 300)).message).toContain("timed out");
  await stopped(ssh, 3);
});

test("a restart rediscovers the port and token after a transient discovery failure", async () => {
  await using first = daemon();
  await using next = daemon("next-token");
  const ssh = await fakeSsh(first.reply);
  const client = await connectRemote(ALIAS, { ssh });
  const events = connections(client);
  try {
    await setReply(ssh, { code: 1, stderr: "no pan host is running" });
    process.kill(calls(ssh)[1]!.pid, "SIGKILL");
    await until(() => calls(ssh).length === 3);
    await setReply(ssh, next.reply);
    await until(() => events.at(-1)?.state === "open");
    expect(events.map((e) => e.state)).toEqual(["reconnecting", "open"]);
    expect(await client.version()).toBe(VERSION);
    expect(calls(ssh).at(-1)?.args.at(-3)).toEndWith(`:${next.port}`);
  } finally {
    client.close();
  }
  await stopped(ssh, 2);
});

test("an incompatible socket on reconnect disconnects without opening and releases both forwards", async () => {
  await using host = daemon();
  const ssh = await fakeSsh(host.reply);
  const client = await connectRemote(ALIAS, { ssh });
  const events = connections(client);
  try {
    const info = await host.pan.hostInfo();
    host.pan.hostInfo = async () => ({ ...info, protocol: 99 });
    process.kill(calls(ssh)[1]!.pid, "SIGKILL");
    await until(() => events.at(-1)?.state === "disconnected");
    expect(events.map((e) => e.state)).toEqual(["reconnecting", "disconnected"]);
    expect(events.at(-1)?.reason).toContain(`${ALIAS}: remote pan: incompatible protocol`);
    await stopped(ssh, 2);
  } finally {
    client.close();
  }
});

test("permanent discovery failures on redial stay disconnected until manual retry", async () => {
  await using host = daemon();
  const ssh = await fakeSsh(host.reply);
  const client = await connectRemote(ALIAS, { ssh });
  const events = connections(client);
  const failures = [
    { code: 255, stderr: "Host key verification failed" },
    { code: 255, stderr: "Permission denied" },
    { code: 127 },
    { code: 1, stderr: 'unknown command "discover"' },
  ];
  try {
    for (const [index, reply] of failures.entries()) {
      await setReply(ssh, reply);
      if (index === 0) {
        process.kill(calls(ssh)[1]!.pid, "SIGKILL");
      } else {
        client.reconnect?.();
      }
      await until(() => events.at(-1)?.state === "disconnected");
      expect(events.at(-1)?.reason).toContain(ALIAS);
      expect(events.at(-1)?.reason).not.toContain("pan kill");
      expect(events.at(-1)?.reason).not.toContain(TOKEN);
    }
    expect(events.map((e) => e.state)).toEqual(
      failures.flatMap(() => ["reconnecting", "disconnected"]),
    );
    await stopped(ssh, 1);
  } finally {
    client.close();
  }
});

test("close cancels a reconnect before its forward becomes healthy", async () => {
  await using host = daemon();
  const ssh = await fakeSsh(host.reply);
  const client = await connectRemote(ALIAS, { ssh, timeoutMs: 5000 });
  try {
    await setReply(ssh, { ...host.reply, hang: true });
    process.kill(calls(ssh)[1]!.pid, "SIGKILL");
    await until(() => calls(ssh).length === 4);
  } finally {
    client.close();
  }
  await stopped(ssh, 2);
});

test("a remote handshake failure cannot echo credentials in diagnostics", async () => {
  await using host = daemon();
  const ssh = await fakeSsh(host.reply);
  host.pan.hostInfo = async () => {
    throw new Error(`${ALIAS}: ${TOKEN} pan kill`);
  };
  expect((await failure(ssh)).message).toContain("host information");
  await stopped(ssh, 1);
});

async function runRemoteTui(ssh: string, home: string) {
  const child = Bun.spawn([process.execPath, "-e", RUN_TUI], {
    env: { ...process.env, PATH: path.dirname(ssh), PAN_HOME: home },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, code };
}

test("remote TUI starts in the host home and saves only laptop preferences", async () => {
  await using host = daemon();
  const info = {
    ...(await host.pan.hostInfo()),
    homeDir: "/remote/home",
    username: "remote-user",
    permissions: "full" as const,
  };
  host.pan.hostInfo = async () => info;
  const ssh = await fakeSsh(host.reply);
  const home = tempHome();
  const config = Bun.file(path.join(home, "config.json"));
  const store = Bun.file(path.join(home, "tui.json"));
  await Bun.write(store, '{"categorized":true,"categories":{"local":"laptop"}}');
  const sessionBackgrounds = {
    category: "#661100",
    active: "none",
    inactive: "#121212",
    selected: "#424242",
  };
  const prefs = {
    sessionBackgrounds,
    composerStyle: "classic",
    panLocation: "right",
    filter: "agy",
    listRefreshMs: 456,
    assistantBorder: true,
    agentOutput: "default",
    midTurn: "queue",
  };
  await Bun.write(config, JSON.stringify(prefs));
  const run = await runRemoteTui(ssh, home);
  expect(run.code).toBe(0);
  expect(JSON.parse(run.stdout)).toEqual({
    ...prefs,
    home,
    cwd: info.homeDir,
    permissions: info.permissions,
    panchestrator: info.panchestrator,
    remote: { alias: ALIAS, homeDir: info.homeDir, username: info.username },
    store: { categorized: false, categories: {}, categoryColors: {} },
  });
  const { $schema, ...saved } = await config.json();
  expect(saved).toEqual({
    sessionBackgrounds,
    composerStyle: "docked",
    panLocation: "left",
    listRefreshMs: 456,
    assistantBorder: false,
    agentOutput: "compact",
    midTurn: "steer",
  });
  expect(await store.json()).toEqual({ categorized: true, categories: { local: "laptop" } });
  const remote = await categoryStore(path.join(home, "remote", `host-${ALIAS}`));
  expect(remote().categories).toEqual({ secret: "private" });
  expect(existsSync(path.join(home, "categories.db"))).toBe(false);
  await stopped(ssh, 1);
});

test("a failed hostInfo closes the forward and reports the alias without remote output", async () => {
  await using host = daemon();
  host.pan.hostInfo = async () => {
    throw new Error(`${TOKEN} pan kill`);
  };
  const ssh = await fakeSsh(host.reply);
  const run = await runRemoteTui(ssh, tempHome());
  expect(run.code).toBe(1);
  expect(run.stderr).toContain(ALIAS);
  expect(run.stderr).not.toContain(TOKEN);
  expect(run.stderr).not.toContain("pan kill");
  await stopped(ssh, 1);
});

test("process exit without client.close terminates the owned forward", async () => {
  await using host = daemon();
  const ssh = await fakeSsh(host.reply);
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `
    import { connectRemote } from "./src/native/remote.ts";
    await connectRemote("${ALIAS}");
    process.exit(0);
  `,
    ],
    { env: { ...process.env, PATH: path.dirname(ssh) } },
  );
  expect(await child.exited).toBe(0);
  await stopped(ssh, 1);
});

test.each(["SIGTERM", "SIGHUP"] as const)(
  "%s without a TUI stops the owned forward and terminates the client",
  async (signal) => {
    await using host = daemon();
    const ssh = await fakeSsh(host.reply);
    const script = `
    import { connectRemote } from "./src/native/remote.ts";
    await connectRemote("${ALIAS}");
    console.log("ready");
  `;
    const child = Bun.spawn([process.execPath, "-e", script], {
      env: { ...process.env, PATH: path.dirname(ssh) },
      stdout: "pipe",
      timeout: 4000,
      killSignal: "SIGKILL",
    });
    try {
      const { value } = await child.stdout.getReader().read();
      expect(new TextDecoder().decode(value)).toContain("ready");
      child.kill(signal);
      await child.exited;
      expect(child.signalCode).toBe(signal);
      await stopped(ssh, 1);
    } finally {
      if (!child.killed) child.kill("SIGKILL");
      const forward = calls(ssh).find((call) => call.args.includes("-N"));
      if (forward && alive(forward.pid)) process.kill(forward.pid, "SIGKILL");
    }
  },
);

const RUN_TUI = `
import { mock } from "bun:test";
mock.module("./src/tui/app.ts", () => ({
  async runTui(client, init) {
    console.log(JSON.stringify(init));
    await init.saveConfig({composerStyle: "docked", panLocation: "left", assistantBorder: false, agentOutput: "compact", midTurn: "steer", worktree: "worktree", "worktreeCleanup.release": true});
    await init.saveConfig({filter: null});
    await init.saveStore({...init.store, categorized: true, categories: {secret: "private"}});
  }
}));
const { main } = await import("./src/cli/commands.ts");
try {
  await main(["--host", "${ALIAS}"]);
} catch (error) {
  process.stderr.write(error.message);
  process.exitCode = 1;
}
`;

const REMOTE_TUI = `
const { main } = await import("./src/cli/commands.ts");
await main(["--host", "${ALIAS}"]);
process.exit(0);
`;

/** The real TUI over the fake SSH forward, in a PTY. */
function remoteTerminal(ssh: string, home: string, visual = "false") {
  const screen = new Screen(120, 35);
  const decoder = new TextDecoder();
  const child = Bun.spawn([process.execPath, "-e", REMOTE_TUI], {
    env: { ...process.env, PATH: path.dirname(ssh), PAN_HOME: home, VISUAL: visual },
    timeout: 15000,
    terminal: {
      cols: screen.cols,
      rows: screen.height,
      data: (_, data) => screen.write(decoder.decode(data, { stream: true })),
    },
  });
  return {
    child,
    shows: async (pattern: RegExp) => {
      const end = Date.now() + 5000;
      while (!pattern.test(screen.text())) {
        if (Date.now() > end) throw new Error(`expected ${pattern}\n${screen.text()}`);
        await Bun.sleep(20);
      }
    },
    type: async (keys: string) => {
      child.terminal!.write(keys);
      await Bun.sleep(90);
    },
  };
}

test("remote TUI keeps drafts per host and edits the laptop's keybindings", async () => {
  await using host = daemon();
  await host.pan.start({
    agents: [{ profile: "claude" }],
    cwd: host.pan.config.home,
    text: "hello",
  });
  const ssh = await fakeSsh(host.reply);
  const home = tempHome();
  const editor = path.join(home, "edit");
  await Bun.write(editor, `printf '%s' '{"help.open":"!"}' > "$1"`);
  const first = remoteTerminal(ssh, home, `/bin/sh "${editor}"`);
  await first.shows(/enter write/u);
  await first.type("/");
  await first.type("keybindings");
  await first.type("\r");
  await first.shows(/keybindings reloaded/u);
  await first.type("\x1b");
  await first.shows(/! help/u);
  await first.type("\t");
  await first.type("remote draft");
  await first.shows(/› remote draft/u);
  await first.type("\x03");
  expect(await first.child.exited).toBe(0);
  const keys = await Bun.file(path.join(home, "tui", "keybindings.json")).json();
  expect(keys).toEqual({ "help.open": "!" });
  const { store } = await tuiPersistence(path.join(home, "remote", `host-${ALIAS}`));
  expect(Object.values(store.drafts!)).toEqual([{ text: "remote draft", attachments: [] }]);
  expect(existsSync(path.join(home, "categories.db"))).toBe(false);
  const second = remoteTerminal(ssh, home);
  await second.shows(/› remote draft/u);
  await second.shows(/! help/u);
  await second.type("\x03");
  expect(await second.child.exited).toBe(0);
  await stopped(ssh, 2);
}, 20000);

test("disconnect cancels a pending SSH forward and allows a fresh reconnect", async () => {
  await using host = daemon();
  const ssh = await fakeSsh(host.reply);
  const client = await connectRemote(ALIAS, { ssh });
  const events = connections(client);
  try {
    client.disconnect?.();
    await setReply(ssh, { ...host.reply, hang: true });
    client.reconnect?.();
    await until(() => calls(ssh).length === 4);
    client.disconnect?.();
    await stopped(ssh, 2);
    await setReply(ssh, host.reply);
    client.reconnect?.();
    await until(() => events.at(-1)?.state === "open");
    expect(await client.version()).toBe(VERSION);
  } finally {
    client.close();
  }
});
