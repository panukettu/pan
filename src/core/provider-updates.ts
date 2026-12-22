import type { Subprocess } from "bun";

import { headlessEnv } from "../shared/env.ts";
import type { ProviderId } from "../types.ts";
import { DETACHED, raceTimeout, terminate } from "./proc.ts";

export const PROVIDER_CLIS: readonly ProviderId[] = ["codex", "agy", "claude"];
const UPDATE_TIMEOUT_MS = 120_000;

async function bounded<T>(child: Subprocess, result: Promise<T>, ms: number, message?: string) {
  try {
    return await raceTimeout(result, ms, message);
  } catch (error) {
    terminate(child, "SIGKILL");
    throw error;
  }
}

export async function providerVersion(bin: string) {
  try {
    const probe = Bun.spawn([bin, "--version"], {
      stdio: ["ignore", "pipe", "pipe"],
      detached: DETACHED,
      killSignal: "SIGKILL",
      maxBuffer: 64 * 1024,
    });
    const output = Promise.all([
      probe.exited,
      new Response(probe.stdout).text(),
      new Response(probe.stderr).text(),
    ]);
    const [code, stdout, stderr] = await bounded(probe, output, 5000);
    if (code !== 0) {
      return null;
    }
    return /\d+(?:\.\d+)+(?:[-+][\w.-]+)?/u.exec(`${stdout}\n${stderr}`)?.[0] ?? null;
  } catch {
    return null;
  }
}

function spawnUpdate(provider: ProviderId) {
  const bin = Bun.which(provider);
  if (!bin) {
    throw new Error(`${provider} is not installed on the host PATH`);
  }
  try {
    return Bun.spawn([bin, "update"], {
      env: headlessEnv(process.env, { CI: "1" }),
      stdio: ["ignore", "ignore", "ignore"],
      detached: DETACHED,
    });
  } catch {
    throw new Error(`${provider} update failed to start`);
  }
}

export async function updateOnHost(provider: ProviderId) {
  const child = spawnUpdate(provider);
  const code = await bounded(
    child,
    child.exited,
    UPDATE_TIMEOUT_MS,
    `${provider} update timed out`,
  );
  if (code !== 0) {
    throw new Error(`${provider} update failed (exit ${code})`);
  }
}
