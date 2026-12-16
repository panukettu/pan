import { readdir, rm, stat } from "node:fs/promises";
import nodePath from "node:path";

import { latestMessage } from "../../core/items.ts";
import { eachLine } from "../../core/proc.ts";
import type { Item, NativeSession, ToolItem } from "../../types.ts";
import {
  firstPrompt,
  foldHistoryLine,
  type Line,
  linesToItems,
  parseLines,
  promptTokens,
  titleOf,
} from "./transcript.ts";

const HEAD_BYTES = 48 * 1024;
const TAIL_BYTES = 96 * 1024;
const MAX_SESSIONS = 400;
const CACHE_MAX = MAX_SESSIONS * 2;
const DESCRIBE_CONCURRENCY = 12;
const SCAN_CONCURRENCY = 24;

interface SessionFile {
  configDir: string;
  path: string;
  nativeId: string;
  mtime: number;
  size: number;
  /** a sub-agent's: the session it ran in */
  parent?: string;
}

interface CachedSession {
  mtime: number;
  size: number;
  metaMtime: number;
  session: NativeSession | null;
}

const catalogCache = new Map<string, CachedSession>();
const pathCache = new Map<string, Map<string, string>>();

interface AgentMeta {
  description?: string;
}

type ReplyMeta = Pick<NativeSession, "model" | "effort" | "context">;

interface LiveMarker {
  sessionId?: string;
  pid?: number;
  kind?: string;
  entrypoint?: string;
}

async function entriesIn(dir: string) {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function namesIn(dir: string) {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}

async function readJson<T extends object>(path: string): Promise<Partial<T>> {
  try {
    return await Bun.file(path).json();
  } catch {
    return {};
  }
}

function cacheDirPaths(dir: string, files: SessionFile[]) {
  pathCache.set(nodePath.resolve(dir), new Map(files.map((f) => [f.nativeId, f.path])));
}

function rememberSessionPath(dir: string, nativeId: string, path: string) {
  const key = nodePath.resolve(dir);
  const map = pathCache.get(key) ?? new Map<string, string>();
  map.set(nativeId, path);
  pathCache.set(key, map);
}

async function listFiles(dir: string): Promise<SessionFile[]> {
  const root = nodePath.join(dir, "projects");
  const entries = await entriesIn(root);
  const projects = entries.filter((e) => e.isDirectory() || e.isSymbolicLink()).map((e) => e.name);
  const nested = await mapLimit(projects, SCAN_CONCURRENCY, async (p) =>
    sessionFiles(dir, nodePath.join(root, p)),
  );
  const files = nested.flat();
  cacheDirPaths(dir, files);
  return files;
}

async function metaMtime(path: string) {
  try {
    const info = await stat(path.replace(/\.jsonl$/u, ".meta.json"));
    return info.mtimeMs;
  } catch {
    return 0;
  }
}

function isEnoent(error: unknown) {
  return Error.isError(error) && "code" in error && error.code === "ENOENT";
}

async function sessionFile(configDir: string, path: string): Promise<SessionFile | null> {
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(path);
  } catch (error) {
    if (isEnoent(error)) {
      return null;
    }
    throw error;
  }
  const nativeId = nodePath.basename(path, ".jsonl");
  const subAgent = isSubAgent(path);
  const file: SessionFile = {
    configDir,
    path,
    nativeId,
    mtime: info.mtimeMs,
    size: info.size,
  };
  return subAgent
    ? { ...file, parent: nodePath.basename(nodePath.dirname(nodePath.dirname(path))) }
    : file;
}

function isSubAgent(path: string) {
  return nodePath.basename(nodePath.dirname(path)) === "subagents";
}

/** A sub-agent's lines are all its own thread's, though Claude Code marks them as a side chain. */
function threadLines(path: string, lines: Line[]) {
  return isSubAgent(path) ? lines.map((l) => ({ ...l, isSidechain: false })) : lines;
}

function isSubAgentFile(name: string) {
  return name.startsWith("agent-") && name.endsWith(".jsonl");
}

async function subAgentPaths(projectDir: string, dirName: string) {
  const dir = nodePath.join(projectDir, dirName, "subagents");
  const entries = await entriesIn(dir);
  return entries
    .filter((e) => e.isFile() && isSubAgentFile(e.name))
    .map((e) => nodePath.join(dir, e.name));
}

/** A project's sessions, and the sub-agents they ran (`<session>/subagents/agent-<id>.jsonl`). */
async function sessionFiles(configDir: string, projectDir: string): Promise<SessionFile[]> {
  const entries = await entriesIn(projectDir);
  const jsonl = entries
    .filter((e) => !e.isDirectory() && e.name.endsWith(".jsonl"))
    .map((e) => nodePath.join(projectDir, e.name));
  const subDirs = entries.filter((e) => e.isDirectory() && !e.name.startsWith("."));
  const nested = await Promise.all(subDirs.map(async (d) => subAgentPaths(projectDir, d.name)));
  const agents = nested.flat();
  const files = await Promise.all(
    [...jsonl, ...agents].map(async (p) => sessionFile(configDir, p)),
  );
  return files.filter((f): f is SessionFile => f !== null);
}

function isAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Kinds of a `claude` someone works in: in a terminal, or in the background (`claude --bg`, agents). */
const HUMAN_KINDS = new Set(["interactive", "bg"]);

/** A `claude` a person drives; headless ones (pan's own included) report entrypoint "sdk-cli". */
function isHumanSession(marker: LiveMarker) {
  return (
    HUMAN_KINDS.has(marker.kind ?? "") &&
    marker.entrypoint === "cli" &&
    marker.pid !== undefined &&
    isAlive(marker.pid)
  );
}

/** Session ids that a `claude` someone drives has open right now. */
async function liveIds(dir: string) {
  const root = nodePath.join(dir, "sessions");
  const entries = await namesIn(root);
  const names = entries.filter((n) => n.endsWith(".json"));
  const markers = await Promise.all(
    names.map(async (n) => readJson<LiveMarker>(nodePath.join(root, n))),
  );
  const alive = markers.filter(isHumanSession);
  return new Set(alive.map((m) => m.sessionId ?? ""));
}

async function readEdges(path: string) {
  const file = Bun.file(path);
  const head = await file.slice(0, HEAD_BYTES).text();
  const tail = file.size > HEAD_BYTES ? await file.slice(-TAIL_BYTES).text() : "";
  return { head: threadLines(path, parseLines(head)), tail: threadLines(path, parseLines(tail)) };
}

/** A session's title as named in its transcript; a sub-agent's, the description it was started with. */
async function namedTitle(file: SessionFile, lines: Line[]) {
  if (file.parent === undefined) {
    return titleOf(lines);
  }
  const meta = await readJson<AgentMeta>(file.path.replace(/\.jsonl$/u, ".meta.json"));
  return meta.description ?? "";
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

async function describe(file: SessionFile): Promise<NativeSession | null> {
  const { head, tail } = await readEdges(file.path);
  const cwd = head.find((l) => l.cwd)?.cwd ?? tail.find((l) => l.cwd)?.cwd;
  if (!cwd) {
    return null;
  }
  const all = [...head, ...tail];
  const title = (await namedTitle(file, all)) || firstPrompt(all);
  if (!title) {
    return null;
  }
  return {
    ...(file.parent === undefined ? {} : { parent: file.parent }),
    nativeId: file.nativeId,
    title,
    lastMessage: latestMessage(linesToItems(all)),
    cwd,
    updatedAt: file.mtime,
    ...lastReply(all),
    busyElsewhere: false,
    configDir: file.configDir,
  };
}

function cacheHit(file: SessionFile, meta: number) {
  const entry = catalogCache.get(file.path);
  if (!entry) {
    return undefined;
  }
  if (entry.mtime !== file.mtime || entry.size !== file.size || entry.metaMtime !== meta) {
    return undefined;
  }
  catalogCache.delete(file.path);
  catalogCache.set(file.path, entry);
  return entry;
}

function cachePut(file: SessionFile, meta: number, session: NativeSession | null) {
  catalogCache.delete(file.path);
  catalogCache.set(file.path, {
    mtime: file.mtime,
    size: file.size,
    metaMtime: meta,
    session,
  });
  for (const key of catalogCache.keys()) {
    if (catalogCache.size <= CACHE_MAX) {
      break;
    }
    catalogCache.delete(key);
  }
}

async function describeCached(file: SessionFile) {
  const meta = file.parent === undefined ? 0 : await metaMtime(file.path);
  const hit = cacheHit(file, meta);
  if (hit) {
    return hit.session;
  }
  try {
    const session = await describe(file);
    cachePut(file, meta, session);
    return session;
  } catch (error) {
    if (isEnoent(error)) {
      catalogCache.delete(file.path);
      return null;
    }
    throw error;
  }
}

interface LimitQueue<T, R> {
  items: T[];
  results: R[];
  next: number;
  fn: (item: T) => Promise<R>;
}

async function drainLimit<T, R>(queue: LimitQueue<T, R>) {
  while (queue.next < queue.items.length) {
    const i = queue.next;
    queue.next += 1;
    const item = queue.items[i];
    if (item !== undefined) {
      queue.results[i] = await queue.fn(item);
    }
  }
}

async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const queue: LimitQueue<T, R> = {
    items,
    results: Array.from<R>({ length: items.length }),
    next: 0,
    fn,
  };
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () =>
    drainLimit(queue),
  );
  await Promise.all(workers);
  return queue.results;
}

export async function listClaude(dirs: string[]): Promise<NativeSession[]> {
  const perDir = await Promise.all(dirs.map(listFiles));
  const recent = perDir
    .flat()
    .toSorted((a, b) => b.mtime - a.mtime)
    .slice(0, MAX_SESSIONS);
  const liveSets = await Promise.all(dirs.map(liveIds));
  const live = new Set(liveSets.flatMap((s) => [...s]));
  const described = await mapLimit(recent, DESCRIBE_CONCURRENCY, describeCached);
  return described
    .filter((s): s is NativeSession => s !== null)
    .map((s) => ({ ...s, busyElsewhere: live.has(s.nativeId) }));
}

async function cachedInDir(dir: string, nativeId: string) {
  const map = pathCache.get(nodePath.resolve(dir));
  const cached = map?.get(nativeId);
  if (!cached) {
    return null;
  }
  if (await Bun.file(cached).exists()) {
    return cached;
  }
  map?.delete(nativeId);
  return null;
}

async function cachedSessionPath(dirs: string[], nativeId: string) {
  for (const dir of dirs) {
    const found = await cachedInDir(dir, nativeId);
    if (found) {
      return found;
    }
  }
  return null;
}

/** A session's file, or a sub-agent's under the session it ran in. */
export async function findSessionFile(dirs: string[], nativeId: string) {
  const cached = await cachedSessionPath(dirs, nativeId);
  if (cached) {
    return cached;
  }
  const places = [`projects/*/${nativeId}.jsonl`, `projects/*/*/subagents/${nativeId}.jsonl`];
  const found = dirs.flatMap((dir) => places.map((place) => ({ dir, place })));
  for (const { dir, place } of found) {
    const [match] = await matchesIn(dir, place);
    if (match) {
      const path = nodePath.join(dir, match);
      rememberSessionPath(dir, nativeId, path);
      return path;
    }
  }
  return null;
}

/** None while the dir doesn't exist: a profile's config dir appears when its agent first runs. */
async function matchesIn(dir: string, place: string) {
  try {
    return await Array.fromAsync(new Bun.Glob(place).scan({ cwd: dir, onlyFiles: true }));
  } catch (error) {
    if (Error.isError(error) && "code" in error && error.code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

/** A session's file and the folder of its sub-agents and tool results. */
export async function removeClaudeSession(dirs: string[], nativeId: string) {
  const path = await findSessionFile(dirs, nativeId);
  if (path) {
    await rm(path);
    await rm(nodePath.join(nodePath.dirname(path), nativeId), { recursive: true, force: true });
  }
  for (const dir of dirs) {
    pathCache.get(nodePath.resolve(dir))?.delete(nativeId);
  }
}

export async function readClaudeHistory(dirs: string[], nativeId: string) {
  const path = await findSessionFile(dirs, nativeId);
  if (!path) {
    return [];
  }
  const subAgent = isSubAgent(path);
  const tools = new Map<string, ToolItem>();
  const items: Item[] = [];
  await eachLine(Bun.file(path).stream(), (raw) => foldHistoryLine(raw, subAgent, tools, items));
  return items;
}
