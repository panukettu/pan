/** Cancelling one caller leaves a shared handshake or token refresh running. */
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
