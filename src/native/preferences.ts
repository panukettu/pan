import nodePath from "node:path";

import { jsonText, withSchema } from "../shared/config.ts";
import type { ConfigPatch } from "../types.ts";
type Json = Record<string, unknown>;
/** Sets the patch's keys in the config file (null removes one), keeping the rest of it as it is. */
export async function saveConfig(home: string, patch: ConfigPatch) {
  const file = Bun.file(nodePath.join(home, "config.json"));
  const exists = await file.exists();
  if (!exists && Object.values(patch).every((value) => value === null)) {
    return;
  }
  const raw: Json = exists ? await file.json() : {};
  const next = Object.entries({ ...raw, ...patch }).filter(([, value]) => value !== null);
  await Bun.write(file, jsonText(withSchema(Object.fromEntries(next))));
}
