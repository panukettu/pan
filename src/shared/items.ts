import type { Item, PendingPrompt } from "../types.ts";
import { clip } from "./text.ts";

const PROMPT_MAX = 160;

/** The message of a turn that compacts the context, which says nothing about the work. */
export function isCompaction(item: Item) {
  return item.kind === "user" && item.text.trim() === "/compact";
}

export function promptSummary({ title, detail }: PendingPrompt) {
  const line = detail.split("\n").find((l) => l.trim()) ?? "";
  return clip(line ? `${title}: ${line}` : title, PROMPT_MAX);
}
