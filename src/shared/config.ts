export type Json = Record<string, unknown>;

export function isJson(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function jsonText(value: unknown) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/** The published schema of `config.json`; editors fetch it from the repository. */
export const SCHEMA_URL =
  "https://raw.githubusercontent.com/panukettu/pan/main/schemas/config.schema.json";

export function withSchema<T extends Json>(config: T) {
  return { $schema: SCHEMA_URL, ...config };
}
