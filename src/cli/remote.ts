import type { Subprocess } from "bun";

import { connect, PermanentConnectError } from "../client/client.ts";
import { parseFrame } from "../shared/methods.ts";
import { VERSION } from "../shared/version.ts";
import type { Endpoint, PanApi, PanClient } from "../types.ts";
import { wsUrl } from "./daemon.ts";

export interface RemoteOps {
  ssh: string;
  expectedVersion: string;
  timeoutMs: number;
}

interface Target extends RemoteOps {
  alias: string;
  signal: AbortSignal;
}

interface Discovery {
  port: number;
  version: string;
  token: string;
}

const DISCOVER_CMD = `sh -c 'PATH="$HOME/.pan/bin:$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH" exec pan discover'`;
const BATCH = ["-T", "-o", "BatchMode=yes"];
const PRIVATE = ["-o", "ControlMaster=no", "-o", "ControlPath=none", "-o", "ControlPersist=no"];
const TIMEOUT = ["-o", "ConnectTimeout=10"];
const LOOPBACK = "127.0.0.1";

function targetFor(alias: string, ops: Partial<RemoteOps>, signal: AbortSignal): Target {
  if (!alias || alias.startsWith("-") || /[\s\p{Cc}]/u.test(alias)) {
    throw new PermanentConnectError(`${JSON.stringify(alias)}: invalid host alias`);
  }
  return { ssh: "ssh", expectedVersion: VERSION, timeoutMs: 15_000, ...ops, alias, signal };
}

function forwardArgs(alias: string, localPort: number, remotePort: number) {
  return [
    "-N",
    ...BATCH,
    ...PRIVATE,
    "-o",
    "ExitOnForwardFailure=yes",
    "-o",
    "ServerAliveInterval=10",
    "-o",
    "ServerAliveCountMax=3",
    ...TIMEOUT,
    "-L",
    `${LOOPBACK}:${localPort}:${LOOPBACK}:${remotePort}`,
    "--",
    alias,
  ];
}

const IDENTITY =
  /host key verification failed|remote host identification has changed|offending .*key/iu;
const AUTH = /permission denied|authentication failed|too many authentication failures/iu;
const TRANSIENT =
  /no pan host is running|could not resolve hostname|connection refused|connection reset|broken pipe|connection timed out|network is unreachable|no route to host|address already in use/iu;

// Only report known causes. SSH diagnostics may include arbitrary remote output.
function sshFailure(alias: string, code: number, stderr: string) {
  if (IDENTITY.test(stderr)) {
    return new PermanentConnectError(`${alias}: SSH host key verification failed`);
  }
  if (AUTH.test(stderr)) {
    return new PermanentConnectError(`${alias}: SSH authentication failed (permission denied)`);
  }
  if (/unknown command ["']discover["']/iu.test(stderr)) {
    return new PermanentConnectError(`${alias}: remote pan does not support discover; upgrade pan`);
  }
  const cause = TRANSIENT.exec(stderr);
  if (code === 127 || (!cause && /not found/iu.test(stderr))) {
    return new PermanentConnectError(`${alias}: remote pan not found`);
  }
  const reason = cause ? cause[0] : `ssh exited with code ${code}`;
  return new Error(`${alias}: ${reason}`);
}

function validPort(port: unknown): port is number {
  return typeof port === "number" && Number.isInteger(port) && port > 0 && port <= 65_535;
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function parseDiscovery(alias: string, stdout: string): Discovery {
  const { port, version, token } = parseFrame(stdout) ?? {};
  if (!validPort(port) || !nonempty(version) || !nonempty(token)) {
    throw new Error(`${alias}: invalid response from pan discover`);
  }
  return { port, version, token };
}

function verifyVersion({ alias, expectedVersion }: Target, version: string, token: string) {
  if (version !== expectedVersion) {
    const remote = nonempty(version)
      ? version.replaceAll(token, "[redacted]").replaceAll(/pan kill/giu, "[redacted]")
      : "unknown";
    throw new PermanentConnectError(
      `${alias}: remote pan is ${remote}, local is ${expectedVersion}; upgrade pan so both match`,
    );
  }
}

async function socketVersion(api: PanApi, alias: string) {
  try {
    return await api.version();
  } catch {
    throw new Error(`${alias}: could not read remote pan version`);
  }
}

async function sshDiagnostics(stream: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder();
  let tail = "";
  for await (const chunk of stream) {
    tail = `${tail}${decoder.decode(chunk)}`.slice(-4096);
  }
  return tail;
}

async function discover(target: Target) {
  const { ssh, timeoutMs, alias } = target;
  const proc = Bun.spawn([ssh, ...BATCH, ...TIMEOUT, ...PRIVATE, "--", alias, DISCOVER_CMD], {
    stdio: ["ignore", "pipe", "pipe"],
    timeout: timeoutMs,
    signal: target.signal,
    killSignal: "SIGKILL",
  });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    sshDiagnostics(proc.stderr),
  ]);
  if (proc.signalCode) {
    throw new Error(`${alias}: ssh discovery timed out or was terminated`);
  }
  if (code !== 0) {
    throw sshFailure(alias, code, stderr);
  }
  const info = parseDiscovery(alias, stdout);
  verifyVersion(target, info.version, info.token);
  return info;
}

function localPort() {
  const listener = Bun.listen({
    hostname: LOOPBACK,
    port: 0,
    socket: {
      data: (socket) => {
        socket.end();
      },
    },
  });
  const { port } = listener;
  listener.stop(true);
  return port;
}

const forwards = new Set<() => void>();

function killForwards() {
  for (const kill of forwards) {
    kill();
  }
}

function onSignal(signal: NodeJS.Signals) {
  killForwards();
  if (process.listenerCount(signal) === 1) {
    process.off(signal, onSignal);
    process.kill(process.pid, signal);
  }
}

function trackForward(kill: () => void) {
  if (forwards.size === 0) {
    process.on("exit", killForwards);
    process.on("SIGTERM", onSignal);
    process.on("SIGHUP", onSignal);
  }
  forwards.add(kill);
}

function untrackForward(kill: () => void) {
  const removed = forwards.delete(kill);
  if (forwards.size === 0) {
    process.off("exit", killForwards);
    process.off("SIGTERM", onSignal);
    process.off("SIGHUP", onSignal);
  }
  return removed;
}

function ownForward(proc: Subprocess) {
  const kill = () => {
    if (!proc.killed) {
      proc.kill("SIGKILL");
    }
  };
  trackForward(kill);
  return () => {
    if (untrackForward(kill) && !proc.killed) {
      proc.kill("SIGTERM");
      setTimeout(kill, 300).unref();
    }
  };
}

async function healthy(port: number, signal: AbortSignal) {
  try {
    const response = await fetch(`http://${LOOPBACK}:${port}/health`, {
      signal,
      redirect: "error",
    });
    return response.status === 200;
  } catch {
    return false;
  }
}

async function poll(port: number, signal: AbortSignal) {
  while (!signal.aborted) {
    if (await healthy(port, signal)) {
      return true;
    }
    await Bun.sleep(50);
  }
  return false;
}

async function waitReady(
  { alias, timeoutMs, signal }: Target,
  port: number,
  proc: Subprocess<"ignore", "ignore", "pipe">,
) {
  const stderr = sshDiagnostics(proc.stderr);
  const controller = new AbortController();
  const stop = AbortSignal.any([signal, controller.signal, AbortSignal.timeout(timeoutMs)]);
  try {
    const ready = await Promise.race([proc.exited, poll(port, stop)]);
    if (typeof ready === "number") {
      throw sshFailure(alias, ready, await stderr);
    }
    if (!ready) {
      throw new Error(`${alias}: ssh forward timed out`);
    }
  } finally {
    controller.abort();
  }
}

async function forward(target: Target, info: Discovery): Promise<Endpoint> {
  const port = localPort();
  const proc = Bun.spawn([target.ssh, ...forwardArgs(target.alias, port, info.port)], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  const close = ownForward(proc);
  try {
    await waitReady(target, port, proc);
    return { url: wsUrl(port), token: info.token, close };
  } catch (error) {
    close();
    throw error;
  }
}

function dialFailure(alias: string, error: unknown) {
  if (error instanceof Error && error.message.startsWith(`${alias}:`)) {
    return error;
  }
  if (error instanceof Error && "code" in error && error.code === "ENOENT") {
    return new Error(`${alias}: local ssh executable not found`);
  }
  return new Error(`${alias}: cannot connect to pan over ssh`);
}

export async function connectRemote(
  alias: string,
  ops: Partial<RemoteOps> = {},
): Promise<PanClient> {
  const shutdown = new AbortController();
  const target = targetFor(alias, ops, shutdown.signal);
  let endpoint: Endpoint;
  try {
    const client = await connect(
      async () => {
        endpoint = await forward(target, await discover(target));
        return endpoint;
      },
      {
        verify: async (api) =>
          verifyVersion(target, await socketVersion(api, alias), endpoint.token),
      },
    );
    client.subscribe((event) => {
      if (event.type === "connection" && event.state === "closed") {
        shutdown.abort();
      }
    });
    return client;
  } catch (error) {
    throw dialFailure(alias, error);
  }
}
