import { stat } from "node:fs/promises";

import type { Subprocess } from "bun";

import { EscapeFilter } from "../shared/ansi.ts";
import { headlessEnv } from "../shared/env.ts";
import type { ShellRequest, ShellResult } from "../types.ts";

const CAPTURE_BYTES = 256 * 1024;
const FLUSH_BYTES = 16 * 1024;
const FLUSH_MS = 60;
const KILL_MS = 300;
const DETACHED = process.platform !== "win32";

type ShellProcess = Subprocess<"ignore", "pipe", "pipe">;
type Pipe = "stdout" | "stderr";

async function validate({ command, cwd }: ShellRequest) {
  if (!command.trim()) {
    throw new Error("missing shell command");
  }
  const info = await stat(cwd);
  if (!info.isDirectory()) {
    throw new Error(`not a directory: ${cwd}`);
  }
}

function spawn({ command, cwd }: ShellRequest) {
  return Bun.spawn([process.env["SHELL"] || "/bin/sh", "-c", command], {
    cwd,
    env: headlessEnv(process.env),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    detached: DETACHED,
  });
}

function terminate(proc: ShellProcess, signal: NodeJS.Signals) {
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

function groupExists(pid: number) {
  if (!DETACHED) {
    return false;
  }
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return !(error instanceof Error && "code" in error && error.code === "ESRCH");
  }
}

function utf8Prefix(text: string, limit: number) {
  const { read } = new TextEncoder().encodeInto(text, new Uint8Array(limit));
  return text.slice(0, read);
}

export class Shell {
  private readonly result: ShellResult;
  private readonly onChunk: (chunk: string) => void;
  private proc: ShellProcess | undefined;
  private escalation?: ReturnType<typeof setTimeout>;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private pending = "";
  private remaining = CAPTURE_BYTES;

  constructor({ command, cwd }: ShellRequest, onChunk: (chunk: string) => void) {
    this.onChunk = onChunk;
    this.result = {
      command,
      cwd,
      exitCode: null,
      signal: null,
      stdout: "",
      stderr: "",
      truncated: false,
      cancelled: false,
    };
  }

  async run() {
    await validate(this.result);
    if (this.result.cancelled) {
      return this.result;
    }
    const proc = spawn(this.result);
    this.proc = proc;
    try {
      await Promise.all([
        this.drain(proc.stdout, "stdout"),
        this.drain(proc.stderr, "stderr"),
        proc.exited,
      ]);
      return {
        ...this.result,
        exitCode: proc.exitCode,
        signal: proc.signalCode === null ? null : String(proc.signalCode),
      };
    } finally {
      this.proc = undefined;
      if (this.escalation && !groupExists(proc.pid)) {
        clearTimeout(this.escalation);
      }
      this.flush();
    }
  }

  cancel() {
    if (this.result.cancelled) {
      return;
    }
    this.result.cancelled = true;
    const { proc } = this;
    if (proc) {
      terminate(proc, "SIGTERM");
      this.escalation = setTimeout(() => terminate(proc, "SIGKILL"), KILL_MS);
    }
  }

  private async drain(stream: ReadableStream<Uint8Array>, pipe: Pipe) {
    const filter = new EscapeFilter();
    const decoder = new TextDecoder();
    for await (const bytes of stream) {
      if (!this.result.truncated) {
        this.append(pipe, filter.push(decoder.decode(bytes, { stream: true })));
      }
    }
    this.append(pipe, filter.push(decoder.decode()));
  }

  private append(pipe: Pipe, text: string) {
    if (!text || this.result.truncated) {
      return;
    }
    const bytes = Buffer.byteLength(text);
    this.result.truncated = bytes > this.remaining;
    const captured = this.result.truncated ? utf8Prefix(text, this.remaining) : text;
    this.remaining -= Math.min(bytes, this.remaining);
    this.result[pipe] += captured;
    this.pending += captured;
    this.sendPending();
  }

  private sendPending() {
    while (Buffer.byteLength(this.pending) >= FLUSH_BYTES) {
      const chunk = utf8Prefix(this.pending, FLUSH_BYTES);
      this.pending = this.pending.slice(chunk.length);
      this.onChunk(chunk);
    }
    if (this.remaining === 0 || !this.pending) {
      this.flush();
    } else {
      this.timer ??= setTimeout(() => this.flush(), FLUSH_MS);
    }
  }

  private flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.pending) {
      this.onChunk(this.pending);
      this.pending = "";
    }
  }
}
