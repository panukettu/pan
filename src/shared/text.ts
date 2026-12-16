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
function sliceEnd(text: string, max: number) {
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

/**
 * Render items as a compact markdown transcript, newest last, within a character budget; a newest item longer than
 * the budget keeps its speaker and end.
 */
export function renderTranscript(items: Item[], budget: number) {
  const parts: string[] = [];
  let used = 0;
  const lines = items
    .toReversed()
    .map(renderItem)
    .filter((line) => line.length > 0);
  for (const line of lines) {
    if (used + line.length > budget) {
      parts.push(...(parts.length === 0 && budget > 0 ? [itemEnd(line, budget)] : []));
      parts.push("[… earlier conversation omitted …]");
      break;
    }
    parts.push(line);
    used += line.length;
  }
  return parts.toReversed().join("\n\n");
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
