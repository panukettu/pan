import { EMPTY_DRAFT, type SavedDraft } from "../src/shared/drafts.ts";
import type { Drafts, Held, LaunchTarget, QueueEdit } from "./composer-types.ts";

function without<T>(list: T[], entry: T) {
  return list.filter((other) => other !== entry);
}

export function editDraft(all: Drafts["drafts"], key: string, next: SavedDraft) {
  const { [key]: previous, ...updated } = all;
  if (next === previous) {
    return all;
  }
  return next.text ? { ...updated, [key]: next } : updated;
}

/** Empties the composer a draft is sent from. */
export function take(all: Drafts, held: Held): Drafts {
  const drafts = editDraft(all.drafts, held.key, EMPTY_DRAFT);
  return { ...all, drafts, sending: [...all.sending, held] };
}

export function drop(all: Drafts, held: Held): Drafts {
  return { ...all, sending: without(all.sending, held), kept: without(all.kept, held) };
}

/** Returns a draft to its composer, or keeps it beside newer text there. */
export function giveBack(all: Drafts, held: Held): Drafts {
  const rest = drop(all, held);
  if (all.drafts[held.key]?.text.trim()) {
    return { ...rest, kept: [...rest.kept, held] };
  }
  return { ...rest, drafts: editDraft(all.drafts, held.key, held.draft) };
}

/** Swaps a kept draft with its composer's text. */
export function restore(all: Drafts, held: Held): Drafts {
  const { [held.key]: current, ...drafts } = all.drafts;
  const swapped = giveBack({ ...all, drafts }, held);
  return current?.text.trim() ? giveBack(swapped, { key: held.key, draft: current }) : swapped;
}

/** Text typed during a launch belongs to the session it created, unless its folder or agents were changed since. */
export function follow(all: Drafts, id: string, target: LaunchTarget): Drafts {
  const { "": draft, ...drafts } = all.drafts;
  const launch = all.sending.find(({ key }) => key === "")?.target;
  if (!draft || launch?.cwd !== target.cwd || launch.agents !== target.agents) {
    return all;
  }
  return giveBack({ ...all, drafts }, { key: id, draft });
}

const HELD = /^held:\d+:(?<key>.*)$/su;

/**
 * Drafts as one record to store; the limits drop its first ones. Sessions with nothing held come before held drafts,
 * and the composer edited last ends it.
 */
export function pack({ drafts, sending, kept }: Pick<Drafts, "drafts" | "sending" | "kept">) {
  const held = [...kept, ...sending];
  const recent = new Set(held.map(({ key }) => key));
  const composers = Object.entries(drafts);
  const latest = composers.splice(-1);
  return Object.fromEntries([
    ...composers.filter(([key]) => !recent.has(key)),
    ...held.map(({ key, draft }, n): [string, SavedDraft] => [`held:${n}:${key}`, draft]),
    ...composers.filter(([key]) => recent.has(key)),
    ...latest,
  ]);
}

export function unpack(saved: Drafts["drafts"]): Drafts {
  let all: Drafts = { drafts: {}, sending: [], kept: [], edits: [] };
  const held: Held[] = [];
  for (const [name, draft] of Object.entries(saved)) {
    const key = HELD.exec(name)?.groups?.["key"];
    if (key === undefined) {
      all.drafts[name] = draft;
    } else {
      held.push({ key, draft });
    }
  }
  for (const entry of held) {
    all = giveBack(all, entry);
  }
  return all;
}

function sameEdit(a: QueueEdit, b: QueueEdit) {
  return a.id === b.id && a.message.id === b.message.id;
}

export function closeEdit(all: Drafts, edit: QueueEdit): Drafts {
  return { ...all, edits: all.edits.filter((other) => !sameEdit(other, edit)) };
}

export function setEdit(all: Drafts, edit: QueueEdit): Drafts {
  return { ...all, edits: [...closeEdit(all, edit).edits, edit] };
}
