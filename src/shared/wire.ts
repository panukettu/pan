/** Treat a value that crossed a process or network boundary as the protocol type it is documented to be. */
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- the caller names the protocol type
export function wire<T>(value: unknown): T {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- protocol boundary
  return value as T;
}

/** Parse one JSON line; malformed input is null. */
export function parseJson(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

export function optionalInt(value: unknown, label: string, min: number) {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < min) {
    throw new Error(`${label} must be an integer >= ${min}`);
  }
  return value;
}
