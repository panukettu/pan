import type { Subprocess } from "bun";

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

/** Emit every complete line in the buffer and return what is left after the last newline. */
function drainLines(buffer: string, onLine: (line: string) => void) {
  const parts = buffer.split("\n");
  const rest = parts.pop() ?? "";
  for (const line of parts.map((p) => p.trim()).filter(Boolean)) {
    onLine(line);
  }
  return rest;
}

async function pumpLines(stream: ReadableStream<Uint8Array>, onLine: (line: string) => void) {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of stream) {
    buffer = drainLines(buffer + decoder.decode(chunk, { stream: true }), onLine);
  }
  drainLines(`${buffer}\n`, onLine);
}

async function collectTail(stream: ReadableStream<Uint8Array>) {
  let tail = "";
  const decoder = new TextDecoder();
  for await (const chunk of stream) {
    tail = (tail + decoder.decode(chunk)).slice(-STDERR_TAIL);
  }
  return tail;
}

/** Spawn a process that speaks newline-delimited messages on stdout and stdin. */
export function spawnLines(opts: LineProcOptions): LineProc {
  const proc = Bun.spawn(opts.argv, {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const stderr = collectTail(proc.stderr);
  const done = pumpLines(proc.stdout, opts.onLine);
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
  await done;
  const code = await proc.exited;
  onExit(code, await stderr);
}

export interface RunOptions {
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export async function run(argv: string[], opts: RunOptions = {}): Promise<RunResult> {
  const proc = Bun.spawn(argv, {
    cwd: opts.cwd ?? process.cwd(),
    env: { ...process.env, ...opts.env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: opts.timeoutMs ?? 60_000,
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}
