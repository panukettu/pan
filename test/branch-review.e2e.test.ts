import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";

import { Pan } from "../src/core/pan.ts";
import type { Config } from "../src/types.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";

const home = tempHome();
const config: Config = testConfig(home, {
  worktree: "worktree",
  worktreeCleanup: { release: true, archive: false },
});
const pan = new Pan({ config, drivers: fakeDrivers().drivers });

afterAll(async () => {
  await pan.dispose();
});

function git(cwd: string, ...args: string[]) {
  const run = Bun.spawnSync(
    ["git", "-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args],
    { stderr: "pipe" },
  );
  if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  return run.stdout.toString().trim();
}

async function commit(cwd: string, file: string, text: string, message: string) {
  await Bun.write(path.join(cwd, file), text);
  git(cwd, "add", "--", file);
  git(cwd, "commit", "-q", "-m", message);
}

let repos = 0;

async function repository() {
  repos += 1;
  const repo = path.join(home, `repo-${repos}`);
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "commit.gpgsign", "false");
  await commit(repo, "a.txt", "one\n", "init");
  return repo;
}

async function worker(repo: string) {
  const { sessions } = await pan.start({ agents: [{ profile: "claude" }], cwd: repo, text: "hi" });
  const [session] = sessions;
  if (!session) throw new Error("no session");
  await commit(session.cwd, "a.txt", "two\n", "edit a");
  await commit(session.cwd, "src/new.txt", "fresh\n", "add new");
  return session;
}

const reviewed = {
  commits: [{ subject: "add new" }, { subject: "edit a" }],
  files: [
    { path: "a.txt", status: "M" },
    { path: "src/new.txt", status: "A" },
  ],
};

test("a worker's commits are reviewed against its starting point, apart from uncommitted work and a moving base", async () => {
  const repo = await repository();
  const baseCommit = git(repo, "rev-parse", "HEAD");
  const { id, cwd } = await worker(repo);
  await Bun.write(path.join(cwd, "a.txt"), "uncommitted\n");
  await Bun.write(path.join(cwd, "draft.txt"), "untracked\n");
  await commit(repo, "base.txt", "moved\n", "base moves");

  const review = await pan.branchReview(id);

  expect(review).toMatchObject({ base: "main", baseCommit, checkedOut: true, ...reviewed });
  expect(review?.branch).toStartWith("pan/main/claude/");
  const file = await pan.branchDiff({ id, path: "a.txt" });
  expect(file).toContain("-one\n+two");
  expect(file).not.toContain("uncommitted");
  const patch = await pan.branchDiff({ id, commit: review?.commits[0]?.id ?? "" });
  expect(patch).toContain("+fresh");
  expect(patch).not.toContain("+two");
  expect(await pan.fileChanges(cwd)).toEqual([
    { path: "a.txt", kind: "unstaged", status: "M" },
    { path: "draft.txt", kind: "untracked", status: "?" },
  ]);
});

async function readable(reader: Pan, id: string, commitId: string) {
  expect(await reader.branchReview(id)).toMatchObject({ checkedOut: false, ...reviewed });
  expect(await reader.branchDiff({ id, path: "src/new.txt" })).toContain("+fresh");
  expect(await reader.branchDiff({ id, commit: commitId })).toContain("-one\n+two");
}

test("merging before release deletes the branch but keeps its review, its patches and every sharing session's view, across restarts", async () => {
  const repo = await repository();
  const { id } = await worker(repo);
  const shared = await pan.handoff({ from: id, to: "codex", instruction: "continue" });
  const before = await pan.branchReview(id);
  const edit = before?.commits[1]?.id ?? "";
  git(repo, "merge", "-q", "--no-ff", "-m", "merge worker", before?.branch ?? "");
  await pan.release(shared.id);
  await pan.release(id);

  expect(git(repo, "branch", "--list", "pan/*")).toBe("");
  await readable(pan, id, edit);
  await readable(pan, shared.id, edit);
  const restarted = new Pan({ config, drivers: fakeDrivers().drivers });
  try {
    await readable(restarted, id, edit);
  } finally {
    await restarted.dispose();
  }
});

test("prune keeps the review of the merged branch it deletes", async () => {
  const repo = await repository();
  const { id, cwd } = await worker(repo);
  const before = await pan.branchReview(id);
  await pan.release(id);
  expect(existsSync(cwd)).toBe(false);
  git(repo, "merge", "-q", "--no-ff", "-m", "merge worker", before?.branch ?? "");
  expect(await pan.branchReview(id)).toEqual(before && { ...before, checkedOut: false });

  await pan.pruneWorktrees();

  expect(git(repo, "branch", "--list", "pan/*")).toBe("");
  await readable(pan, id, before?.commits[1]?.id ?? "");
});

async function cherryPicked(repo: string) {
  const { id } = await worker(repo);
  const review = await pan.branchReview(id);
  await commit(repo, "base.txt", "moved\n", "base moves");
  git(repo, "cherry-pick", `${review?.baseCommit ?? ""}..${review?.branch ?? ""}`);
  await pan.release(id);
  return id;
}

test("a recreated branch drops the review kept from the deleted one", async () => {
  const id = await cherryPicked(await repository());
  expect(await pan.branchReview(id)).toMatchObject({ checkedOut: false, ...reviewed });

  await pan.send({ ids: [id], text: "again" });
  expect(await pan.branchReview(id)).toMatchObject({ checkedOut: true, commits: [], files: [] });
  await pan.release(id);

  expect(await pan.branchReview(id)).toBeNull();
});

async function failingCheckouts(repo: string) {
  const hooks = `${repo}-hooks`;
  await Bun.write(path.join(hooks, "post-checkout"), "#!/bin/sh\nexit 1\n");
  chmodSync(path.join(hooks, "post-checkout"), 0o755);
  git(repo, "config", "core.hooksPath", hooks);
}

test("recreating a branch at its own starting commit drops the kept review; a failed recreation keeps it", async () => {
  const repo = await repository();
  const baseCommit = git(repo, "rev-parse", "HEAD");
  const { id, cwd } = await worker(repo);
  const { branch = "" } = (await pan.branchReview(id)) ?? {};
  git(repo, "merge", "-q", "--no-ff", "-m", "merge worker", branch);
  await pan.release(id);
  git(repo, "reset", "-q", "--hard", baseCommit);

  await failingCheckouts(repo);
  await expect(pan.send({ ids: [id], text: "again" })).rejects.toThrow();
  expect(await pan.branchReview(id)).toMatchObject({ checkedOut: false, ...reviewed });

  git(repo, "config", "--unset", "core.hooksPath");
  await pan.send({ ids: [id], text: "again" });
  expect(await pan.branchReview(id)).toMatchObject({ baseCommit, checkedOut: true, commits: [] });
  await pan.interrupt(id);
  git(repo, "worktree", "remove", "--force", cwd);
  git(repo, "branch", "-D", branch);

  expect(await pan.branchReview(id)).toBeNull();
});

test("a deleted branch whose commits were garbage-collected has no review", async () => {
  const repo = await repository();
  const id = await cherryPicked(repo);
  git(repo, "reflog", "expire", "--expire=now", "--all");
  git(repo, "gc", "-q", "--prune=now");

  expect(await pan.branchReview(id)).toBeNull();
  await expect(pan.branchDiff({ id, path: "a.txt" })).rejects.toThrow("no longer exists");
});

test("patches stay within the branch: other history, empty paths and missing reviews are refused", async () => {
  const repo = await repository();
  const baseCommit = git(repo, "rev-parse", "HEAD");
  const { id, cwd } = await worker(repo);
  await commit(repo, "base.txt", "moved\n", "base moves");
  const empty = git(repo, "hash-object", "-t", "tree", "-w", "/dev/null");
  const unrelated = git(repo, "commit-tree", empty, "-m", "unrelated");
  const outside = [unrelated, baseCommit, git(repo, "rev-parse", "main")];

  for (const commitId of outside) {
    await expect(pan.branchDiff({ id, commit: commitId })).rejects.toThrow("not on");
  }
  await expect(pan.branchDiff({ id, commit: "f".repeat(40) })).rejects.toThrow("not on");
  await expect(pan.branchDiff({ id, path: "" })).rejects.toThrow("invalid path");

  git(cwd, "reset", "-q", "--hard", unrelated);
  await expect(pan.branchReview(id)).rejects.toThrow("shares no history");
  await expect(pan.branchDiff({ id, path: "a.txt" })).rejects.toThrow("shares no history");
});

test("a branch reset behind or beside its starting point shows only its own commits, from the common ancestor", async () => {
  const repo = await repository();
  await commit(repo, "b.txt", "base work\n", "second");
  const { id, cwd } = await worker(repo);
  git(cwd, "reset", "-q", "--hard", "HEAD~3");

  expect(await pan.branchReview(id)).toMatchObject({ commits: [], files: [] });

  await commit(cwd, "c.txt", "beside\n", "diverge");
  const review = await pan.branchReview(id);
  expect(review?.commits.map((c) => c.subject)).toEqual(["diverge"]);
  expect(review?.files).toEqual([{ path: "c.txt", status: "A" }]);
  expect(await pan.branchDiff({ id, path: "b.txt" })).toBe("no changes");
  expect(await pan.branchDiff({ id, commit: review?.commits[0]?.id ?? "" })).toContain("+beside");
});

test("a session without a worktree has no branch to review", async () => {
  const repo = await repository();
  const { sessions } = await pan.start({
    agents: [{ profile: "codex" }],
    cwd: repo,
    text: "hi",
    worktree: "none",
  });
  const id = sessions[0]?.id ?? "";
  expect(await pan.branchReview(id)).toBeNull();
  await expect(pan.branchDiff({ id, path: "a.txt" })).rejects.toThrow("no worktree");
});
