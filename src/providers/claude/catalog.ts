import { readdir, stat } from "node:fs/promises";
import nodePath from "node:path";

import { latestMessage } from "../../core/items.ts";
import type { NativeSession } from "../../types.ts";
import {
  firstPrompt,
  type Line,
  linesToItems,
  parseLines,
  promptTokens,
  titleOf,
} from "./transcript.ts";

const HEAD_BYTES = 48 * 1024;
const TAIL_BYTES = 96 * 1024;
const MAX_SESSIONS = 400;

interface SessionFile {
  configDir: string;
  path: string;
  nativeId: string;
  mtime: number;
}

type ReplyMeta = Pick<NativeSession, "model" | "effort" | "context">;

interface LiveMarker {
  sessionId?: string;
  pid?: number;
  kind?: string;
  entrypoint?: string;
}

async function namesIn(dir: string) {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}

async function readMarker(path: string): Promise<LiveMarker> {
  try {
    return await Bun.file(path).json();
  } catch {
    return {};
  }
}

async function listFiles(dir: string): Promise<SessionFile[]> {
  const root = nodePath.join(dir, "projects");
  const projects = await namesIn(root);
  const nested = await Promise.all(
    projects.map(async (p) => sessionFiles(dir, nodePath.join(root, p))),
  );
  return nested.flat();
}

async function sessionFile(configDir: string, path: string): Promise<SessionFile> {
  const info = await stat(path);
  const nativeId = nodePath.basename(path, ".jsonl");
  return { configDir, path, nativeId, mtime: info.mtimeMs };
}

async function sessionFiles(configDir: string, projectDir: string): Promise<SessionFile[]> {
  const names = await namesIn(projectDir);
  const jsonl = names.filter((n) => n.endsWith(".jsonl"));
  return Promise.all(jsonl.map(async (n) => sessionFile(configDir, nodePath.join(projectDir, n))));
}

function isAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** An interactive terminal `claude`; headless ones (pan's own included) report entrypoint "sdk-cli". */
function isHumanSession(marker: LiveMarker) {
  return (
    marker.kind === "interactive" &&
    marker.entrypoint === "cli" &&
    marker.pid !== undefined &&
    isAlive(marker.pid)
  );
}

/** Session ids that an interactive `claude` process has open right now. */
async function liveIds(dir: string) {
  const root = nodePath.join(dir, "sessions");
  const entries = await namesIn(root);
  const names = entries.filter((n) => n.endsWith(".json"));
  const markers = await Promise.all(names.map(async (n) => readMarker(nodePath.join(root, n))));
  const alive = markers.filter(isHumanSession);
  return new Set(alive.map((m) => m.sessionId ?? ""));
}

async function readEdges(path: string) {
  const file = Bun.file(path);
  const head = await file.slice(0, HEAD_BYTES).text();
  const tail = file.size > HEAD_BYTES ? await file.slice(-TAIL_BYTES).text() : "";
  return { head: parseLines(head), tail: parseLines(tail) };
}

/** Sub-agent and `<synthetic>` replies don't count. */
function isMainReply(line: Line) {
  const model = line.message?.model ?? "<";
  return line.type === "assistant" && !line.isSidechain && !model.startsWith("<");
}

/** What the main thread's last reply ran on; the transcript records its usage but not the model's window. */
function lastReply(lines: Line[]): ReplyMeta {
  const reply = lines.findLast(isMainReply);
  if (!reply?.message) {
    return { model: null, effort: null, context: null };
  }
  const { model = null, usage } = reply.message;
  const context = usage ? { usedTokens: promptTokens(usage), windowTokens: null } : null;
  return { model, effort: reply.effort ?? null, context };
}

async function describe(file: SessionFile, live: Set<string>): Promise<NativeSession | null> {
  const { head, tail } = await readEdges(file.path);
  const cwd = head.find((l) => l.cwd)?.cwd ?? tail.find((l) => l.cwd)?.cwd;
  if (!cwd) {
    return null;
  }
  const all = [...head, ...tail];
  const title = titleOf(all) || firstPrompt(all);
  if (!title) {
    return null;
  }
  return {
    nativeId: file.nativeId,
    title,
    lastMessage: latestMessage(linesToItems(tail.length > 0 ? tail : head)),
    cwd,
    updatedAt: file.mtime,
    ...lastReply(all),
    busyElsewhere: live.has(file.nativeId),
    configDir: file.configDir,
  };
}

export async function listClaude(dirs: string[]): Promise<NativeSession[]> {
  const perDir = await Promise.all(dirs.map(listFiles));
  const recent = perDir
    .flat()
    .toSorted((a, b) => b.mtime - a.mtime)
    .slice(0, MAX_SESSIONS);
  const liveSets = await Promise.all(dirs.map(liveIds));
  const live = new Set(liveSets.flatMap((s) => [...s]));
  const described = await Promise.all(recent.map(async (f) => describe(f, live)));
  return described.filter((s) => s !== null);
}

export async function findSessionFile(dirs: string[], nativeId: string) {
  const glob = new Bun.Glob(`projects/*/${nativeId}.jsonl`);
  for (const dir of dirs) {
    for await (const match of glob.scan({ cwd: dir, onlyFiles: true })) {
      return nodePath.join(dir, match);
    }
  }
  return null;
}

export async function readClaudeHistory(dirs: string[], nativeId: string) {
  const path = await findSessionFile(dirs, nativeId);
  if (!path) {
    return [];
  }
  return linesToItems(parseLines(await Bun.file(path).text()));
}
