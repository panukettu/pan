import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import nodePath from "node:path";

export const AGY_SUMMARIES = nodePath.join(
  homedir(),
  ".gemini",
  "antigravity-cli",
  "conversation_summaries.db",
);

const RUNNING_SQL = `SELECT conversation_id AS id FROM conversation_summaries
  WHERE status LIKE '%RUNNING%' OR not_fully_idle = 1`;

/** Conversations an agy process reports as running or not fully idle, from agy's own SQLite index. */
export function runningConversations(path: string = AGY_SUMMARIES): Set<string> {
  if (!existsSync(path)) {
    return new Set();
  }
  let db: Database | null = null;
  try {
    db = new Database(path, { readonly: true });
    const rows = db.query<{ id: string }, []>(RUNNING_SQL).all();
    return new Set(rows.map((r) => r.id));
  } catch {
    return new Set();
  } finally {
    db?.close();
  }
}
