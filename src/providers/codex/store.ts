import type { Database } from "bun:sqlite";
import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import nodePath from "node:path";

import { openReadOnly } from "../../core/sqlite.ts";
import { stripBridgePreview } from "../../shared/bridge.ts";
import { clip } from "../../shared/text.ts";
import type { NativeSession } from "../../types.ts";

const STATE_DB = /^state_(?<ver>\d+)\.sqlite$/u;
const MAX_STORED = 10_000;
const loggedFailures = new Set<string>();

const LIST_SQL = `SELECT id, cwd, name, preview, title, updated_at, updated_at_ms, model, reasoning_effort
  FROM threads
  WHERE archived = 0
    AND preview != ''
    AND source IN ('cli', 'vscode', 'exec', 'mcp', 'appServer')
  ORDER BY COALESCE(updated_at_ms, updated_at * 1000) DESC
  LIMIT ${MAX_STORED}`;

interface StoredThreadRow {
  id: string;
  cwd: string;
  name: string | null;
  preview: string;
  title: string;
  updated_at: number;
  updated_at_ms: number | null;
  model: string | null;
  reasoning_effort: string | null;
}

export function codexHome(env?: Record<string, string>) {
  return env?.["CODEX_HOME"] || process.env["CODEX_HOME"] || nodePath.join(homedir(), ".codex");
}

function mtimeOf(file: string) {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

function dbEntry(home: string, name: string, versioned: RegExp) {
  const ver = versioned.exec(name)?.groups?.["ver"];
  if (ver === undefined) {
    return [];
  }
  const file = nodePath.join(home, name);
  const mtime = Math.max(mtimeOf(file), mtimeOf(`${file}-wal`));
  return [{ ver: Number(ver), mtime, file }];
}

function readNames(home: string) {
  try {
    return readdirSync(home);
  } catch {
    return [];
  }
}

/** The most recently written `<name>_<version>.sqlite` in a codex home; null without one. */
export function latestDb(home: string, versioned: RegExp) {
  const candidates = readNames(home)
    .flatMap((name) => dbEntry(home, name, versioned))
    .toSorted((a, b) => b.mtime - a.mtime || b.ver - a.ver);
  const [newest] = candidates;
  return newest ? newest.file : null;
}

function storedSession(row: StoredThreadRow): NativeSession {
  const title = row.name || clip(stripBridgePreview(row.preview || row.title), 80) || "(untitled)";
  return {
    nativeId: row.id,
    title,
    lastMessage: "",
    cwd: row.cwd,
    updatedAt: row.updated_at_ms ?? row.updated_at * 1000,
    model: row.model ?? null,
    effort: row.reasoning_effort ?? null,
    context: null,
    busyElsewhere: false,
  };
}

function logReadFailure(file: string, error: unknown) {
  if (loggedFailures.has(file)) {
    return;
  }
  loggedFailures.add(file);
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`pan: failed reading codex state db ${file}: ${message}\n`);
}

/** Threads listed directly from codex's SQLite index; null when unavailable so callers fall back to RPC. */
export function listStoredThreads(home: string = codexHome()): NativeSession[] | null {
  const file = latestDb(home, STATE_DB);
  if (!file) {
    return null;
  }
  let db: Database | null = null;
  try {
    db = openReadOnly(file);
    const rows = db.query<StoredThreadRow, []>(LIST_SQL).all().map(storedSession);
    loggedFailures.delete(file);
    return rows;
  } catch (error) {
    logReadFailure(file, error);
    return null;
  } finally {
    db?.close();
  }
}
