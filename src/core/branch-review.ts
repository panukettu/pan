import { existsSync, lstatSync } from "node:fs";
import nodePath from "node:path";

import type { BranchDiffRequest, BranchFile, BranchReview, Worktree } from "../types.ts";
import { fileChanges, git, previewFile } from "./files.ts";

const DIFF = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames"];
const NAMES_LIMIT = 2 * 1024 * 1024;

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

async function commitId(repo: string, ref: string) {
  try {
    const id = await git(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    return id.trim();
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
    git(repo, [...DIFF, "--name-status", "-z", found.since, found.head], NAMES_LIMIT),
  ]);
  const checkedOut = existsSync(path);
  return { branch, base, baseCommit, checkedOut, commits: commits(log), files: files(names) };
}

async function isAncestor(repo: string, commit: string, of: string) {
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
    /^[0-9a-f]{40,64}$/u.test(commit) &&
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
  const [head, status] = await Promise.all([
    git(path, ["rev-parse", "HEAD"]),
    git(path, ["status", "--porcelain=v1", "-z", "--no-renames", "-uall"], NAMES_LIMIT),
  ]);
  const files = status
    .split("\0")
    .filter(Boolean)
    .map((row) => {
      const stat = lstatSync(nodePath.join(path, row.slice(3)), {
        bigint: true,
        throwIfNoEntry: false,
      });
      return [row, String(stat?.ctimeNs), String(stat?.size)];
    });
  return Bun.hash(JSON.stringify([head, files])).toString(36);
}

/** One patch from the starting commit through the current checkout, including new files. */
export async function workingDiff(tree: Worktree) {
  const { path, baseCommit } = tree;
  if (!existsSync(path)) {
    const head = await branchHead({ tree, kept: null });
    return head ? git(tree.repo, [...DIFF, baseCommit, head], NAMES_LIMIT) : "";
  }
  const [tracked, changes] = await Promise.all([
    git(path, [...DIFF, baseCommit, "--"], NAMES_LIMIT),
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
