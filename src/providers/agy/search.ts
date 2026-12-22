import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";

import { stripOrchestrator } from "../../core/prompts.ts";
import { likePattern } from "../../core/search.ts";
import { openReadOnly } from "../../core/sqlite.ts";
import { stripBridgeNote } from "../../shared/bridge.ts";
import { SESSION_HITS } from "../../shared/transcript-search.ts";
import { parseJson } from "../../shared/wire.ts";
import type { NativeMatch, NativeSearch } from "../../types.ts";

const CHUNKS_SQL = `SELECT conversation_id AS id, CAST(chunk_index AS INTEGER) AS chunk,
    CAST(user_step_byte_offsets AS TEXT) AS userSteps, user_body AS userBody,
    CAST(agent_step_byte_offsets AS TEXT) AS agentSteps, agent_body AS agentBody
  FROM conversations_fts
  WHERE conversation_id IN (SELECT value FROM json_each(?2))
    AND (user_body LIKE ?1 ESCAPE '\\' OR agent_body LIKE ?1 ESCAPE '\\')
  ORDER BY chunk`;

interface ChunkRow {
  id: string;
  chunk: number;
  userSteps: string | null;
  userBody: string | null;
  agentSteps: string | null;
  agentBody: string | null;
}

interface Step extends Pick<NativeMatch, "kind" | "text"> {
  index: number;
}

type Offset = [number, number];

function isOffset(entry: unknown): entry is Offset {
  return (
    Array.isArray(entry) &&
    entry.length === 2 &&
    entry.every((n) => Number.isSafeInteger(n) && n >= 0)
  );
}

function byteBoundary(bytes: Buffer, from: number) {
  const byte = bytes[from];
  return from === bytes.length || (byte !== undefined && (byte < 128 || byte >= 192));
}

/** Without usable byte boundaries the whole side of the chunk is one message. */
function offsetsOf(raw: string | null, bytes: Buffer): Offset[] {
  const parsed = parseJson(raw ?? "");
  if (!Array.isArray(parsed) || !parsed.every(isOffset) || parsed[0]?.[1] !== 0) {
    return [[0, 0]];
  }
  const valid = parsed.every(
    ([, from], i) => from >= (parsed[i - 1]?.[1] ?? 0) && byteBoundary(bytes, from),
  );
  return valid ? parsed : [[0, 0]];
}

function stepsOf(kind: Step["kind"], body: string | null, rawOffsets: string | null): Step[] {
  if (typeof body !== "string" || !body) {
    return [];
  }
  const bytes = Buffer.from(body);
  const offsets = offsetsOf(rawOffsets, bytes);
  return offsets.map(([index, from], i) => {
    const text = bytes
      .subarray(from, offsets[i + 1]?.[1] ?? bytes.length)
      .toString()
      .trim();
    return { kind, index, text: kind === "user" ? stripBridgeNote(text) : text };
  });
}

function rowSteps(row: ChunkRow, { pattern, orchestrators }: NativeSearch) {
  const users = stepsOf("user", row.userBody, row.userSteps);
  const [first] = users;
  if (first && row.chunk === 0 && orchestrators?.has(row.id)) {
    first.text = stripOrchestrator(first.text);
  }
  return [...users, ...stepsOf("assistant", row.agentBody, row.agentSteps)]
    .filter((step) => pattern.test(step.text))
    .toSorted((a, b) => a.index - b.index);
}

function searchIndex(db: Database, search: NativeSearch) {
  const { nativeIds, text, limit } = search;
  const chunks = db.query<ChunkRow, [string, string]>(CHUNKS_SQL);
  const byId = new Map<string, NativeMatch[]>();
  for (const row of chunks.iterate(likePattern(text), JSON.stringify(nativeIds))) {
    const hits = byId.get(row.id) ?? [];
    if (hits.length < SESSION_HITS) {
      const steps = rowSteps(row, search).slice(0, SESSION_HITS - hits.length);
      hits.push(
        ...steps.map(({ kind, text: message }) => ({
          nativeId: row.id,
          kind,
          at: 0,
          text: message,
        })),
      );
      byId.set(row.id, hits);
    }
  }
  return nativeIds.flatMap((id) => byId.get(id) ?? []).slice(0, limit);
}

/** Messages from agy's own full-text index in `conversation_summaries.db`; it records no times. */
export function searchSummaries(path: string, search: NativeSearch): NativeMatch[] {
  if (!existsSync(path) || search.nativeIds.length === 0) {
    return [];
  }
  const db = openReadOnly(path);
  try {
    return searchIndex(db, search);
  } finally {
    db.close();
  }
}
