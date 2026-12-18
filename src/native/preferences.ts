import nodePath from "node:path";

import { isJson, type Json, jsonText, withSchema } from "../shared/config.ts";
import type { ConfigPatch } from "../types.ts";

/** An absent handyman model restores the built-in Claude model. Null uses the profile's default. */
function removes(key: string, value: unknown) {
  return value === null && key !== "handyman.model";
}

/** The file with the patch's keys set, a `parent.key` one inside its parent beside the parent's other keys. */
function patched(raw: Json, patch: ConfigPatch) {
  const next = { ...raw };
  for (const [key, value] of Object.entries(patch)) {
    const [parent = key, child] = key.split(".");
    const own = next[parent];
    const change = removes(key, value) ? undefined : value;
    next[parent] = child ? childPatched(isJson(own) ? own : {}, child, change) : change;
  }
  return next;
}

function childPatched(own: Json, child: string, value: unknown) {
  const kept = Object.entries(own).filter(([key]) => key !== child);
  const next = value === undefined ? kept : [...kept, [child, value]];
  return next.length > 0 ? Object.fromEntries(next) : undefined;
}

export async function saveConfig(home: string, patch: ConfigPatch) {
  const file = Bun.file(nodePath.join(home, "config.json"));
  const exists = await file.exists();
  if (!exists && Object.entries(patch).every(([key, value]) => removes(key, value))) {
    return;
  }
  const raw: Json = exists ? await file.json() : {};
  await Bun.write(file, jsonText(withSchema(patched(raw, patch))));
}
