import { existsSync, lstatSync } from "node:fs";
import nodePath from "node:path";

import type { BranchDiffRequest, BranchFile, BranchReview, Worktree } from "../types.ts";
import { fileChanges, git, type GitOptions, hooksWith, previewFile } from "./files.ts";
import { mapConcurrent } from "./proc.ts";

const DIFF = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames"];
const REPOS_AT_ONCE = 8;
export const NAMES_LIMIT = 2 * 1024 * 1024;
export const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

/** A session's worktree and the tip Pan kept when it deleted the branch, if it did. */
export interface ReviewedTree {
  tree: Worktree;
  kept: string | null;
}

/** What the review compares: the branch tip, and the commit it forked from the starting point at. */
interface Span {
  head: string;
  since: string;
}

export async function commitId(repo: string, ref: string) {
  try {
    const output = await git(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    const id = output.trim();
    return OBJECT_ID.test(id) ? id : null;
  } catch {
    return null;
  }
}

/** The branch's tip from the repository's refs, as its worktree may be gone, else the tip kept at deletion. */
async function branchHead({ tree, kept }: ReviewedTree) {
  const head = await commitId(tree.repo, `refs/heads/${tree.branch}`);
  return head ?? (kept ? commitId(tree.repo, kept) : null);
}

/**
 * Normally `baseCommit` itself. A branch reset behind it or onto other history is compared from where
 * the two last met, so commits it no longer has never show as its own reversed changes.
 */
async function forkPoint({ repo, branch, baseCommit }: Worktree, head: string) {
  try {
    const since = await git(repo, ["merge-base", baseCommit, head]);
    return since.trim();
  } catch {
    throw new Error(`${branch} shares no history with its starting point`);
  }
}

async function span(reviewed: ReviewedTree): Promise<Span | null> {
  const head = await branchHead(reviewed);
  return head ? { head, since: await forkPoint(reviewed.tree, head) } : null;
}

function commits(log: string) {
  return log
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const space = line.indexOf(" ");
      return { id: line.slice(0, space), subject: line.slice(space + 1) };
    });
}

/** `--name-status -z` pairs: a status, then its path. */
function files(names: string) {
  const parts = names.split("\0");
  const result: BranchFile[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    result.push({ path: parts[i + 1] ?? "", status: parts[i] ?? "" });
  }
  return result;
}

/** What the branch committed since `baseCommit`, wherever its base has moved since; null once it is gone. */
export async function branchReview(reviewed: ReviewedTree): Promise<BranchReview | null> {
  const found = await span(reviewed);
  if (!found) {
    return null;
  }
  const { repo, branch, base, baseCommit, path } = reviewed.tree;
  const [log, names] = await Promise.all([
    git(repo, ["log", "--format=%H %s", `${baseCommit}..${found.head}`]),
    git(repo, [...DIFF, "--name-status", "-z", found.since, found.head], {
      maxBuffer: NAMES_LIMIT,
    }),
  ]);
  const checkedOut = existsSync(path);
  return { branch, base, baseCommit, checkedOut, commits: commits(log), files: files(names) };
}

export async function isAncestor(repo: string, commit: string, of: string) {
  try {
    await git(repo, ["merge-base", "--is-ancestor", commit, of]);
    return true;
  } catch {
    return false;
  }
}

/** Only the commits the review lists: on the branch, not in its starting point. */
async function ownCommit({ repo, branch, baseCommit }: Worktree, head: string, commit: string) {
  const own =
    OBJECT_ID.test(commit) &&
    (await isAncestor(repo, commit, head)) &&
    !(await isAncestor(repo, commit, baseCommit));
  if (!own) {
    throw new Error(`${commit} is not on ${branch}`);
  }
  return [`${commit}^1`, commit];
}

async function diffRange(reviewed: ReviewedTree, req: BranchDiffRequest) {
  if ("path" in req && !req.path) {
    throw new Error("invalid path");
  }
  const found = await span(reviewed);
  if (!found) {
    throw new Error(`${reviewed.tree.branch} no longer exists`);
  }
  if ("path" in req) {
    return [found.since, found.head, "--", req.path];
  }
  return ownCommit(reviewed.tree, found.head, req.commit);
}

export async function branchDiff(reviewed: ReviewedTree, req: BranchDiffRequest) {
  const patch = await git(reviewed.tree.repo, [...DIFF, ...(await diffRange(reviewed, req))]);
  return patch || "no changes";
}

async function untrackedDiff(cwd: string, path: string) {
  let text;
  try {
    text = await previewFile({ cwd, path, kind: "untracked" });
  } catch {
    text = "preview unavailable";
  }
  return `--- /dev/null\n+++ b/${path}\n${text}\n`;
}

/** HEAD and the metadata of each changed file, including edits that keep the same Git status. */
export async function workingVersion(tree: Worktree) {
  const { path } = tree;
  if (!existsSync(path)) {
    const head = await branchHead({ tree, kept: null });
    return Bun.hash(head ?? "removed").toString(36);
  }
  return checkoutVersion(path);
}

const REQUIRED_FILTER = /^filter\..*\.required$/u;

async function optionalFilters(path: string) {
  try {
    const names = await git(path, ["config", "-z", "--name-only", "--get-regexp", "^filter[.]"]);
    const required = names.split("\0").filter((name) => REQUIRED_FILTER.test(name));
    return required.flatMap((name) => ["-c", `${name}=false`]);
  } catch {
    return [];
  }
}

/** Git refuses to list any change once a required filter fails on one file, unless the filter is optional. */
export async function listChanges(path: string, args: string[], options: GitOptions) {
  try {
    return await git(path, args, options);
  } catch (error) {
    const optional = await optionalFilters(path);
    if (optional.length === 0) {
      throw error;
    }
    return git(path, [...optional, ...args], options);
  }
}

/** Null for a path that can't be read, or that is gone along with a folder above it. */
export function fileStat(path: string) {
  try {
    return lstatSync(path, { bigint: true });
  } catch {
    return null;
  }
}

/** A submodule or nested repository also by its commit, which its folder's metadata doesn't show. */
async function rowVersion(path: string, row: string) {
  const target = nodePath.join(path, row.slice(3));
  const stat = fileStat(target);
  const head = stat?.isDirectory() ? await commitId(target, "HEAD") : null;
  return [row, String(stat?.ctimeNs), String(stat?.size), head];
}

/** Changes with HEAD, and with the metadata of each file `git status` lists. */
export async function checkoutVersion(path: string) {
  const status = ["status", "--porcelain=v1", "-z", "--no-renames", "-uall"];
  const [head, listed] = await Promise.all([
    commitId(path, "HEAD"),
    listChanges(path, ["-c", "diff.ignoreSubmodules=none", ...status], { maxBuffer: NAMES_LIMIT }),
  ]);
  const rows = listed.split("\0").filter(Boolean);
  const files = await mapConcurrent(rows, REPOS_AT_ONCE, async (row) => rowVersion(path, row));
  return Bun.hash(JSON.stringify([head, files])).toString(36);
}

/** One patch from the starting commit through the current checkout, including new files. */
export async function workingDiff(tree: Worktree) {
  const { path, baseCommit, fork } = tree;
  if (!existsSync(path)) {
    const head = await branchHead({ tree, kept: null });
    return head ? git(tree.repo, [...DIFF, baseCommit, head], { maxBuffer: NAMES_LIMIT }) : "";
  }
  const [tracked, changes] = await Promise.all([
    git(path, [...hooksWith(fork), ...DIFF, baseCommit, "--"], { maxBuffer: NAMES_LIMIT }),
    fileChanges(path),
  ]);
  let patch = tracked;
  for (const change of changes?.filter((c) => c.kind === "untracked") ?? []) {
    patch += await untrackedDiff(path, change.path);
    if (patch.length > NAMES_LIMIT) {
      return `${patch}[truncated]`;
    }
  }
  return patch;
}
