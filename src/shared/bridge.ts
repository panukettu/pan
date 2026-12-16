import type { Item } from "../types.ts";

export const BRIDGE_INSTRUCTIONS =
  "You are running inside pan with pan's MCP tools attached. When asked to use, delegate to, review with, consult, or hand off to another agent (claude, codex, agy, …), use pan's MCP tools (`start_sessions` for tracked child sessions, `ask_agents` for a quick read-only opinion, `handoff` to transfer the task) — never run the `claude`, `codex`, or `agy` CLIs from your shell.";

const BRIDGE_OPEN = "<pan-bridge>";
const BRIDGE_CLOSE = "</pan-bridge>";
const BRIDGE_BLOCK = /(?:\n\n)?<pan-bridge>\n[\s\S]*?\n<\/pan-bridge>$/u;
const BRIDGE_PREVIEW = /\s*<pan-bridge>(?:\n[\s\S]*)?$/u;

export function appendBridgeNote(text: string) {
  const block = `${BRIDGE_OPEN}\n${BRIDGE_INSTRUCTIONS}\n${BRIDGE_CLOSE}`;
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
