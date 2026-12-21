import { rename } from "node:fs/promises";
import nodePath from "node:path";

import type { TuiStore } from "./state.ts";

const EMPTY: TuiStore = { categorized: false, categories: {}, categoryColors: {} };

function storePath(home: string) {
  return nodePath.join(home, "tui.json");
}

/** What the TUI kept from its last run; nothing kept yet reads as the empty store. */
export async function loadTuiStore(home: string): Promise<TuiStore> {
  const file = Bun.file(storePath(home));
  if (!(await file.exists())) {
    return EMPTY;
  }
  const raw: Partial<TuiStore> = await file.json();
  return { ...EMPTY, ...raw };
}

let saving: Promise<void> = Promise.resolve();

async function writeStore(home: string, text: string) {
  const aside = `${storePath(home)}.${process.pid}.tmp`;
  await Bun.write(aside, text, { createPath: true, mode: 0o600 });
  await rename(aside, storePath(home));
}

async function afterSaving(previous: Promise<void>, home: string, text: string) {
  try {
    await previous;
  } catch {
    // that save's caller got its failure
  }
  await writeStore(home, text);
}

/** One write at a time, each whole: written aside, then renamed over the store. */
export async function saveTuiStore(home: string, store: TuiStore) {
  saving = afterSaving(saving, home, `${JSON.stringify(store, null, 2)}\n`);
  await saving;
}
