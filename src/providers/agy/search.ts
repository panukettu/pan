import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";

import { likePattern } from "../../core/search.ts";
import { openReadOnly } from "../../core/sqlite.ts";
import { stripBridgeNote } from "../../shared/bridge.ts";
import { SESSION_HITS } from "../../shared/transcript-search.ts";
import { parseJson } from "../../shared/wire.ts";
import type { NativeMatch, NativeSearch } from "../../types.ts";

/** agy's own search index: per chunk of a conversation, its user and agent text and where each step starts. */
const CHUNKS_SQL = `SELECT conversation_id AS id,
    CAST(user_step_byte_offsets AS TEXT) AS userSteps, user_body AS userBody,
    CAST(agent_step_byte_offsets AS TEXT) AS agentSteps, agent_body AS agentBody
  FROM conversations_fts
  WHERE user_body LIKE ?1 ESCAPE '\\' OR agent_body LIKE ?1 ESCAPE '\\'
  ORDER BY CAST(chunk_index AS INTEGER)`;

interface ChunkRow {
  id: string;
  userSteps: string | null;
  userBody: string;
  agentSteps: string | null;
  agentBody: string;
}

interface Step extends Pick<NativeMatch, "kind" | "text"> {
  index: number;
}

/** `[[step, byteOffset], …]` as agy writes it; a chunk without offsets is one step. */
function offsetsOf(raw: string | null): [number, number][] {
  const parsed = parseJson(raw ?? "");
  return Array.isArray(parsed) && parsed.length > 0 ? parsed : [[0, 0]];
}

function stepsOf(kind: Step["kind"], body: string, rawOffsets: string | null): Step[] {
  const bytes = Buffer.from(body);
  const offsets = offsetsOf(rawOffsets);
  return offsets.map(([index, from], i) => {
    const text = bytes.subarray(from, offsets[i + 1]?.[1] ?? bytes.length).toString();
    return { kind, index, text: kind === "user" ? stripBridgeNote(text.trim()) : text.trim() };
  });
}

function rowSteps(row: ChunkRow, pattern: RegExp) {
  return [
    ...stepsOf("user", row.userBody, row.userSteps),
    ...stepsOf("assistant", row.agentBody, row.agentSteps),
  ]
    .filter((step) => pattern.test(step.text))
    .toSorted((a, b) => a.index - b.index);
}

function searchIndex(db: Database, { nativeIds, pattern, text, limit }: NativeSearch) {
  const rows = db.query<ChunkRow, [string]>(CHUNKS_SQL).all(likePattern(text));
  const byId = Map.groupBy(rows, (row) => row.id);
  const found: NativeMatch[] = [];
  for (const nativeId of nativeIds) {
    if (found.length >= limit) {
      break;
    }
    const steps = (byId.get(nativeId) ?? []).flatMap((row) => rowSteps(row, pattern));
    found.push(
      ...steps
        .slice(0, SESSION_HITS)
        .map(({ kind, text: step }) => ({ nativeId, kind, at: 0, text: step })),
    );
  }
  return found;
}

/** Messages from agy's own full-text index in `conversation_summaries.db`; it records no times. */
export function searchSummaries(path: string, search: NativeSearch): NativeMatch[] {
  if (!existsSync(path)) {
    return [];
  }
  const db = openReadOnly(path);
  try {
    return searchIndex(db, search);
  } finally {
    db.close();
  }
}
