import { existsSync, mkdirSync } from "node:fs";
import nodePath from "node:path";

import { twoDigits } from "../shared/format.ts";
import type { Worktree } from "../types.ts";

/** Where and for whom a new session's worktree is made. */
export interface WorktreeSpec {
  /** the folder the session was started in */
  cwd: string;
  home: string;
  /** names the branch, e.g. the profile id */
  label: string;
  at: Date;
  /** branches still referenced by existing sessions (e.g. after clean release) */
  reserved?: ReadonlySet<string>;
}

interface GitRun {
  ok: boolean;
  out: string;
  err: string;
}

async function git(cwd: string, args: string[]): Promise<GitRun> {
  const proc = Bun.spawn(["git", "-C", cwd, ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { ok: code === 0, out: out.trim(), err: err.trim() };
}

async function gitOrThrow(cwd: string, args: string[]) {
  const run = await git(cwd, args);
  if (!run.ok) {
    throw new Error(`git ${args.join(" ")}: ${run.err}`);
  }
  return run.out;
}

/** `dd-mm/hh-mm` */
function stamp(at: Date) {
  const day = `${twoDigits(at.getDate())}-${twoDigits(at.getMonth() + 1)}`;
  return `${day}/${twoDigits(at.getHours())}-${twoDigits(at.getMinutes())}`;
}

async function branchExists(repo: string, branch: string) {
  const run = await git(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
  return run.ok;
}

/** `name`, else `name-2`, `name-3`… whichever no branch or recorded session uses yet. */
async function freeBranch(repo: string, name: string, reserved?: ReadonlySet<string>) {
  let branch = name;
  for (let n = 2; reserved?.has(branch) || (await branchExists(repo, branch)); n += 1) {
    branch = `${name}-${n}`;
  }
  return branch;
}

/** The checked-out branch, or the short commit on a detached HEAD. */
async function baseName(repo: string) {
  const branch = await gitOrThrow(repo, ["rev-parse", "--abbrev-ref", "HEAD"]);
  return branch === "HEAD" ? gitOrThrow(repo, ["rev-parse", "--short", "HEAD"]) : branch;
}

/**
 * A new branch `pan/<base>/<label>/<dd-mm>/<hh-mm>` off the current commit, checked out under
 * `<home>/worktrees/<repo>/`. Null outside a git repo or in one without commits: the session runs in place.
 */
export async function createWorktree(spec: WorktreeSpec): Promise<Worktree | null> {
  const repo = await git(spec.cwd, ["rev-parse", "--show-toplevel"]);
  const head = await git(spec.cwd, ["rev-parse", "--verify", "HEAD"]);
  if (!repo.ok || !head.ok) {
    return null;
  }
  const base = await baseName(repo.out);
  const branch = await freeBranch(
    repo.out,
    `pan/${base}/${spec.label}/${stamp(spec.at)}`,
    spec.reserved,
  );
  const path = worktreePath(spec.home, repo.out, branch);
  await gitOrThrow(repo.out, ["worktree", "add", "-q", "-b", branch, path, head.out]);
  const prefix = await gitOrThrow(spec.cwd, ["rev-parse", "--show-prefix"]);
  const cwd = nodePath.join(path, prefix);
  mkdirSync(cwd, { recursive: true });
  return { repo: repo.out, path, cwd, branch, base, baseCommit: head.out };
}

/** `<home>/worktrees/<repo folder>/<branch without pan/, slashes as dashes>` */
function worktreePath(home: string, repo: string, branch: string) {
  const leaf = branch.slice("pan/".length).replaceAll("/", "-");
  return nodePath.join(home, "worktrees", nodePath.basename(repo), leaf);
}

async function hasCommits(tree: Worktree) {
  const ahead = await git(tree.repo, ["rev-list", "--count", `${tree.baseCommit}..${tree.branch}`]);
  return !ahead.ok || ahead.out !== "0";
}

/** Removes the worktree, and its branch when that has no commits beyond the base. */
export async function removeWorktree(tree: Worktree) {
  await gitOrThrow(tree.repo, ["worktree", "remove", "--force", tree.path]);
  if (!(await hasCommits(tree))) {
    await gitOrThrow(tree.repo, ["branch", "-D", tree.branch]);
  }
}

/** `removeWorktree`, unless it has uncommitted changes or untracked files (ignored ones go with it). */
export async function removeCleanWorktree(tree: Worktree) {
  if (!existsSync(tree.path)) {
    return;
  }
  const status = await git(tree.path, ["status", "--porcelain"]);
  if (status.ok && !status.out) {
    await removeWorktree(tree);
  }
}

/** Checks a removed worktree out again where it was, on its branch, or on a new one off its base. */
export async function restoreWorktree(tree: Worktree) {
  if (!existsSync(tree.path)) {
    await gitOrThrow(tree.repo, ["worktree", "prune"]);
    const args = (await branchExists(tree.repo, tree.branch))
      ? [tree.path, tree.branch]
      : ["-b", tree.branch, tree.path, tree.baseCommit];
    await gitOrThrow(tree.repo, ["worktree", "add", "-q", ...args]);
  }
  mkdirSync(tree.cwd, { recursive: true });
}
