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

function nearest(items: Item[], at: number) {
  let [best] = items;
  for (const item of at ? items : []) {
    if (best && Math.abs(item.at - at) < Math.abs(best.at - at)) {
      best = item;
    }
  }
  return best;
}

export type HitPlace = Pick<TranscriptHit, "kind" | "at" | "excerpt" | "start" | "end">;

/**
 * The id of the message a hit came from in `items`: the one of its kind holding its excerpt, nearest its time; a
 * transcript that words it differently falls back to a message with the matched text. Null when none has it.
 */
export function locateHit(items: Item[], hit: HitPlace): string | null {
  const same = items.filter((item) => item.kind === hit.kind);
  const exact = messagesWith(same, hit.excerpt);
  const found =
    exact.length > 0 ? exact : messagesWith(items, hit.excerpt.slice(hit.start, hit.end));
  return nearest(found, hit.at)?.id ?? null;
}
