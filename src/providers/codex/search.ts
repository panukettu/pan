import type { Database } from "bun:sqlite";

import { stripOrchestrator } from "../../core/prompts.ts";
import { likePattern } from "../../core/search.ts";
import { openReadOnly } from "../../core/sqlite.ts";
import { SESSION_HITS } from "../../shared/transcript-search.ts";
import { parseJson, wire } from "../../shared/wire.ts";
import type { NativeMatch, NativeSearch } from "../../types.ts";
import { mapItem } from "./items.ts";
import type { ThreadItem } from "./protocol/v2/ThreadItem.ts";
import { latestDb } from "./store.ts";

const HISTORY_DB = /^thread_history_(?<ver>\d+)\.sqlite$/u;
const YIELD_EVERY = 128;

const MESSAGES_SQL = `SELECT created_at_ms, item_json, rollout_ordinal FROM thread_items
  WHERE thread_id = ?
    AND item_type IN ('userMessage', 'agentMessage')
    AND item_json LIKE ? ESCAPE '\\'
  ORDER BY rollout_ordinal`;

const FIRST_USER_SQL = `SELECT MIN(rollout_ordinal) AS ordinal FROM thread_items
  WHERE thread_id = ? AND item_type = 'userMessage'`;

interface MessageRow {
  created_at_ms: number;
  item_json: string;
  rollout_ordinal: number;
}

function validInput(part: unknown) {
  return (
    part &&
    typeof part === "object" &&
    "type" in part &&
    typeof part.type === "string" &&
    (part.type !== "text" || ("text" in part && typeof part.text === "string"))
  );
}

function storedItem(json: string) {
  const raw = wire<ThreadItem | null>(parseJson(json));
  if (raw?.type === "agentMessage" && typeof raw.text === "string") {
    return mapItem(raw);
  }
  if (raw?.type === "userMessage" && Array.isArray(raw.content) && raw.content.every(validInput)) {
    return mapItem(raw);
  }
  return null;
}

function rowMessage(
  row: MessageRow,
  nativeId: string,
  firstUser: number | null,
): NativeMatch | null {
  const at = row.created_at_ms;
  if (!Number.isSafeInteger(at) || Number.isNaN(new Date(at).getTime())) {
    return null;
  }
  const item = storedItem(row.item_json);
  if (!item || (item.kind !== "user" && item.kind !== "assistant")) {
    return null;
  }
  const strip = item.kind === "user" && firstUser === row.rollout_ordinal;
  return { nativeId, kind: item.kind, at, text: strip ? stripOrchestrator(item.text) : item.text };
}

async function threadMatches(
  rows: Iterable<MessageRow>,
  nativeId: string,
  first: number | null,
  pattern: RegExp,
) {
  const hits: NativeMatch[] = [];
  let scanned = 0;
  for (const row of rows) {
    const match = rowMessage(row, nativeId, first);
    if (match && pattern.test(match.text)) {
      hits.push(match);
    }
    if (hits.length === SESSION_HITS) {
      break;
    }
    scanned += 1;
    if (scanned % YIELD_EVERY === 0) {
      await Bun.sleep(0);
    }
  }
  return hits;
}

function firstUserOrdinal(db: Database, id: string) {
  return db.query<{ ordinal: number | null }, [string]>(FIRST_USER_SQL).get(id)?.ordinal ?? null;
}

async function searchHistory(db: Database, search: NativeSearch) {
  const messages = db.query<MessageRow, [string, string]>(MESSAGES_SQL);
  const like = likePattern(JSON.stringify(search.text).slice(1, -1));
  const found: NativeMatch[] = [];
  for (const [index, id] of search.nativeIds.entries()) {
    if (found.length >= search.limit) {
      break;
    }
    if (index > 0 && index % YIELD_EVERY === 0) {
      await Bun.sleep(0);
    }
    const first = search.orchestrators?.has(id) ? firstUserOrdinal(db, id) : null;
    found.push(...(await threadMatches(messages.iterate(id, like), id, first, search.pattern)));
  }
  return found.slice(0, search.limit);
}

/** A missing or unreadable item store affects only its own home. */
export async function searchStoredThreads(
  home: string,
  search: NativeSearch,
): Promise<NativeMatch[]> {
  const file = latestDb(home, HISTORY_DB);
  if (!file || search.nativeIds.length === 0) {
    return [];
  }
  let db: Database | undefined;
  try {
    db = openReadOnly(file);
    return await searchHistory(db, search);
  } catch {
    return [];
  } finally {
    db?.close();
  }
}
