import type { Item, TextItem, TranscriptHit } from "../types.ts";

export const MIN_QUERY = 2;
/** most hits one session contributes, oldest first */
export const SESSION_HITS = 3;

const BEFORE = 60;
const AFTER = 100;

/** Matches `text` literally whatever its case, as find in a transcript does. */
export function searchPattern(text: string) {
  return new RegExp(RegExp.escape(text), "iu");
}

function flat(text: string) {
  return text.replaceAll(/\s+/gu, " ");
}

/** A cut at `index` moved past the second half of a surrogate pair. */
function boundary(text: string, index: number) {
  const code = text.charCodeAt(index);
  return code >= 0xdc_00 && code <= 0xdf_ff ? index + 1 : index;
}

export type Excerpt = Pick<TranscriptHit, "excerpt" | "start" | "end">;

function cutMark(left: string) {
  return left.trim() ? "…" : "";
}

/** The text around the first match on one line, `…` where it is cut; null without a match. */
export function excerptOf(text: string, pattern: RegExp): Excerpt | null {
  const match = pattern.exec(text);
  if (!match) {
    return null;
  }
  const matchEnd = match.index + match[0].length;
  const from = boundary(text, Math.max(0, match.index - BEFORE));
  const to = boundary(text, Math.min(text.length, matchEnd + AFTER));
  const lead = cutMark(text.slice(0, from));
  const head = flat(text.slice(from, match.index)).trimStart();
  const found = flat(match[0]);
  const tail = flat(text.slice(matchEnd, to)).trimEnd() + cutMark(text.slice(to));
  const start = lead.length + head.length;
  return { excerpt: `${lead}${head}${found}${tail}`, start, end: start + found.length };
}

function isMessage(item: Item): item is TextItem {
  return item.kind === "user" || item.kind === "assistant";
}

/** The user and agent messages holding `text` on one line, whatever its case. */
export function messagesWith(items: Item[], text: string) {
  const pattern = searchPattern(flat(text.replace(/^…/u, "").replace(/…$/u, "")));
  return items.filter((item) => isMessage(item) && pattern.test(flat(item.text)));
}

/** The messages nearest `at`, in transcript order; every one where the hit has no time. */
function nearest(items: Item[], at: number) {
  if (!at) {
    return items;
  }
  const gap = Math.min(...items.map((item) => Math.abs(item.at - at)));
  return items.filter((item) => Math.abs(item.at - at) === gap);
}

export type HitPlace = Pick<TranscriptHit, "kind" | "at" | "excerpt" | "start" | "end">;

/** The messages of `hit`'s kind, those whose own excerpt is the hit's to the letter first, then any holding it. */
function candidates(items: Item[], hit: HitPlace) {
  const same = items.filter((item) => item.kind === hit.kind);
  const pattern = searchPattern(hit.excerpt.slice(hit.start, hit.end));
  const exact = same.filter(
    (item) => isMessage(item) && excerptOf(item.text, pattern)?.excerpt === hit.excerpt,
  );
  return exact.length > 0 ? exact : messagesWith(same, hit.excerpt);
}

/**
 * The id of the message a hit came from in `items`: the one of its kind whose excerpt is the hit's, else that holds
 * it, nearest its time; a transcript that words it differently falls back to a message with the matched text. Hits
 * alike in all of that come from such messages in order: `nth` is how many alike hits come before this one. Null
 * when none has it.
 */
export function locateHit(items: Item[], hit: HitPlace, nth = 0): string | null {
  const exact = candidates(items, hit);
  const found =
    exact.length > 0 ? exact : messagesWith(items, hit.excerpt.slice(hit.start, hit.end));
  const near = nearest(found, hit.at);
  return (near[nth] ?? near[0])?.id ?? null;
}
