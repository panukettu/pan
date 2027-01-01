import { execFile, type ExecFileOptions } from "node:child_process";
import { realpathSync } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import type { FileChange, FolderRequest, PreviewRequest, Worktree } from "../types.ts";

const execute = promisify(execFile);
const LIMIT = 256 * 1024;

function relative(name: string) {
  if (path.isAbsolute(name) || name.split("/").some((part) => part === ".." || part === ".git")) {
    throw new Error("invalid project path");
  }
  return name;
}

async function resolve({ cwd, path: name }: FolderRequest) {
  const root = await realpath(cwd);
  const target = path.join(root, relative(name));
  if ((await realpath(target)) !== target) {
    throw new Error("cannot follow links");
  }
  return target;
}

/** The path without symlinks, as far as it still exists. */
export function canonicalPath(folder: string): string {
  try {
    return realpathSync.native(folder);
  } catch {
    return path.join(canonicalPath(path.dirname(folder)), path.basename(folder));
  }
}

/** Both paths canonical. */
export function isInsideDir(root: string, target: string) {
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  return target === root || target.startsWith(prefix);
}

export async function listFolder(req: FolderRequest) {
  const entries = await readdir(await resolve(req), { withFileTypes: true });
  return entries
    .filter((entry) => entry.name !== ".git" && (entry.isFile() || entry.isDirectory()))
    .map((entry) => ({ name: entry.name, directory: entry.isDirectory() }))
    .toSorted((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name));
}

export interface GitOptions extends Pick<
  ExecFileOptions,
  "env" | "maxBuffer" | "signal" | "timeout"
> {
  /** settings for this command, as `key=value` */
  config?: string[];
}

export async function git(
  cwd: string,
  args: string[],
  { config = [], ...options }: GitOptions = {},
) {
  const settings = ["core.fsmonitor=false", ...config].flatMap((setting) => ["-c", setting]);
  const flags = ["--no-optional-locks", "--literal-pathspecs", ...settings];
  const { stdout } = await execute("git", [...flags, ...args], {
    timeout: 10_000,
    maxBuffer: LIMIT,
    ...options,
    encoding: "utf8",
    cwd,
  });
  return stdout;
}

/** Git looks for a relative `core.hooksPath` in the folder it works in: with a fork's code, those are the fork's. */
export function hooksWith(fork: Worktree["fork"]) {
  return fork ? ["-c", "core.hooksPath=/dev/null"] : [];
}

const MAX_PATHS = 2000;

const SKIPPED = new Set([".git", "node_modules"]);

interface FileWalk {
  folders: string[];
  paths: string[];
}

const UNREADABLE = new Set(["EACCES", "EPERM", "ENOENT"]);

/** A subfolder that can't be read lists nothing; the cwd itself must be readable. */
async function folderEntries(cwd: string, folder: string) {
  try {
    return await readdir(path.join(cwd, folder), { withFileTypes: true });
  } catch (error) {
    if (folder && error instanceof Error && UNREADABLE.has(Reflect.get(error, "code"))) {
      return [];
    }
    throw error;
  }
}

async function readFolder(cwd: string, folder: string, { folders, paths }: FileWalk) {
  const entries = await folderEntries(cwd, folder);
  for (const entry of entries) {
    if (paths.length === MAX_PATHS) {
      break;
    }
    const name = path.join(folder, entry.name);
    if (entry.isFile()) {
      paths.push(name);
    } else if (entry.isDirectory() && !SKIPPED.has(entry.name) && folders.length < MAX_PATHS) {
      folders.push(name);
    }
  }
}

async function walkFiles(cwd: string) {
  const walk: FileWalk = { paths: [], folders: [""] };
  for (const folder of walk.folders) {
    await readFolder(cwd, folder, walk);
    if (walk.paths.length === MAX_PATHS) {
      break;
    }
  }
  return walk.paths;
}

function collect(paths: Set<string>, entries: string[]) {
  for (const entry of entries) {
    paths.add(entry);
    if (paths.size >= MAX_PATHS) {
      return true;
    }
  }
  return false;
}

async function gitFiles(cwd: string) {
  const child = Bun.spawn(
    [
      "git",
      "--no-optional-locks",
      "-c",
      "core.fsmonitor=false",
      "ls-files",
      "-z",
      "--cached",
      "--others",
      "--exclude-standard",
    ],
    {
      cwd,
      stdout: "pipe",
      stderr: "ignore",
      timeout: 10_000,
    },
  );
  const paths = new Set<string>();
  const decoder = new TextDecoder();
  let remainder = "";
  for await (const chunk of child.stdout) {
    const entries = (remainder + decoder.decode(chunk, { stream: true })).split("\0");
    remainder = entries.pop() ?? "";
    if (collect(paths, entries)) {
      child.kill();
      await child.exited;
      return [...paths];
    }
  }
  return (await child.exited) === 0 ? [...paths] : null;
}

export async function listFiles(cwd: string): Promise<string[]> {
  const files = Bun.which("git") ? await gitFiles(cwd) : null;
  return (files ?? (await walkFiles(cwd))).toSorted();
}

function changes(entry: string, prefix: string): FileChange[] {
  const name = entry.slice(3);
  if (!name || !name.startsWith(prefix)) {
    return [];
  }
  const file = name.slice(prefix.length);
  if (entry.startsWith("??")) {
    return [{ path: file, kind: "untracked", status: "?" }];
  }
  const result: FileChange[] = [];
  if (!entry.startsWith(" ")) {
    result.push({ path: file, kind: "staged", status: entry.charAt(0) });
  }
  if (entry[1] !== " ") {
    result.push({ path: file, kind: "unstaged", status: entry.charAt(1) });
  }
  return result;
}

export async function fileChanges(cwd: string) {
  let prefix;
  try {
    prefix = await git(cwd, ["rev-parse", "--show-prefix"]);
  } catch {
    return null;
  }
  const status = await git(
    cwd,
    ["status", "--porcelain=v1", "-z", "--no-renames", "-uall", "--", "."],
    { maxBuffer: 2 * 1024 * 1024 },
  );
  return status.split("\0").flatMap((entry) => changes(entry, prefix.slice(0, -1)));
}

async function readFile(req: PreviewRequest) {
  const target = await resolve(req);
  const stat = await lstat(target);
  if (!stat.isFile()) {
    throw new Error("not a regular file");
  }
  const bytes = await Bun.file(target)
    .slice(0, LIMIT + 1)
    .bytes();
  return previewText(bytes, req.kind);
}

function previewText(bytes: Uint8Array, kind: PreviewRequest["kind"]) {
  if (bytes.includes(0)) {
    return "binary file";
  }
  if (bytes.length > LIMIT) {
    throw new Error("file exceeds 256 KiB");
  }
  const text = new TextDecoder().decode(bytes);
  if (!text) {
    return "empty file";
  }
  return kind === "untracked"
    ? text
        .replace(/\n$/u, "")
        .split("\n")
        .map((line) => `+${line}`)
        .join("\n")
    : text;
}

export async function previewFile(req: PreviewRequest, fork?: Worktree["fork"]) {
  if (req.kind === "file" || req.kind === "untracked") {
    return readFile(req);
  }
  // Even with `--no-optional-locks`, `git diff` can write the index, which sets off a hook.
  const args = [
    ...hooksWith(fork),
    "diff",
    "--relative",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--no-renames",
  ];
  if (req.kind === "staged") {
    args.push("--cached");
  }
  const patch = await git(req.cwd, [...args, "--", relative(req.path)]);
  return patch || "no changes";
}
