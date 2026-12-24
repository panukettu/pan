import type { DraftStore } from "../native/categories.ts";
import type { SavedDraft } from "../shared/drafts.ts";

type Drafts = Record<string, SavedDraft>;
export type DraftChange = [id: string, draft: SavedDraft | null];

export interface DraftNews {
  changed: DraftChange[];
  /** other windows' drafts this one's saves replaced unseen */
  replaced: SavedDraft[];
}

function encoded(drafts: Drafts) {
  return new Map(Object.entries(drafts).map(([id, draft]) => [id, JSON.stringify(draft)]));
}

function note(values: Map<string, string>, id: string, value: string | undefined) {
  if (value === undefined) {
    values.delete(id);
  } else {
    values.set(id, value);
  }
}

/** One window's side of the drafts all windows share: it writes only what it changed. */
export class DraftSync {
  private readonly store: DraftStore;
  /** what this window last saved or took in; a draft that differs was edited here */
  private readonly synced: Map<string, string>;
  /** what the table last held; a draft dropped for the limits is only in `synced` */
  private readonly shared: Map<string, string>;

  private readonly replaced: SavedDraft[] = [];

  constructor(store: DraftStore) {
    this.store = store;
    this.synced = store.read();
    this.shared = new Map(this.synced);
  }

  drafts(): Drafts {
    return Object.fromEntries([...this.synced].map(([id, value]) => [id, JSON.parse(value)]));
  }

  save(drafts: Drafts) {
    const next = encoded(drafts);
    const put = [...next].filter(([id, value]) => value !== this.synced.get(id));
    const gone = [...this.synced.keys()].filter((id) => !next.has(id));
    if (!put.length && !gone.length) {
      return;
    }
    const remove = [...this.shared].filter(([id]) => gone.includes(id));
    const { dropped, held } = this.store.save({ put, remove });
    this.noteReplaced(held, next);
    for (const id of [...gone, ...put.map(([key]) => key)]) {
      this.settle(id, next.get(id));
    }
    for (const [id, value] of dropped) {
      this.noteDropped(id, value);
    }
  }

  /** A dropped draft stays in this window, unless another one had changed it. */
  private noteDropped(id: string, value: string) {
    if (value === this.shared.get(id)) {
      this.shared.delete(id);
    }
  }

  private noteReplaced(held: Map<string, string>, next: Map<string, string>) {
    for (const [id, value] of held) {
      if (value !== this.shared.get(id) && value !== next.get(id)) {
        this.replaced.push(JSON.parse(value));
      }
    }
  }

  /** What other windows changed, except in the drafts edited here since the last sync. */
  refresh(drafts: Drafts): DraftNews {
    const next = encoded(drafts);
    const rows = this.store.read();
    const ids = [...new Set([...rows.keys(), ...this.shared.keys()])].filter(
      (id) => rows.get(id) !== this.shared.get(id) && next.get(id) === this.synced.get(id),
    );
    const changed = ids.map((id): DraftChange => {
      const value = rows.get(id);
      this.settle(id, value);
      return [id, value === undefined ? null : JSON.parse(value)];
    });
    return { changed, replaced: this.replaced.splice(0) };
  }

  private settle(id: string, value: string | undefined) {
    note(this.synced, id, value);
    note(this.shared, id, value);
  }
}
