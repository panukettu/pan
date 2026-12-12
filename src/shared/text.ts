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

/** Render items as a compact markdown transcript, newest last, within a character budget. */
export function renderTranscript(items: Item[], budget: number) {
  const parts: string[] = [];
  let used = 0;
  const lines = items
    .toReversed()
    .map(renderItem)
    .filter((line) => line.length > 0);
  for (const line of lines) {
    if (used + line.length > budget) {
      parts.push("[… earlier conversation omitted …]");
      break;
    }
    parts.push(line);
    used += line.length;
  }
  return parts.toReversed().join("\n\n");
}

/** Render the start of a transcript within a character budget. */
export function renderTranscriptHead(items: Item[], budget: number) {
  const parts: string[] = [];
  let used = 0;
  const lines = items.map(renderItem).filter((line) => line.length > 0);
  for (const line of lines) {
    if (used + line.length > budget) {
      parts.push(...(parts.length === 0 ? [sliceDetached(line, budget)] : []));
      break;
    }
    parts.push(line);
    used += line.length;
  }
  return parts.join("\n\n");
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
