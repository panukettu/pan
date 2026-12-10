import nodePath from "node:path";

/** The published schema of `config.json`; editors fetch it from the repository. */
export const SCHEMA_URL =
  "https://raw.githubusercontent.com/panukettu/pan/main/schemas/config.schema.json";

type Json = Record<string, unknown>;

function configFile(home: string) {
  return Bun.file(nodePath.join(home, "config.json"));
}

async function readJson(home: string): Promise<Json> {
  const file = configFile(home);
  return (await file.exists()) ? file.json() : {};
}

/** The config with its `$schema` first. */
export function withSchema(config: Json) {
  return { $schema: SCHEMA_URL, ...config };
}

/** The TUI's list filter at start: the config's `filter`, else none. */
export async function readFilter(home: string) {
  const { filter } = await readJson(home);
  return typeof filter === "string" ? filter : "";
}

/** Sets (null: removes) the TUI's default filter in the config file, keeping the rest of it as it is. */
export async function saveFilter(home: string, filter: string | null) {
  const { filter: _old, ...rest } = await readJson(home);
  const next = withSchema({ ...rest, ...(filter === null ? {} : { filter }) });
  await Bun.write(configFile(home), `${JSON.stringify(next, null, 2)}\n`);
}
