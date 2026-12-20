import type { Item } from "../types.ts";

const BRIDGE_OPEN = "<pan-bridge>";
const BRIDGE_CLOSE = "</pan-bridge>";
const BRIDGE_BLOCK = /(?:\n\n)?<pan-bridge>\n[\s\S]*?\n<\/pan-bridge>$/u;
const BRIDGE_PREVIEW = /\s*<pan-bridge>(?:\n[\s\S]*)?$/u;

/** Fallback for Agy hosts that cannot append `bridge.instructions` to the system prompt. */
export function appendBridgeNote(text: string, instructions: string) {
  const block = `${BRIDGE_OPEN}\n${instructions}\n${BRIDGE_CLOSE}`;
  return text ? `${text}\n\n${block}` : block;
}

export function stripBridgeNote(text: string) {
  return text.replace(BRIDGE_BLOCK, "");
}

export function stripBridgePreview(text: string) {
  return text.replace(BRIDGE_PREVIEW, "");
}

export function stripBridgeNoteItem(item: Item): Item {
  if (item.kind !== "user") {
    return item;
  }
  const text = stripBridgeNote(item.text);
  return text === item.text ? item : { ...item, text };
}
