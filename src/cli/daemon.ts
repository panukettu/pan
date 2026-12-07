import { Database } from "bun:sqlite";
import { closeSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs";
import nodePath from "node:path";

import type { Subprocess } from "bun";

import { connect } from "../client/client.ts";
import { Pan } from "../core/pan.ts";
import { serve } from "../server/server.ts";
import { wire } from "../shared/wire.ts";
import type { Config, DaemonInfo, PanClient } from "../types.ts";

const CLI_PATH = nodePath.resolve(import.meta.dir, "cli.ts");
/** `process.execPath` runs this CLI again: a compiled binary is the CLI itself, bun needs the script. */
const SELF_ARGS = Bun.main.startsWith("/$bunfs/") ? [] : [CLI_PATH];
/** runs this CLI again */
export const SELF = [process.execPath, ...SELF_ARGS];

const BOOT_WAIT_MS = 15_000;
/** A stopping daemon drains its sessions first. */
const STOP_WAIT_MS = 15_000;
/** Launchers queue on the lock while the holder boots the daemon, so they wait longer than a boot. */
const LOCK_WAIT_MS = BOOT_WAIT_MS + 5000;
const POLL_MS = 150;
const HEALTH_TIMEOUT_MS = 500;
const LOG_TAIL_LINES = 5;

export function wsUrl(port: number) {
  return `ws://127.0.0.1:${port}/ws`;
}

function infoPath(home: string) {
  return nodePath.join(home, "daemon.json");
}

/** Publish the serving daemon's address and token atomically, readable by the owner only. */
export function writeDaemonInfo(info: DaemonInfo) {
  const temp = `${infoPath(info.home)}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(info), { mode: 0o600 });
  renameSync(temp, infoPath(info.home));
}

export async function readDaemonInfo(home: string): Promise<DaemonInfo | null> {
  const file = Bun.file(infoPath(home));
  return (await file.exists()) ? wire<DaemonInfo>(await file.json()) : null;
}

/** Only while it still names this process: a daemon started after this one stopped serving owns it then. */
export async function removeDaemonInfo(home: string) {
  const info = await readDaemonInfo(home);
  if (info?.pid === process.pid) {
    rmSync(infoPath(home), { force: true });
  }
}

/** Run the core and serve it with a fresh token; sessions get the MCP bridge pointing back at this home. */
export function startHost(config: Config) {
  const pan = new Pan({
    config,
    bridge: (token) => ({
      command: process.execPath,
      args: [...SELF_ARGS, "mcp", "--session", token, "--home", config.home],
    }),
  });
  const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
  const server = serve(pan, config.port, { token });
  const info: DaemonInfo = {
    port: server.port ?? config.port,
    pid: process.pid,
    token,
    home: config.home,
  };
  writeDaemonInfo(info);
  return { pan, server, info };
}

export type Host = ReturnType<typeof startHost>;

/**
 * Stop serving, drain the sessions, then unpublish `daemon.json`, all under the launch lock: a launcher that comes
 * in meanwhile waits and then starts a fresh daemon, never one beside this one while its CLIs are still exiting.
 */
export async function stopHost({ pan, server, info }: Host) {
  const lock = lockLaunch(info.home);
  try {
    await server.stop(true);
    await pan.dispose();
    await removeDaemonInfo(info.home);
    lock.run("COMMIT");
  } finally {
    lock.close();
  }
}

/** This home's daemon, if `daemon.json` names one whose `/health` answers with the same pid. */
async function liveDaemon(home: string) {
  const info = await readDaemonInfo(home);
  if (!info) {
    return null;
  }
  try {
    const response = await fetch(`http://127.0.0.1:${info.port}/health`, {
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });
    const health = wire<{ pid?: number }>(await response.json());
    return health.pid === info.pid ? info : null;
  } catch {
    return null;
  }
}

export async function healthy(config: Config) {
  return (await liveDaemon(config.home)) !== null;
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** SIGTERM this home's daemon and wait until it has drained and exited; null when none runs. */
export async function killHost(config: Config) {
  const info = await liveDaemon(config.home);
  if (!info) {
    return null;
  }
  process.kill(info.pid, "SIGTERM");
  const deadline = Date.now() + STOP_WAIT_MS;
  while (alive(info.pid)) {
    if (Date.now() > deadline) {
      throw new Error(`pan host (pid ${info.pid}) did not stop; see ${logPath(config.home)}`);
    }
    await Bun.sleep(POLL_MS);
  }
  return info;
}

function logPath(home: string) {
  return nodePath.join(home, "daemon.log");
}

function spawnDaemon(config: Config) {
  const log = openSync(logPath(config.home), "a");
  const proc = Bun.spawn([process.execPath, ...SELF_ARGS, "serve"], {
    stdio: ["ignore", log, log],
    env: { ...process.env, PAN_HOME: config.home, PAN_PORT: String(config.port) },
    detached: true,
  });
  closeSync(log);
  proc.unref();
  return proc;
}

async function logTail(home: string) {
  const text = await Bun.file(logPath(home)).text();
  return text.trimEnd().split("\n").slice(-LOG_TAIL_LINES).join("\n");
}

/** Poll until the daemon answers; one that exits first (e.g. its port is taken) fails now, not at the deadline. */
async function waitLive(home: string, proc: Subprocess) {
  const deadline = Date.now() + BOOT_WAIT_MS;
  let info = await liveDaemon(home);
  while (!info) {
    if (proc.exitCode !== null) {
      throw new Error(
        `pan host exited (code ${proc.exitCode}) while starting:\n${await logTail(home)}`,
      );
    }
    if (Date.now() > deadline) {
      throw new Error(`pan host did not start; see ${logPath(home)}`);
    }
    await Bun.sleep(POLL_MS);
    info = await liveDaemon(home);
  }
  return info;
}

/** An IMMEDIATE transaction on `<home>/launch.db`: one holder per home across processes, the rest queue. */
function lockLaunch(home: string) {
  mkdirSync(home, { recursive: true });
  const lock = new Database(nodePath.join(home, "launch.db"));
  lock.run(`PRAGMA busy_timeout = ${LOCK_WAIT_MS}`);
  lock.run("BEGIN IMMEDIATE");
  return lock;
}

/** One launcher at a time: the others wait on the lock, then find the daemon it started. */
async function launch(config: Config) {
  const lock = lockLaunch(config.home);
  try {
    const running = await liveDaemon(config.home);
    if (running) {
      return running;
    }
    const started = await waitLive(config.home, spawnDaemon(config));
    lock.run("COMMIT");
    return started;
  } finally {
    lock.close();
  }
}

export const NO_HOST = "no pan host is running; session commands start one, or run `pan serve`";

async function currentToken(home: string) {
  const info = await readDaemonInfo(home);
  if (!info) {
    throw new Error(NO_HOST);
  }
  return info.token;
}

/**
 * Connect to this home's pan host, starting it in the background when it isn't running. Every redial re-reads
 * the token from `daemon.json`, so the client reconnects to a restarted host.
 */
export async function ensureHost(config: Config): Promise<PanClient> {
  const info = (await liveDaemon(config.home)) ?? (await launch(config));
  return connect(wsUrl(info.port), { token: async () => currentToken(config.home) });
}
