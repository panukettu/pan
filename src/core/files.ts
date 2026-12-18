import { execFile } from "node:child_process";
import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import type { FileChange, FolderRequest, PreviewRequest } from "../types.ts";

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

export async function listFolder(req: FolderRequest) {
  const entries = await readdir(await resolve(req), { withFileTypes: true });
  return entries
    .filter((entry) => entry.name !== ".git" && (entry.isFile() || entry.isDirectory()))
    .map((entry) => ({ name: entry.name, directory: entry.isDirectory() }))
    .toSorted((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name));
}

async function git(cwd: string, args: string[], maxBuffer = LIMIT) {
  const flags = ["--no-optional-locks", "--literal-pathspecs", "-c", "core.fsmonitor=false"];
  const { stdout } = await execute("git", [...flags, ...args], { cwd, timeout: 10_000, maxBuffer });
  return stdout;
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
    2 * 1024 * 1024,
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

export async function previewFile(req: PreviewRequest) {
  if (req.kind === "file" || req.kind === "untracked") {
    return readFile(req);
  }
  const args = [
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
