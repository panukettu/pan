import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";

import { openReadOnly } from "../../core/sqlite.ts";
import { stripBridgePreview } from "../../shared/bridge.ts";
import type { NativeSession } from "../../types.ts";

export const AGY_SUMMARIES = nodePath.join(
  homedir(),
  ".gemini",
  "antigravity-cli",
  "conversation_summaries.db",
);

const RUNNING_SQL = `SELECT conversation_id AS id FROM conversation_summaries
  WHERE status LIKE '%RUNNING%' OR not_fully_idle = 1`;

const LIST_SQL = `SELECT conversation_id, title, preview, agent_name, parent_conversation_id,
    workspace_uris, last_modified_time, status, not_fully_idle
  FROM conversation_summaries
  WHERE (COALESCE(parent_conversation_id, '') = '' AND (COALESCE(title, '') != '' OR COALESCE(preview, '') != ''))
    OR (COALESCE(parent_conversation_id, '') != '' AND (step_count > 0 OR COALESCE(agent_name, '') != '' OR COALESCE(title, '') != '' OR COALESCE(preview, '') != ''))`;

interface SummaryRow {
  conversation_id: string;
  title: string | null;
  preview: string | null;
  agent_name: string | null;
  parent_conversation_id: string | null;
  workspace_uris: string | null;
  last_modified_time: string | null;
  status: string | null;
  not_fully_idle: number | boolean | null;
}

function firstWorkspace(raw: string | null) {
  if (!raw) {
    return "";
  }
  try {
    const uris: unknown = JSON.parse(raw);
    const first = Array.isArray(uris)
      ? uris.find((u): u is string => typeof u === "string" && u.startsWith("file://"))
      : undefined;
    return first ? fileURLToPath(first) : "";
  } catch {
    return "";
  }
}

function parseTimestamp(raw: string | null) {
  if (!raw) {
    return 0;
  }
  const ms = Date.parse(raw.includes("T") ? raw : raw.replace(" ", "T"));
  return Number.isNaN(ms) ? 0 : ms;
}

function summaryTitle(row: SummaryRow, parent: string | undefined) {
  const fallback = parent ? (row.agent_name ?? "sub-agent") : "(untitled)";
  const preview = row.preview ? stripBridgePreview(row.preview) : "";
  return row.title || preview || fallback;
}

function summarySession(row: SummaryRow): NativeSession {
  const parent = row.parent_conversation_id || undefined;
  return {
    ...(parent ? { parent } : {}),
    nativeId: row.conversation_id,
    title: summaryTitle(row, parent),
    lastMessage: "",
    cwd: firstWorkspace(row.workspace_uris),
    updatedAt: parseTimestamp(row.last_modified_time),
    model: null,
    effort: null,
    context: null,
    busyElsewhere: (row.status ?? "").includes("RUNNING") || Boolean(row.not_fully_idle),
  };
}

/** Conversations listed directly from agy's SQLite index; null when unavailable so callers fall back to ACP. */
export function listSummaries(path: string = AGY_SUMMARIES): NativeSession[] | null {
  if (!existsSync(path)) {
    return null;
  }
  let db: Database | null = null;
  try {
    db = openReadOnly(path);
    return db.query<SummaryRow, []>(LIST_SQL).all().map(summarySession);
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

/** Conversations an agy process reports as running or not fully idle, from agy's own SQLite index. */
export function runningConversations(path: string = AGY_SUMMARIES): Set<string> {
  if (!existsSync(path)) {
    return new Set();
  }
  let db: Database | null = null;
  try {
    db = openReadOnly(path);
    const rows = db.query<{ id: string }, []>(RUNNING_SQL).all();
    return new Set(rows.map((r) => r.id));
  } catch {
    return new Set();
  } finally {
    db?.close();
  }
}
