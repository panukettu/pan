import { existsSync, realpathSync } from "node:fs";
import { copyFile, mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";

import type {
  LineAnchor,
  Review,
  ReviewFile,
  ReviewNote,
  ReviewPatch,
  ReviewPatchRequest,
  ReviewSource,
  Worktree,
} from "../types.ts";
import {
  checkoutVersion,
  commitId,
  fileStat,
  listChanges,
  NAMES_LIMIT,
  OBJECT_ID,
} from "./branch-review.ts";
import { git, type GitOptions } from "./files.ts";
import { mapConcurrent, raceTimeout } from "./proc.ts";

const DIFF = [
  "-c",
  "core.quotePath=false",
  "-c",
  "diff.suppressBlankEmpty=false",
  "diff-tree",
  "-r",
  "-M",
  "-l1000",
  // As GitHub does, so a pull request has the same lines here and there.
  "--inter-hunk-context=1",
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
];
/** Snapshots run no user hooks and store objects with one disk flush instead of one each. */
const SNAPSHOT = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsyncMethod=batch",
  "-c",
  "core.safecrlf=false",
  "-c",
  "core.splitIndex=false",
];
const LIST_NEW = ["ls-files", "--others", "--exclude-standard", "-z"];
const LIST_CHANGED = ["diff-files", "--ignore-submodules=all", "--name-only", "-z"];
const PATCH_LIMIT = 2 * 1024 * 1024;
/** Larger new files are never copied into the repository's objects. */
const NEW_FILE_LIMIT = 10 * 1024 * 1024;
const SNAPSHOT_TIMEOUT_MS = 60_000;
const TURN_SNAPSHOT_MS = 2000;
const FILTERS_AT_ONCE = 8;
const PATCHES_AT_ONCE = 8;
const HUNK = /^@@ -(?<old>[\d,]+) \+(?<new>[\d,]+) @@/u;
/** Ids of the blobs this process stored in place of large files. */
const markers = new Set<string>();
const DEFAULT_BRANCHES = ["origin/main", "origin/master", "main", "master"];
const STATUSES: Record<string, ReviewFile["status"]> = {
  A: "added",
  D: "deleted",
  R: "renamed",
};

/** What only the core knows about a source. */
export interface ReviewHost {
  worktrees: () => Worktree[];
  /** a session's folder, and its tree when the latest turn started if that was recorded */
  turn: (sessionId: string) => Promise<{ cwd: string; start: string | null }>;
  pullRequest: (source: PullRequestSource) => Promise<Comparison>;
  pullRequestVersion: (source: PullRequestSource) => Promise<string>;
}

type PullRequestSource = Extract<ReviewSource, { kind: "pr" }>;

export interface Comparison {
  source: ReviewSource;
  root: string;
  from: string;
  /** null for the working tree */
  to: string | null;
  /** when the commits alone don't tell */
  version?: string;
  /** as in `Review` */
  mixed?: string[];
}

interface Snapshot {
  tree: string;
  /** changed files that could not be read, left as HEAD or the index has them */
  unreadable: string[];
}

interface LargeFile {
  path: string;
  marker: string;
}

/** Git commands that build a snapshot, in a folder for their own files. */
interface Scratch {
  root: string;
  folder: string;
  index: string;
  options: GitOptions;
}

function line(output: string) {
  return output.replace(/\n$/u, "");
}

async function repoRoot(cwd: string) {
  try {
    return line(await git(cwd, ["rev-parse", "--show-toplevel"]));
  } catch (error) {
    throw new Error(`not a git repository: ${cwd}`, { cause: error });
  }
}

export async function emptyTree(root: string) {
  return line(await git(root, ["hash-object", "-t", "tree", "/dev/null"]));
}

async function requireCommit(root: string, ref: string) {
  const id = await commitId(root, ref);
  if (!id) {
    throw new Error(ref === "HEAD" ? `no commits yet in ${root}` : `unknown commit ${ref}`);
  }
  return id;
}

async function remoteDefault(root: string) {
  try {
    return [line(await git(root, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]))];
  } catch {
    return [];
  }
}

async function defaultBranch(root: string) {
  for (const ref of [...(await remoteDefault(root)), ...DEFAULT_BRANCHES]) {
    if (await commitId(root, ref)) {
      return ref;
    }
  }
  throw new Error(`no default branch found in ${root}: name a base`);
}

function worktreeStart(root: string, { worktrees }: ReviewHost) {
  const name = nodePath.basename(root);
  return worktrees().find(
    ({ path }) =>
      nodePath.basename(path) === name && existsSync(path) && realpathSync(path) === root,
  )?.baseCommit;
}

async function mergeBase(root: string, base: string, head: string) {
  try {
    return line(await git(root, ["merge-base", base, head]));
  } catch (error) {
    throw new Error(`HEAD shares no history with ${base}`, { cause: error });
  }
}

type BranchSource = Extract<ReviewSource, { kind: "branch" }>;
type UncommittedSource = Extract<ReviewSource, { kind: "uncommitted" }>;
type CommitSource = Extract<ReviewSource, { kind: "commit" }>;

async function compareBranch(source: BranchSource, host: ReviewHost): Promise<Comparison> {
  const root = await repoRoot(source.cwd);
  const to = await requireCommit(root, "HEAD");
  const base = source.base ?? worktreeStart(root, host) ?? (await defaultBranch(root));
  const from = await mergeBase(root, await requireCommit(root, base), to);
  return { source: { ...source, base }, root, from, to };
}

async function compareCommit(source: CommitSource): Promise<Comparison> {
  const root = await repoRoot(source.cwd);
  const commit = await requireCommit(root, source.commit);
  const from = (await commitId(root, `${commit}^1`)) ?? (await emptyTree(root));
  return { source: { ...source, commit }, root, from, to: commit };
}

async function compareUncommitted(source: UncommittedSource): Promise<Comparison> {
  const root = await repoRoot(source.cwd);
  const from = (await commitId(root, "HEAD")) ?? (await emptyTree(root));
  return { source, root, from, to: null };
}

async function compare(source: ReviewSource, host: ReviewHost): Promise<Comparison> {
  switch (source.kind) {
    case "uncommitted": {
      return compareUncommitted(source);
    }
    case "branch": {
      return compareBranch(source, host);
    }
    case "commit": {
      return compareCommit(source);
    }
    case "turn": {
      const { cwd, start } = await host.turn(source.sessionId);
      const root = await repoRoot(cwd);
      if (!start) {
        throw new Error(`no snapshot of a turn in session ${source.sessionId}`);
      }
      return { source, root, from: start, to: null };
    }
    case "pr": {
      return host.pullRequest(source);
    }
    default: {
      throw new Error("unknown review source");
    }
  }
}

async function versionOf({ root, from, to, version }: Comparison) {
  return version ?? `${from}..${to ?? (await checkoutVersion(root))}`;
}

/** Keeps the index's time, from which git tells which entries were written too recently to trust. */
async function copyIndex(root: string, target: string) {
  const index = nodePath.resolve(root, line(await git(root, ["rev-parse", "--git-path", "index"])));
  if (existsSync(index)) {
    const { atime, mtime } = await stat(index);
    await copyFile(index, target);
    await utimes(target, atime, mtime);
  }
}

interface IndexEntry {
  path: string;
  /** 0, or the side of a merge conflict */
  stage: string;
  /** as `update-index --cacheinfo` takes it */
  info: string;
}

async function run({ root, options }: Scratch, args: string[]) {
  return git(root, [...SNAPSHOT, ...args], options);
}

function names(...outputs: string[]) {
  return [...new Set(outputs.flatMap((output) => output.split("\0")).filter(Boolean))];
}

function fileInfo(root: string, path: string) {
  const info = fileStat(nodePath.join(root, path));
  return info?.isFile() ? info : null;
}

/** New files that are too large to store, whether untracked or added with `git add --intent-to-add`. */
async function largeNew(root: string, options: GitOptions): Promise<LargeFile[]> {
  const listed = await Promise.all([
    git(root, LIST_NEW, options),
    listChanges(root, [...LIST_CHANGED, "--diff-filter=A"], options),
  ]);
  return names(...listed).flatMap((path) => {
    const info = fileInfo(root, path);
    if (!info || info.size <= NEW_FILE_LIMIT) {
      return [];
    }
    const marker = `pan: new file of ${info.size} bytes, modified ${info.mtimeMs}, not read\n`;
    return [{ path, marker }];
  });
}

async function addMarkers(scratch: Scratch, large: LargeFile[]) {
  if (large.length === 0) {
    return;
  }
  const files = large.map((_, i) => nodePath.join(scratch.folder, `marker-${i}`));
  await Promise.all(large.map(async ({ marker }, i) => writeFile(files[i] ?? "", marker)));
  const stored = await run(scratch, ["hash-object", "-w", "--no-filters", ...files]);
  const ids = line(stored).split("\n");
  for (const id of ids) {
    markers.add(id);
  }
  const entries = large.flatMap(({ path }, i) => ["--cacheinfo", `100644,${ids[i]},${path}`]);
  await run(scratch, ["update-index", "--add", "--replace", ...entries]);
}

function exitCode(error: unknown): unknown {
  return error instanceof Error ? Reflect.get(error, "code") : null;
}

/** False when some files could not be read; they stay as the index has them. */
async function addAll(scratch: Scratch, excluded: string[]) {
  const pathspecs = nodePath.join(scratch.folder, "pathspecs");
  const exclusions = excluded.map((path) => `:(exclude,literal)${path}`);
  await writeFile(pathspecs, [".", ...exclusions].join("\0"));
  const paths = [`--pathspec-from-file=${pathspecs}`, "--pathspec-file-nul"];
  const add = ["--no-literal-pathspecs", "add", "-A", "--sparse", "--ignore-errors", ...paths];
  try {
    await run(scratch, add);
    return true;
  } catch (error) {
    if (exitCode(error) !== 1) {
      throw error;
    }
    return false;
  }
}

/** New and changed files that the snapshot's index doesn't hold. */
async function listAll({ root, options }: Scratch, pathspecs: string[] = []) {
  const listed = await Promise.all(
    [LIST_NEW, LIST_CHANGED].map(async (list) =>
      listChanges(root, ["--no-literal-pathspecs", ...list, ...pathspecs], options),
    ),
  );
  return names(...listed);
}

async function filterFails(scratch: Scratch, path: string) {
  try {
    await run(scratch, ["hash-object", `--path=${path}`, "--", path]);
    return false;
  } catch {
    return true;
  }
}

/** Files git reads again although nothing changed: those written in the second its index was, or later. */
async function recentlyWritten(scratch: Scratch, pathspecs: string[]) {
  const listed = await run(scratch, ["--no-literal-pathspecs", "ls-files", "-z", ...pathspecs]);
  const tracked = names(listed);
  if (tracked.length === 0) {
    return [];
  }
  const index = await stat(scratch.index);
  const since = Math.trunc(index.mtimeMs / 1000) * 1000;
  return tracked.filter((path) => {
    const info = fileInfo(scratch.root, path);
    return info && info.mtimeMs >= since;
  });
}

/** Files git would add that have a clean filter which fails on them. */
async function failingFilters(scratch: Scratch, excluded: string[]) {
  const filtered = ["--", ".", ":(exclude,attr:!filter)"];
  const listed = await Promise.all([
    listAll(scratch, filtered),
    recentlyWritten(scratch, filtered),
  ]);
  const paths = [...new Set(listed.flat())].filter(
    (path) => !excluded.includes(path) && fileInfo(scratch.root, path),
  );
  const fails = await mapConcurrent(paths, FILTERS_AT_ONCE, async (path) =>
    filterFails(scratch, path),
  );
  return paths.filter((_, i) => fails[i]);
}

async function indexEntries(scratch: Scratch, args: string[]) {
  const rows = names(await run(scratch, ["ls-files", "-z", ...args]));
  return rows.map((row): IndexEntry => {
    const tab = row.indexOf("\t");
    const path = row.slice(tab + 1);
    const [mode, id, stage = ""] = row.slice(0, tab).split(" ");
    return { path, stage, info: `${mode},${id},${path}` };
  });
}

/** Whenever git writes an index it reads recently written files again, even left out ones, unless their times are cleared. */
async function clearTimes(scratch: Scratch, paths: string[]) {
  const entries = await indexEntries(scratch, ["--stage", "--", ...paths]);
  const cleared = entries.filter(({ stage }) => stage === "0").map(({ info }) => info);
  if (cleared.length > 0) {
    await run(scratch, ["update-index", ...cleared.flatMap((info) => ["--cacheinfo", info])]);
  }
}

/** Git stops at the first file a required filter fails on, so those are found and left out. */
async function addReadable(scratch: Scratch, excluded: string[]) {
  try {
    return await addAll(scratch, excluded);
  } catch (error) {
    const failing = await failingFilters(scratch, excluded);
    if (failing.length === 0) {
      throw error;
    }
    await clearTimes(scratch, failing);
    await addAll(scratch, [...excluded, ...failing]);
    return false;
  }
}

/** Unreadable files in a merge conflict go back to HEAD's side, as a tree can't hold a conflict. */
async function settleConflicts(scratch: Scratch) {
  const entries = await indexEntries(scratch, ["--unmerged"]);
  for (const path of new Set(entries.map((entry) => entry.path))) {
    const ours = entries.find((entry) => entry.path === path && entry.stage === "2");
    const change = ours ? ["--replace", "--cacheinfo", ours.info] : ["--force-remove", "--", path];
    await run(scratch, ["update-index", ...change]);
  }
}

async function unreadableFiles(scratch: Scratch, large: string[]) {
  const skipped = new Set(large);
  const listed = await listAll(scratch);
  return listed.filter((path) => !skipped.has(path)).map((path) => path.replace(/\/$/u, ""));
}

async function buildTree(scratch: Scratch, large: LargeFile[]): Promise<Snapshot> {
  const paths = large.map(({ path }) => path);
  const complete = await addReadable(scratch, paths);
  const unreadable = complete ? [] : await unreadableFiles(scratch, paths);
  if (!complete) {
    await settleConflicts(scratch);
  }
  await addMarkers(scratch, large);
  return { tree: line(await run(scratch, ["write-tree"])), unreadable };
}

/** The working tree as a git tree, built in a copy of the index so the user's own stays as it is. */
async function snapshot(root: string, signal?: AbortSignal): Promise<Snapshot> {
  const folder = await mkdtemp(nodePath.join(tmpdir(), "pan-review-"));
  const index = nodePath.join(folder, "index");
  const options: GitOptions = {
    maxBuffer: NAMES_LIMIT,
    timeout: SNAPSHOT_TIMEOUT_MS,
    ...(signal && { signal }),
  };
  const env = { ...process.env, GIT_INDEX_FILE: index };
  try {
    const [large] = await Promise.all([largeNew(root, options), copyIndex(root, index)]);
    return await buildTree({ root, folder, index, options: { ...options, env } }, large);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

async function snapshotTree(cwd: string, signal: AbortSignal) {
  const { tree } = await snapshot(await repoRoot(cwd), signal);
  return tree;
}

/** The working tree of a turn about to start; null outside git, or when it can't be read in time. */
export async function turnSnapshot(cwd: string) {
  const signal = AbortSignal.timeout(TURN_SNAPSHOT_MS);
  try {
    return await raceTimeout(snapshotTree(cwd, signal), TURN_SNAPSHOT_MS);
  } catch {
    return null;
  }
}

type Next = () => string;

const NO_COUNTS = { additions: 0, deletions: 0, binary: false };

interface ChangedFile {
  file: ReviewFile;
  large: boolean;
}

/** `:<mode> <mode> <id> <id> <status>`, then the path, or both paths of a rename. */
function changedFile(raw: string, next: Next): ChangedFile {
  const [from = "", to = "", letter = ""] = raw.split(" ").slice(2);
  const status = STATUSES[letter.charAt(0)] ?? "modified";
  const large = markers.has(from) || markers.has(to);
  const path = next();
  const file: ReviewFile =
    status === "renamed"
      ? { path: next(), oldPath: path, status, ...NO_COUNTS }
      : { path, status, ...NO_COUNTS };
  return { file, large };
}

interface LineCounts {
  path: string;
  counts: Pick<ReviewFile, "additions" | "deletions" | "binary">;
}

function lineCounts(field: string, next: Next): LineCounts {
  const [additions = "", deletions = "", ...rest] = field.split("\t");
  let path = rest.join("\t");
  if (!path) {
    next();
    path = next();
  }
  const binary = additions === "-";
  const counts = binary
    ? { ...NO_COUNTS, binary }
    : { additions: Number(additions), deletions: Number(deletions), binary };
  return { path, counts };
}

/** `--raw --numstat -z`: every file's status, then every file's line counts; a rename has two paths. */
function parseFiles(output: string) {
  const fields = output.split("\0").values();
  const next = () => fields.next().value ?? "";
  const changed = new Map<string, ChangedFile>();
  for (let field = next(); field; field = next()) {
    if (field.startsWith(":")) {
      const change = changedFile(field, next);
      changed.set(change.file.path, change);
    } else {
      const { path, counts } = lineCounts(field, next);
      const change = changed.get(path);
      Object.assign(change?.file ?? {}, change?.large ? {} : counts);
    }
  }
  return [...changed.values()].map(({ file }) => file);
}

/** Every file's status and line counts, for `parseFiles`. */
export async function listChanged(
  root: string,
  { from, to }: Review["range"],
  options?: GitOptions,
  paths: string[] = [],
) {
  return git(root, [...DIFF, "--raw", "--numstat", "-z", from, to, "--", ...paths], {
    maxBuffer: NAMES_LIMIT,
    ...options,
  });
}

/** The version is read before the files, so an edit in between makes the review out of date, never wrong. */
export async function loadReview(from: ReviewSource, host: ReviewHost): Promise<Review> {
  const comparison = await compare(from, host);
  const version = await versionOf(comparison);
  const { source, root, mixed } = comparison;
  const { tree, unreadable } = comparison.to
    ? { tree: comparison.to, unreadable: [] }
    : await snapshot(root);
  const range = { from: comparison.from, to: tree };
  const files = parseFiles(await listChanged(root, range));
  return { source, root, range, version, files, unreadable, ...(mixed && { mixed }) };
}

export async function loadReviewVersion(source: ReviewSource, host: ReviewHost) {
  return source.kind === "pr"
    ? host.pullRequestVersion(source)
    : versionOf(await compare(source, host));
}

function tooMuch(error: unknown) {
  return (
    error instanceof Error &&
    (exitCode(error) === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ||
      Reflect.get(error, "killed") === true)
  );
}

function checkPatchRequest({ range, path }: ReviewPatchRequest) {
  if (!OBJECT_ID.test(range.from) || !OBJECT_ID.test(range.to)) {
    throw new Error("a review range takes two full object ids");
  }
  if (!path) {
    throw new Error("invalid path");
  }
}

/** A plain path also matches everything in a folder of that name; an escaped last character prevents it. */
function onlyFile(path: string) {
  return `:(glob)${path.replaceAll(/[*?[\\]|.$/gsu, String.raw`\$&`)}`;
}

/** A link replaced by a file has a second `index` line. */
function isLarge(patch: string) {
  const lines = patch.matchAll(/^index (?<from>\w+)\.\.(?<to>\w+)/gmu);
  return lines.some(
    ({ groups }) => markers.has(groups?.["from"] ?? "") || markers.has(groups?.["to"] ?? ""),
  );
}

/** Null when the patch is too long to show. */
async function readPatch(req: ReviewPatchRequest) {
  const { root, range, path, oldPath, ignoreWhitespace } = req;
  const flags = ["-p", "--full-index", ...(ignoreWhitespace ? ["-w"] : [])];
  const paths = [path, ...(oldPath ? [oldPath] : [])].map(onlyFile);
  const args = ["--no-literal-pathspecs", ...DIFF, ...flags, range.from, range.to, "--", ...paths];
  try {
    return await git(root, args, { maxBuffer: PATCH_LIMIT });
  } catch (error) {
    if (tooMuch(error)) {
      return null;
    }
    throw error;
  }
}

export async function reviewPatch(req: ReviewPatchRequest): Promise<ReviewPatch> {
  checkPatchRequest(req);
  const patch = await readPatch(req);
  if (patch === null || isLarge(patch)) {
    return { kind: "large" };
  }
  return /^Binary files .* differ$/mu.test(patch) ? { kind: "binary" } : { kind: "text", patch };
}

function shownLines(patch: string, side: LineAnchor["side"]) {
  return patch.split("\n").flatMap((row) => {
    const range = HUNK.exec(row)?.groups?.[side];
    const [first = 0, count = 1] = range?.split(",").map(Number) ?? [0, 0];
    return count > 0 ? [{ first, last: first + count - 1 }] : [];
  });
}

/** What to tell about a note whose lines the diff doesn't show on its side, else null. */
async function misplaced({ root, range, files }: Review, note: ReviewNote) {
  const { path, side, startLine, line: last } = note;
  const oldPath = files.find((file) => file.path === path)?.oldPath;
  const patch = await reviewPatch({ root, range, path, ...(oldPath && { oldPath }) });
  const shown = patch.kind === "text" ? shownLines(patch.patch, side) : [];
  const fits = shown.some((lines) => lines.first <= startLine && last <= lines.last);
  if (fits && startLine <= last) {
    return null;
  }
  const valid = shown.map((lines) => `${lines.first}-${lines.last}`).join(", ") || "none";
  const place = startLine === last ? last : `${startLine}-${last}`;
  return `${path} ${side} ${place} (lines in the diff: ${valid})`;
}

/** A client can't use the folder that a pull request is read from. */
function pathsFrom({ source, root }: Review) {
  if (source.kind !== "pr") {
    return `relative to ${root}`;
  }
  const { owner, repo, number } = source.pr;
  return `those in the repository, as ${owner}/${repo}#${number} has them`;
}

export async function checkReviewed(review: Review, paths: string[], notes: ReviewNote[]) {
  const { files } = review;
  const known = new Set(files.map((file) => file.path));
  const unknown = [...paths, ...notes.map(({ path }) => path)].filter((path) => !known.has(path));
  if (unknown.length > 0) {
    throw new Error(
      `not changed in this review: ${unknown.join(", ")} (paths are ${pathsFrom(review)})`,
    );
  }
  const hidden = notes.filter(({ path }) => paths.length > 0 && !paths.includes(path));
  if (hidden.length > 0) {
    throw new Error(`notes on files not in \`files\`: ${hidden.map((n) => n.path).join(", ")}`);
  }
  const checked = await mapConcurrent(notes, PATCHES_AT_ONCE, async (n) => misplaced(review, n));
  const outside = checked.filter((text) => text !== null);
  if (outside.length > 0) {
    throw new Error(`notes on lines outside the diff: ${outside.join("; ")}`);
  }
}
