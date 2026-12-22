import { addAbortListener } from "node:events";
import { homedir } from "node:os";

import type { Subprocess } from "bun";

import { headlessEnv } from "../shared/env.ts";
import type { ProviderId } from "../types.ts";
import { DETACHED, raceTimeout, run, terminate } from "./proc.ts";

export const PROVIDER_CLIS: readonly ProviderId[] = ["codex", "agy", "claude"];
const PROBE_TIMEOUT_MS = 5000;
const UPDATE_TIMEOUT_MS = 120_000;
const UPDATE_GRACE_MS = 500;

export async function providerVersion(bin: string) {
  try {
    const probe = run([bin, "--version"], { cwd: homedir(), timeoutMs: PROBE_TIMEOUT_MS });
    // A helper can hold the pipes open after the probe itself is killed.
    const { code, stdout, stderr } = await raceTimeout(probe, PROBE_TIMEOUT_MS);
    const version = /\d+(?:\.\d+)+(?:[-+][\w.-]+)?/u.exec(`${stdout}\n${stderr}`);
    return code === 0 ? (version?.[0] ?? null) : null;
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
      cwd: homedir(),
      env: headlessEnv(process.env),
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
