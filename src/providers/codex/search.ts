import type { Database } from "bun:sqlite";

import { itemMatches, likePattern } from "../../core/search.ts";
import { openReadOnly } from "../../core/sqlite.ts";
import { parseJson, wire } from "../../shared/wire.ts";
import type { Item, NativeMatch, NativeSearch } from "../../types.ts";
import { mapItem } from "./items.ts";
import type { ThreadItem } from "./protocol/v2/ThreadItem.ts";
import { latestDb } from "./store.ts";

const HISTORY_DB = /^thread_history_(?<ver>\d+)\.sqlite$/u;

/** A thread's messages whose stored JSON may hold the text, oldest first. */
const MESSAGES_SQL = `SELECT created_at_ms, item_json FROM thread_items
  WHERE thread_id = ?
    AND item_type IN ('userMessage', 'agentMessage')
    AND item_json LIKE ? ESCAPE '\\'
  ORDER BY rollout_ordinal`;

interface MessageRow {
  created_at_ms: number;
  item_json: string;
}

function rowItem({ created_at_ms: at, item_json: json }: MessageRow): Item[] {
  const parsed = parseJson(json);
  const item = parsed && typeof parsed === "object" ? mapItem(wire<ThreadItem>(parsed)) : null;
  return item ? [{ ...item, at }] : [];
}

function searchHistory(db: Database, { nativeIds, pattern, text, limit }: NativeSearch) {
  const messages = db.query<MessageRow, [string, string]>(MESSAGES_SQL);
  const like = likePattern(JSON.stringify(text).slice(1, -1));
  const found: NativeMatch[] = [];
  for (const nativeId of nativeIds) {
    if (found.length >= limit) {
      break;
    }
    const items = messages.all(nativeId, like).flatMap(rowItem);
    found.push(...itemMatches(nativeId, items, pattern));
  }
  return found;
}

/** Messages from codex's own item store (`thread_history_*.sqlite`); none where a home has no such store. */
export function searchStoredThreads(home: string, search: NativeSearch): NativeMatch[] {
  const file = latestDb(home, HISTORY_DB);
  if (!file) {
    return [];
  }
  const db = openReadOnly(file);
  try {
    return searchHistory(db, search);
  } finally {
    db.close();
  }
}
