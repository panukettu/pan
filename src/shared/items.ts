import type { Item, PendingPrompt } from "../types.ts";
import { clip } from "./text.ts";

const PROMPT_MAX = 160;

/** The message of a turn that compacts the context, which says nothing about the work. */
export function isCompaction(item: Item) {
  return item.kind === "user" && item.text.trim() === "/compact";
}

/** The items without closing `/compact` turns. */
export function beforeCompaction(items: Item[]): Item[] {
  const at = items.findLastIndex((i) => i.kind === "user");
  const last = items[at];
  return last && isCompaction(last) ? beforeCompaction(items.slice(0, at)) : items;
}

/** The most recent user message or tool call and what follows it. */
export function finalItems(all: Item[]) {
  const items = beforeCompaction(all);
  const at = items.findLastIndex((i) => i.kind === "user" || i.kind === "tool");
  return items.slice(Math.max(at, 0));
}

/** Final reply: assistant text after the most recent user message or tool call. */
export function lastReply(items: Item[]) {
  return finalItems(items)
    .flatMap((i) => (i.kind === "assistant" && i.text.trim() ? [i.text] : []))
    .join("\n\n")
    .trim();
}

export function promptSummary({ title, detail }: PendingPrompt) {
  const line = detail.split("\n").find((l) => l.trim()) ?? "";
  return clip(line ? `${title}: ${line}` : title, PROMPT_MAX);
}
