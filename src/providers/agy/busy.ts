import type { Database } from "bun:sqlite";
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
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
  return Number.isNaN(ms) || ms <= 0 ? 0 : ms;
}

function transcriptMtime(baseDir: string, id: string) {
  const file = nodePath.join(baseDir, "brain", id, ".system_generated", "logs", "transcript.jsonl");
  try {
    return statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  } catch {
    return 0;
  }
}

function summaryUpdatedAt(row: SummaryRow, baseDir: string, busy: boolean, now: number) {
  const dbTime = parseTimestamp(row.last_modified_time);
  const fileTime = dbTime === 0 || busy ? transcriptMtime(baseDir, row.conversation_id) : 0;
  return Math.max(dbTime, fileTime) || (busy ? now : 0);
}

function summaryTitle(row: SummaryRow, parent: string | undefined) {
  const fallback = parent ? (row.agent_name ?? "sub-agent") : "(untitled)";
  return stripBridgePreview(row.title || row.preview || "") || fallback;
}

function summarySession(row: SummaryRow, baseDir: string, now: number): NativeSession {
  const parent = row.parent_conversation_id || undefined;
  const busyElsewhere = (row.status ?? "").includes("RUNNING") || Boolean(row.not_fully_idle);
  return {
    ...(parent ? { parent } : {}),
    nativeId: row.conversation_id,
    title: summaryTitle(row, parent),
    lastMessage: "",
    cwd: firstWorkspace(row.workspace_uris),
    updatedAt: summaryUpdatedAt(row, baseDir, busyElsewhere, now),
    model: null,
    effort: null,
    context: null,
    busyElsewhere,
  };
}

/** Conversations listed directly from agy's SQLite index; null when unavailable so callers fall back to ACP. */
export function listSummaries(path: string = AGY_SUMMARIES): NativeSession[] | null {
  if (!existsSync(path)) {
    return null;
  }
  const baseDir = nodePath.dirname(path);
  const now = Date.now();
  let db: Database | null = null;
  try {
    db = openReadOnly(path);
    return db
      .query<SummaryRow, []>(LIST_SQL)
      .all()
      .map((row) => summarySession(row, baseDir, now));
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

const HASHED_PAN_MCP = /^pan_[0-9a-f]{8}$/u;
const IDLE_MCP_AGE_MS = 60_000;
const ACTIVE_MCP_AGE_MS = 24 * 60 * 60 * 1000;

export interface PruneAgyMcpOptions {
  active?: boolean;
  now?: number;
}

export function agyMcpDir(summaries: string = AGY_SUMMARIES) {
  return nodePath.join(nodePath.dirname(summaries), "mcp");
}

function isStaleHashedMcp(mcpDir: string, name: string, cutoff: number) {
  if (!HASHED_PAN_MCP.test(name)) {
    return false;
  }
  const info = statSync(nodePath.join(mcpDir, name), { throwIfNoEntry: false });
  return Boolean(info?.isDirectory() && info.mtimeMs < cutoff);
}

/** Removes stale `pan_<8hex>` MCP schema cache folders left by older shared-process Agy sessions. */
export function pruneStaleAgyMcpDirs(
  mcpDir: string = agyMcpDir(),
  options: PruneAgyMcpOptions = {},
) {
  if (!existsSync(mcpDir)) {
    return 0;
  }
  const now = options.now ?? Date.now();
  const active = options.active ?? runningConversations().size > 0;
  const cutoff = now - (active ? ACTIVE_MCP_AGE_MS : IDLE_MCP_AGE_MS);
  const stale = readdirSync(mcpDir).filter((name) => isStaleHashedMcp(mcpDir, name, cutoff));
  for (const name of stale) {
    rmSync(nodePath.join(mcpDir, name), { recursive: true, force: true });
  }
  return stale.length;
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
