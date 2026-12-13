import { stat } from "node:fs/promises";

import type { Subprocess } from "bun";

import { EscapeFilter } from "../shared/ansi.ts";
import type { ShellRequest, ShellResult } from "../types.ts";

const CAPTURE_BYTES = 256 * 1024;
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

export class Shell {
  private readonly result: ShellResult;
  private readonly onChunk: (chunk: string) => void;
  private proc?: ShellProcess;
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
      this.result.exitCode = proc.exitCode;
      this.result.signal = proc.signalCode === null ? null : String(proc.signalCode);
      return this.result;
    } finally {
      clearTimeout(this.escalation);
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
      this.escalation = setTimeout(() => terminate(proc, "SIGKILL"), KILL_MS).unref();
    }
  }

  private async drain(stream: ReadableStream<Uint8Array>, pipe: Pipe) {
    const filter = new EscapeFilter();
    const decoder = new TextDecoder();
    for await (const bytes of stream) {
      this.append(pipe, filter.push(decoder.decode(bytes, { stream: true })));
    }
    this.append(pipe, filter.push(decoder.decode()));
  }

  private append(pipe: Pipe, text: string) {
    if (!text) {
      return;
    }
    this.pending += text;
    this.timer ??= setTimeout(() => this.flush(), FLUSH_MS);
    if (!this.result.truncated) {
      this.capture(pipe, text);
    }
  }

  private capture(pipe: Pipe, text: string) {
    const bytes = Buffer.byteLength(text);
    if (bytes > this.remaining) {
      const { read } = new TextEncoder().encodeInto(text, new Uint8Array(this.remaining));
      this.result[pipe] += text.slice(0, read);
      this.result.truncated = true;
      return;
    }
    this.result[pipe] += text;
    this.remaining -= bytes;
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
