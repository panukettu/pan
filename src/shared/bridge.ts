import type { Item, WaitEntry } from "../types.ts";

/** How the message that brings a session its workers' results begins. */
const WORKER_UPDATE = "[pan] worker update:";
const UPDATE_BANNER = /^\[pan\] worker update:(?: \(automatic turn (?<chain>\d+)\))?\n/u;

export function updateBanner(entries: readonly WaitEntry[]) {
  const chain = entries.length > 0 ? Math.min(...entries.map((entry) => entry.chain ?? 0)) : 0;
  return `${WORKER_UPDATE}${chain > 0 ? ` (automatic turn ${chain})` : ""}\n`;
}

export function isWorkerUpdate(text: string) {
  return UPDATE_BANNER.test(text);
}

/** The shortest chain of automatic turns that led to these updates; null if another message is among them. */
export function chainOf(asks: string[]) {
  if (asks.length === 0) {
    return null;
  }
  const counts = asks.map((ask) => {
    const match = UPDATE_BANNER.exec(ask);
    return match ? Number(match.groups?.["chain"] ?? 0) : null;
  });
  return counts.every((n) => n !== null) ? Math.min(...counts) : null;
}

const BRIDGE_OPEN = "<pan-bridge>";
const BRIDGE_CLOSE = "</pan-bridge>";
const BRIDGE_BLOCK = /(?:^|\n\n)<pan-bridge>\n(?:(?!<\/pan-bridge>)[\s\S])*\n<\/pan-bridge>$/u;
const BRIDGE_PREVIEW = /\s*<pan-bridge>(?:\s(?:(?!<\/pan-bridge>)[\s\S])*)?(?:<\/pan-bridge>)?$/u;

/** A hidden instruction carried by a provider turn, including the Agy bridge fallback. */
export function appendBridgeNote(text: string, instructions: string) {
  const block = `${BRIDGE_OPEN}\n${instructions}\n${BRIDGE_CLOSE}`;
  return text ? `${text}\n\n${block}` : block;
}

export function stripBridgeNote(raw: string) {
  let text = raw;
  while (text.endsWith(BRIDGE_CLOSE)) {
    const stripped = text.replace(BRIDGE_BLOCK, "");
    if (stripped === text) {
      break;
    }
    text = stripped;
  }
  return text;
}

export function stripBridgePreview(text: string) {
  return stripBridgeNote(text).replace(BRIDGE_PREVIEW, "");
}

export function stripBridgeNoteItem(item: Item): Item {
  if (item.kind !== "user") {
    return item;
  }
  const text = stripBridgeNote(item.text);
  return text === item.text ? item : { ...item, text };
}
