import { existsSync } from "node:fs";

import type { BranchDiffRequest, BranchFile, BranchReview, Worktree } from "../types.ts";
import { git } from "./files.ts";

const DIFF = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames"];
const NAMES_LIMIT = 2 * 1024 * 1024;
const COMMIT = /^[0-9a-f]{40,64}$/u;

/** The branch's tip from the repository's refs, as its worktree may be gone; null once the branch is too. */
async function branchHead({ repo, branch }: Worktree) {
  try {
    const head = await git(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
    return head.trim();
  } catch {
    return null;
  }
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

/** What `tree.branch` committed since `tree.baseCommit`, wherever its base has moved since. */
export async function branchReview(tree: Worktree): Promise<BranchReview | null> {
  const { repo, branch, base, baseCommit } = tree;
  const head = await branchHead(tree);
  if (!head) {
    return null;
  }
  const [log, names] = await Promise.all([
    git(repo, ["log", "--format=%H %s", `${baseCommit}..${head}`]),
    git(repo, [...DIFF, "--name-status", "-z", baseCommit, head], NAMES_LIMIT),
  ]);
  const checkedOut = existsSync(tree.path);
  return { branch, base, baseCommit, checkedOut, commits: commits(log), files: files(names) };
}

function diffRange(tree: Worktree, req: BranchDiffRequest) {
  if ("path" in req) {
    return [tree.baseCommit, `refs/heads/${tree.branch}`, "--", req.path];
  }
  if (!COMMIT.test(req.commit)) {
    throw new Error("invalid commit");
  }
  return [`${req.commit}^1`, req.commit];
}

export async function branchDiff(tree: Worktree, req: BranchDiffRequest) {
  const patch = await git(tree.repo, [...DIFF, ...diffRange(tree, req)]);
  return patch || "no changes";
}
