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

interface TranscriptMatch {
  index: number;
  start: number;
  end: number;
}

function centered(line: string, match: TranscriptMatch, budget: number) {
  if (line.length <= budget) {
    return line;
  }
  const cut = line.indexOf("\n") + 1;
  const speaker = budget > cut ? line.slice(0, cut) : "";
  const text = line.slice(cut);
  const room = budget - speaker.length;
  const mid = Math.floor((match.start + match.end - room) / 2);
  const from = Math.max(0, Math.min(mid, text.length - room));
  const to = from + room;
  const left = from > 0 && from < match.start ? "…" : "";
  const right = to < text.length && to > match.end ? "…" : "";
  return speaker + left + text.slice(from + left.length, to - right.length).toWellFormed() + right;
}

function omission(earlier: boolean, room: number) {
  const marker = earlier
    ? "[… earlier conversation omitted …]"
    : "[… later conversation omitted …]";
  return marker.length + 2 <= room ? [marker] : [];
}

/** Whole neighboring messages, nearest first, with separators counted against the budget. */
function neighbors(items: Item[], budget: number, earlier: boolean) {
  const lines = [""];
  let room = budget;
  for (const item of earlier ? items.toReversed() : items) {
    const line = renderItem(item);
    if (line.length + 2 > room) {
      lines.push(...omission(earlier, room));
      break;
    }
    if (line) {
      room -= line.length + 2;
      lines.push(line);
    }
  }
  return (earlier ? lines.toReversed() : lines).join("\n\n");
}

export function renderTail(items: Item[], budget: number) {
  const index = items.findLastIndex((item) => renderItem(item));
  const last = items[index];
  if (!last) {
    return "";
  }
  const line = renderItem(last);
  if (line.length > budget) {
    return budget <= line.indexOf("\n") + 1 ? sliceEnd(line, budget) : itemEnd(line, budget);
  }
  return neighbors(items.slice(0, index), budget - line.length, true) + line;
}

export function renderAround(items: Item[], match: TranscriptMatch, budget: number) {
  const item = items[match.index];
  if (!item) {
    return "";
  }
  const focus = centered(renderItem(item), match, budget);
  const remaining = budget - focus.length;
  if (!remaining) {
    return focus;
  }
  const earlier = items.slice(0, match.index);
  const lead = neighbors(earlier, Math.floor(remaining / 2), true);
  const after = neighbors(items.slice(match.index + 1), remaining - lead.length, false);
  const before =
    after.length < remaining / 2 ? neighbors(earlier, remaining - after.length, true) : lead;
  return before + focus + after;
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
