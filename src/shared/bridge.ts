import type { Item, WaitEntry } from "../types.ts";

/** How the message that brings a session its workers' results begins. */
export const WORKER_UPDATE = "[pan] worker update:\n";
const UPDATE_HEAD = /^## \S+ \(.+, [a-z]+(?:, automatic turn (?<chain>\d+))?\)$/gmu;

export function updateHead({ id, profile, state, chain }: WaitEntry) {
  return `## ${id} (${profile}, ${state}${chain ? `, automatic turn ${chain}` : ""})`;
}

/** The longest chain of automatic turns that led to these updates; null if another message is among them. */
export function chainOf(asks: string[]) {
  const heads = asks.flatMap((ask) => [...ask.matchAll(UPDATE_HEAD)]);
  const automatic = asks.length > 0 && asks.every((ask) => ask.startsWith(WORKER_UPDATE));
  return automatic ? Math.max(0, ...heads.map((h) => Number(h.groups?.["chain"] ?? 0))) : null;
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
