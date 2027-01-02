import { Database } from "bun:sqlite";
import { closeSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs";
import nodePath from "node:path";

import type { Subprocess } from "bun";

import { wsUrl, connect } from "../client/client.ts";
import { verifyHost } from "../client/protocol.ts";
import { headlessEnv } from "../shared/env.ts";
import { parseFrame } from "../shared/methods.ts";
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

function infoPath(home: string) {
  return nodePath.join(home, "daemon.json");
}

/** Publish the serving daemon's address and token atomically, readable by the owner only. */
export function writeDaemonInfo(info: DaemonInfo) {
  const temp = `${infoPath(info.home)}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(info), { mode: 0o600 });
  renameSync(temp, infoPath(info.home));
}

function positiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function daemonInfo(value: unknown): DaemonInfo | null {
  const { port, pid, token, home } = wire<Partial<DaemonInfo>>(value);
  if (!positiveInt(port) || port > 65_535 || !positiveInt(pid)) {
    return null;
  }
  if (typeof token !== "string" || !token.trim() || typeof home !== "string" || !home) {
    return null;
  }
  return { port, pid, token, home };
}

export async function readDaemonInfo(home: string): Promise<DaemonInfo | null> {
  try {
    const value: unknown = await Bun.file(infoPath(home)).json();
    return value && typeof value === "object" ? daemonInfo(value) : null;
  } catch (error) {
    if (
      error instanceof SyntaxError ||
      (error instanceof Error && "code" in error && error.code === "ENOENT")
    ) {
      return null;
    }
    throw error;
  }
}

/** Only while it still names this process: a daemon started after this one stopped serving owns it then. */
export async function removeDaemonInfo(home: string) {
  const info = await readDaemonInfo(home);
  if (info?.pid === process.pid) {
    rmSync(infoPath(home), { force: true });
  }
}

/** This home's daemon, if `daemon.json` names one whose `/health` answers with the same pid. */
export async function liveDaemon(home: string) {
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

export async function daemonVersion({ port, token }: DaemonInfo) {
  const response = await fetch(`http://127.0.0.1:${port}/rpc/version`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: "[]",
    redirect: "error",
    signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
  });
  const version = parseFrame(await response.text())?.["result"];
  if (!response.ok || typeof version !== "string" || !version.trim()) {
    throw new Error("could not read the running pan host's version");
  }
  return version;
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
  const proc = Bun.spawn([...SELF, "serve"], {
    stdio: ["ignore", log, log],
    env: headlessEnv(process.env, { PAN_HOME: config.home, PAN_PORT: String(config.port) }),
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
async function waitLive(home: string, proc: Subprocess): Promise<DaemonInfo> {
  const deadline = Date.now() + BOOT_WAIT_MS;
  for (;;) {
    const info = await liveDaemon(home);
    if (info) {
      return info;
    }
    if (proc.exitCode !== null) {
      throw new Error(
        `pan host exited (code ${proc.exitCode}) while starting:\n${await logTail(home)}`,
      );
    }
    if (Date.now() > deadline) {
      throw new Error(`pan host did not start; see ${logPath(home)}`);
    }
    await Bun.sleep(POLL_MS);
  }
}

/** An IMMEDIATE transaction on `<home>/launch.db`: one holder per home across processes, the rest queue. */
export function lockLaunch(home: string, waitMs = LOCK_WAIT_MS) {
  mkdirSync(home, { recursive: true });
  const lock = new Database(nodePath.join(home, "launch.db"));
  lock.run(`PRAGMA busy_timeout = ${waitMs}`);
  lock.run("BEGIN IMMEDIATE");
  return lock;
}

async function launchUnderLock(config: Config): Promise<{ info: DaemonInfo; started: boolean }> {
  const lock = lockLaunch(config.home);
  try {
    const current = await liveDaemon(config.home);
    const info = current ?? (await waitLive(config.home, spawnDaemon(config)));
    lock.run("COMMIT");
    return { info, started: !current };
  } finally {
    lock.close();
  }
}

/** Start this home's daemon in the background when none runs; returns its info and whether it was started. */
export async function startDaemon(config: Config): Promise<{ info: DaemonInfo; started: boolean }> {
  const existing = await liveDaemon(config.home);
  return existing ? { info: existing, started: false } : launchUnderLock(config);
}

/** Stop any running daemon for this home, then start a fresh detached one. */
export async function restartDaemon(config: Config): Promise<DaemonInfo> {
  await killHost(config);
  const { info } = await startDaemon(config);
  return info;
}

export const NO_HOST = "no pan host is running; session commands start one, or run `pan serve`";

async function currentEndpoint(home: string) {
  const info = await readDaemonInfo(home);
  if (!info) {
    throw new Error(NO_HOST);
  }
  return { url: wsUrl(info.port), token: info.token };
}

/**
 * Connect to this home's pan host, starting it in the background when it isn't running. Every redial re-reads
 * the port and token from `daemon.json`, so the client reconnects to a restarted host.
 */
export async function ensureHost(config: Config): Promise<PanClient> {
  await startDaemon(config);
  return connect(async () => currentEndpoint(config.home), { verify: verifyHost });
}
