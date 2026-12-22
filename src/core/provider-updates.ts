import { addAbortListener } from "node:events";
import { homedir } from "node:os";

import type { Subprocess } from "bun";

import { headlessEnv } from "../shared/env.ts";
import type { ProviderId } from "../types.ts";
import { DETACHED, raceTimeout, terminate } from "./proc.ts";

export const PROVIDER_CLIS: readonly ProviderId[] = ["codex", "agy", "claude"];
const UPDATE_TIMEOUT_MS = 120_000;
const UPDATE_GRACE_MS = 500;

function hostOptions() {
  return { cwd: homedir(), env: headlessEnv(process.env) };
}

async function readVersion(probe: Subprocess<"ignore", "pipe", "pipe">, host?: AbortSignal) {
  using _cancel = host && addAbortListener(host, () => terminate(probe, "SIGKILL"));
  const output = Promise.all([
    probe.exited,
    new Response(probe.stdout).text(),
    new Response(probe.stderr).text(),
  ]);
  try {
    const [code, stdout, stderr] = await raceTimeout(output, 5000);
    if (code !== 0) {
      return null;
    }
    return /\d+(?:\.\d+)+(?:[-+][\w.-]+)?/u.exec(`${stdout}\n${stderr}`)?.[0] ?? null;
  } catch {
    terminate(probe, "SIGKILL");
    await probe.exited;
    return null;
  }
}

export async function providerVersion(bin: string, host?: AbortSignal) {
  try {
    host?.throwIfAborted();
    const probe = Bun.spawn([bin, "--version"], {
      ...(host ? hostOptions() : {}),
      stdio: ["ignore", "pipe", "pipe"],
      detached: DETACHED,
      killSignal: "SIGKILL",
      maxBuffer: 64 * 1024,
    });
    return await readVersion(probe, host);
  } catch {
    return null;
  }
}

function updateError(provider: ProviderId, reason: string) {
  return new Error(
    `${provider} update ${reason}. Run \`${provider} update\` in a terminal on that host.`,
  );
}

function spawnUpdate(provider: ProviderId) {
  const bin = Bun.which(provider);
  if (!bin) {
    throw new Error(`${provider} is not installed on the host PATH`);
  }
  try {
    return Bun.spawn([bin, "update"], {
      ...hostOptions(),
      stdio: ["ignore", "ignore", "ignore"],
      detached: DETACHED,
    });
  } catch {
    throw updateError(provider, "failed to start");
  }
}

async function stopUpdate(child: Subprocess) {
  terminate(child, "SIGTERM");
  await Bun.sleep(UPDATE_GRACE_MS);
  terminate(child, "SIGKILL");
  await child.exited;
}

export async function updateOnHost(provider: ProviderId, shutdown: AbortSignal) {
  const child = spawnUpdate(provider);
  const stop = AbortSignal.any([shutdown, AbortSignal.timeout(UPDATE_TIMEOUT_MS)]);
  let stopping: Promise<void> | undefined;
  using _cancel = addAbortListener(stop, () => {
    stopping = stopUpdate(child);
  });
  const code = await child.exited;
  if (stop.aborted) {
    await stopping;
    if (shutdown.aborted) {
      throw new Error("pan is shutting down");
    }
    throw updateError(provider, "timed out");
  }
  if (code !== 0) {
    throw updateError(provider, `failed (exit ${code})`);
  }
}
