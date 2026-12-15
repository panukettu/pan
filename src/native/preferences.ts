import nodePath from "node:path";

import { isJson, type Json, jsonText, withSchema } from "../shared/config.ts";
import type { ConfigPatch } from "../types.ts";

/** The file with the patch's keys set, a `parent.key` one inside its parent beside the parent's other keys. */
function patched(raw: Json, patch: ConfigPatch) {
  const next = { ...raw };
  for (const [key, value] of Object.entries(patch)) {
    const [parent = key, child] = key.split(".");
    const own = next[parent];
    next[parent] = child ? childPatched(isJson(own) ? own : {}, child, value) : value;
  }
  return next;
}

/** `own` with `child` set; null removes it, and the parent with its last child. */
function childPatched(own: Json, child: string, value: unknown) {
  const kept = Object.entries(own).filter(([key]) => key !== child);
  const next = value === null ? kept : [...kept, [child, value]];
  return next.length > 0 ? Object.fromEntries(next) : null;
}

/** Sets the patch's keys in the config file (null removes one), keeping the rest of it as it is. */
export async function saveConfig(home: string, patch: ConfigPatch) {
  const file = Bun.file(nodePath.join(home, "config.json"));
  const exists = await file.exists();
  if (!exists && Object.values(patch).every((value) => value === null)) {
    return;
  }
  const raw: Json = exists ? await file.json() : {};
  const next = Object.entries(patched(raw, patch)).filter(([, value]) => value !== null);
  await Bun.write(file, jsonText(withSchema(Object.fromEntries(next))));
}
