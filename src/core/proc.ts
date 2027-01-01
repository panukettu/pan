import type { Subprocess } from "bun";

import { headlessEnv } from "../shared/env.ts";

export interface LineProcOptions {
  argv: string[];
  cwd: string;
  env?: Record<string, string>;
  onLine: (line: string) => void;
  onExit: (code: number | null, stderr: string) => void;
}

export interface LineProc {
  proc: Subprocess<"pipe", "pipe", "pipe">;
  write: (message: unknown) => void;
  end: () => void;
}

const STDERR_TAIL = 4000;
export const SHUTDOWN_GRACE_MS = 2000;
export const CLOSE_RPC_TIMEOUT_MS = 2000;

export class TimeoutError extends Error {
  override name = "TimeoutError";
}

/** Races `work` against a timeout and clears its timer on settle. */
export async function raceTimeout<T>(
  work: Promise<T>,
  ms: number,
  message = "timed out",
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(message)), ms);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export const DETACHED = process.platform !== "win32";

export function terminate(proc: Subprocess, signal: NodeJS.Signals) {
  if (DETACHED) {
    try {
      process.kill(-proc.pid, signal);
      return;
    } catch {
      // The process group may already be gone.
    }
  }
  if (proc.exitCode === null && proc.signalCode === null) {
    proc.kill(signal);
  }
}

function hasExited(proc: Subprocess) {
  return proc.exitCode !== null || proc.signalCode !== null;
}

/** Terminates a subprocess with SIGTERM, escalating to SIGKILL after `graceMs`. */
export async function stopProc(proc: Subprocess, graceMs = SHUTDOWN_GRACE_MS) {
  if (hasExited(proc)) {
    return;
  }
  proc.kill("SIGTERM");
  const timer = setTimeout(() => {
    if (!hasExited(proc)) {
      proc.kill("SIGKILL");
    }
  }, graceMs);
  try {
    await proc.exited;
  } finally {
    clearTimeout(timer);
  }
}

export async function mapConcurrent<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += limit) {
    results.push(...(await Promise.all(items.slice(i, i + limit).map(fn))));
  }
  return results;
}

/** Runs work of the same key one after another. */
export class Lanes {
  private readonly last = new Map<string, Promise<unknown>>();

  async run<T>(key: string, work: () => Promise<T>): Promise<T> {
    const turn = this.after(this.last.get(key), work);
    this.last.set(key, turn);
    try {
      return await turn;
    } finally {
      if (this.last.get(key) === turn) {
        this.last.delete(key);
      }
    }
  }

  // oxlint-disable-next-line class-methods-use-this -- part of `run`
  private async after<T>(before: Promise<unknown> | undefined, work: () => Promise<T>) {
    await Promise.allSettled([before]);
    return work();
  }
}

/** Emit every complete non-empty trimmed line in `text` and return the trailing partial line. */
function emitLines(text: string, onLine: (line: string) => void) {
  let start = 0;
  for (let end = text.indexOf("\n"); end !== -1; end = text.indexOf("\n", start)) {
    const line = text.slice(start, end).trim();
    if (line) {
      onLine(line);
    }
    start = end + 1;
  }
  return start === 0 ? text : text.slice(start);
}

function stepChunk(pending: string[], decoded: string, onLine: (line: string) => void) {
  if (!decoded.includes("\n")) {
    pending.push(decoded);
    return pending;
  }
  const merged = pending.length > 0 ? `${pending.join("")}${decoded}` : decoded;
  const rest = emitLines(merged, onLine);
  return rest ? [rest] : [];
}

/** Stream UTF-8 text chunks as trimmed non-empty lines without O(N²) concat on multi-chunk lines. */
export async function eachLine(
  stream: ReadableStream<Uint8Array>,
  onLine: (line: string) => void,
  done?: () => boolean,
) {
  const decoder = new TextDecoder();
  let pending: string[] = [];
  for await (const chunk of stream) {
    pending = stepChunk(pending, decoder.decode(chunk, { stream: true }), onLine);
    if (done?.()) {
      return;
    }
  }
  const tail = `${pending.join("")}${decoder.decode()}`.trim();
  if (tail) {
    onLine(tail);
  }
}

async function collectTail(stream: ReadableStream<Uint8Array>) {
  let tail = "";
  const decoder = new TextDecoder();
  try {
    for await (const chunk of stream) {
      tail = (tail + decoder.decode(chunk)).slice(-STDERR_TAIL);
    }
  } catch (error) {
    readerError("stderr", error);
  }
  return tail;
}

function readerError(stream: string, error: unknown) {
  const text = error instanceof Error ? error.message : String(error);
  process.stderr.write(`pan: provider ${stream} reader error: ${text}\n`);
}

function safeLine(onLine: (line: string) => void): (line: string) => void {
  return (line) => {
    try {
      onLine(line);
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      process.stderr.write(`pan: provider line handler error: ${text}\n`);
    }
  };
}

/** Spawn a process that speaks newline-delimited messages on stdout and stdin. */
export function spawnLines(opts: LineProcOptions): LineProc {
  const proc = Bun.spawn(opts.argv, {
    cwd: opts.cwd,
    env: headlessEnv(process.env, opts.env),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const stderr = collectTail(proc.stderr);
  const done = eachLine(proc.stdout, safeLine(opts.onLine));
  void finish(proc, done, stderr, opts.onExit);
  return {
    proc,
    write: (message) => {
      void proc.stdin.write(`${JSON.stringify(message)}\n`);
      void proc.stdin.flush();
    },
    end: () => void proc.stdin.end(),
  };
}

async function finish(
  proc: Subprocess,
  done: Promise<void>,
  stderr: Promise<string>,
  onExit: LineProcOptions["onExit"],
) {
  try {
    await done;
  } catch (error) {
    readerError("stdout", error);
  }
  const code = await proc.exited;
  let tail = "";
  try {
    tail = await stderr;
  } catch (error) {
    readerError("stderr", error);
  }
  onExit(code, tail);
}

export interface RunOptions {
  cwd?: string;
  env?: Record<string, string>;
  /** written to stdin, which is closed without it */
  input?: string;
  timeoutMs?: number;
  /** bytes of stdout to keep from its end */
  keepLast?: number;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  /** stdout had more than `keepLast` */
  cut: boolean;
}

async function lastOf(stream: ReadableStream<Uint8Array>, bytes: number) {
  const chunks: Uint8Array[] = [];
  let [size, dropped] = [0, 0];
  for await (const chunk of stream) {
    chunks.push(chunk);
    size += chunk.length;
    while (size - (chunks[0]?.length ?? 0) >= bytes) {
      const gone = chunks.shift()?.length ?? 0;
      size -= gone;
      dropped += gone;
    }
  }
  const end = Buffer.concat(chunks).subarray(-bytes);
  return { stdout: new TextDecoder().decode(end), cut: dropped > 0 || size > bytes };
}

export async function run(argv: string[], opts: RunOptions = {}): Promise<RunResult> {
  const proc = Bun.spawn(argv, {
    cwd: opts.cwd ?? process.cwd(),
    env: headlessEnv(process.env, opts.env),
    stdin: opts.input === undefined ? "ignore" : Buffer.from(opts.input),
    stdout: "pipe",
    stderr: "pipe",
    timeout: opts.timeoutMs ?? 60_000,
  });
  const [{ stdout, cut }, stderr, code] = await Promise.all([
    lastOf(proc.stdout, opts.keepLast ?? Infinity),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr, cut };
}
