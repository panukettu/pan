import type { Item } from "../types.ts";

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();

export function sliceDetached(text: string, max: number) {
  return text.length > max ? DECODER.decode(ENCODER.encode(text.slice(0, max))) : text;
}

export function clip(text: string, max: number) {
  const flat = text.replaceAll(/\s+/gu, " ").trim();
  return flat.length > max ? `${sliceDetached(flat, max - 1)}…` : flat;
}

/** The last `max` characters of `text`, never splitting a surrogate pair. */
export function sliceEnd(text: string, max: number) {
  if (max <= 0) {
    return "";
  }
  return text.length > max ? DECODER.decode(ENCODER.encode(text.slice(-max))) : text;
}

/** A rendered item cut to its end within `budget`, its speaker line kept. */
function itemEnd(line: string, budget: number) {
  const cut = line.indexOf("\n") + 1;
  const speaker = line.slice(0, cut);
  return `${speaker}…${sliceEnd(line.slice(cut), budget - speaker.length - 1)}`;
}

export interface TranscriptSplit {
  /** older rendered entries omitted because they exceeded `budget` */
  omitted: string;
  /** newest rendered entries kept verbatim within `budget` */
  kept: string;
  truncated: boolean;
}

function keptFrom(lines: string[], budget: number) {
  let used = 0;
  let cut = lines.length;
  while (cut > 0 && used + (lines[cut - 1]?.length ?? 0) <= budget) {
    cut -= 1;
    used += lines[cut]?.length ?? 0;
  }
  return cut;
}

function keptText(lines: string[], cut: number, budget: number) {
  if (cut < lines.length) {
    return lines.slice(cut).join("\n\n");
  }
  const last = lines.at(-1);
  return budget > 0 && last ? itemEnd(last, budget) : "";
}

/** Split rendered items into omitted older prefix and newest verbatim tail fitting `budget`. */
export function splitTranscript(items: Item[], budget: number): TranscriptSplit {
  const lines = items.map(renderItem).filter((line) => line.length > 0);
  const cut = keptFrom(lines, budget);
  if (cut === 0) {
    return { omitted: "", kept: lines.join("\n\n"), truncated: false };
  }
  const omittedEnd = cut === lines.length && budget > 0 ? cut - 1 : cut;
  return {
    omitted: lines.slice(0, omittedEnd).join("\n\n"),
    kept: keptText(lines, cut, budget),
    truncated: true,
  };
}

/**
 * Render items as a compact markdown transcript, newest last, within a character budget; a newest item longer than
 * the budget keeps its speaker and end.
 */
export function renderTranscript(items: Item[], budget: number, summary?: string | null) {
  const { kept, truncated } = splitTranscript(items, budget);
  if (!truncated) {
    return kept;
  }
  const head = summary?.trim()
    ? `[Summary of earlier conversation]\n${summary.trim()}`
    : "[… earlier conversation omitted …]";
  return kept ? `${head}\n\n${kept}` : head;
}

/** How many `lines` from the first fit `budget`: always the first, cut to it when longer. */
function fitting(lines: string[], budget: number) {
  let used = 0;
  const over = lines.findIndex((line, i) => {
    used += line.length;
    return i > 0 && used > budget;
  });
  return over === -1 ? lines.length : over;
}

/** A transcript around `items[index]`: half the budget for what led to it, the rest from it on. */
export function renderAround(items: Item[], index: number, budget: number) {
  const room = Math.ceil(budget / 2);
  const before = renderTranscript(items.slice(0, index), budget - room);
  const lines = items.slice(index).map(renderItem).filter(Boolean);
  const count = fitting(lines, room);
  const [first = "", ...rest] = lines.slice(0, count);
  const cut = first.length > room ? `${sliceDetached(first, room)}…` : first;
  const after = count < lines.length ? "[… later conversation omitted …]" : "";
  return [before, cut, ...rest, after].filter(Boolean).join("\n\n");
}

function renderItem(item: Item) {
  if (item.kind === "user") {
    return `### User\n${item.text}`;
  }
  if (item.kind === "assistant") {
    return `### Assistant\n${item.text}`;
  }
  if (item.kind === "tool") {
    return `- tool \`${item.name}\` ${item.summary} (${item.status})`;
  }
  return "";
}
