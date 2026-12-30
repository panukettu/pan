const DEFAULT_WAIT_SEC = 300;
const MAX_WAIT_SEC = 600;

export function waitTimeoutMs(timeoutSec: number | undefined) {
  const sec = timeoutSec ?? DEFAULT_WAIT_SEC;
  if (!Number.isFinite(sec) || sec <= 0) {
    throw new Error(`timeoutSec must be a positive number, got ${String(timeoutSec)}`);
  }
  return Math.min(sec, MAX_WAIT_SEC) * 1000;
}

/** Cancelling one caller leaves the work running: others may share it. */
export async function waitFor<T>(work: Promise<T>, signal?: AbortSignal) {
  if (!signal) {
    return work;
  }
  signal.throwIfAborted();
  const cleanup = new AbortController();
  const cancelled = new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { signal: cleanup.signal });
  });
  try {
    return await Promise.race([work, cancelled]);
  } finally {
    cleanup.abort();
  }
}
