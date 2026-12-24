import { rename } from "node:fs/promises";
import nodePath from "node:path";

import { categoryStore, draftStore } from "../native/categories.ts";
import { categoryPatch } from "../shared/categories.ts";
import type { SavedDraft } from "../shared/drafts.ts";
import { DraftSync } from "./draft-sync.ts";
import type { TuiStore } from "./state.ts";

function storePath(home: string) {
  return nodePath.join(home, "tui.json");
}

export async function tuiPersistence(home: string) {
  const sync = await categoryStore(home);
  const shared = new DraftSync(await draftStore(home));
  const file = Bun.file(storePath(home));
  const saved: Partial<TuiStore> = (await file.exists()) ? await file.json() : {};
  const drafts = shared.drafts();
  let current = sync();
  let categorized = saved.categorized ?? false;
  return {
    store: { categorized, ...(Object.keys(drafts).length && { drafts }), ...current },
    refreshCategories: () => {
      current = sync();
      return current;
    },
    refreshDrafts: (held: Record<string, SavedDraft>) => shared.refresh(held),
    saveStore: async (store: TuiStore) => {
      const patch = categoryPatch(current, store);
      if (patch) {
        sync(patch);
        current = store;
      }
      shared.save(store.drafts ?? {});
      if (store.categorized !== categorized) {
        ({ categorized } = store);
        await saveTuiStore(home, { categorized });
      }
    },
  };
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
async function saveTuiStore(home: string, store: Pick<TuiStore, "categorized">) {
  saving = afterSaving(saving, home, `${JSON.stringify(store, null, 2)}\n`);
  await saving;
}
