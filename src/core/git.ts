import type { ReadableStreamDefaultReader } from "node:stream/web";

import { parseStatus } from "../shared/git.ts";
import type { GitInfo } from "../types.ts";
import { raceTimeout } from "./proc.ts";

const TIMEOUT_MS = 5000;
const STATUS = ["--no-optional-locks", "-c", "core.fsmonitor=false", "status"];

async function readStatus(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      return text + decoder.decode();
    }
    text += decoder.decode(value, { stream: true });
  }
}

export async function statusOutput(cwd: string, format: "--short" | "--porcelain=v2") {
  const deadline = performance.now() + TIMEOUT_MS;
  try {
    const proc = Bun.spawn(["git", "-C", cwd, ...STATUS, format, "--branch"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    const reader = proc.stdout.getReader();
    try {
      const [text, code] = await raceTimeout(
        Promise.all([readStatus(reader), proc.exited]),
        deadline - performance.now(),
      );
      return code === 0 && performance.now() < deadline ? text : null;
    } catch {
      proc.kill("SIGKILL");
      reader.releaseLock();
      void Promise.allSettled([proc.stdout.cancel()]);
      return null;
    }
  } catch {
    return null;
  }
}

/** The working tree `cwd` is in; null outside a repository or without git. */
export async function gitStatus(cwd: string): Promise<GitInfo | null> {
  const text = await statusOutput(cwd, "--porcelain=v2");
  return text === null ? null : parseStatus(text);
}
