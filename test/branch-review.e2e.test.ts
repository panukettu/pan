import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";

import { Pan } from "../src/core/pan.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";

const home = tempHome();
const repo = path.join(home, "repo");
const pan = new Pan({
  config: testConfig(home, { worktree: "worktree", worktreeCleanup: "delete" }),
  drivers: fakeDrivers().drivers,
});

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

async function worker() {
  const { sessions } = await pan.start({ agents: [{ profile: "claude" }], cwd: repo, text: "hi" });
  const [session] = sessions;
  if (!session) throw new Error("no session");
  await commit(session.cwd, "a.txt", "two\n", "edit a");
  await commit(session.cwd, "src/new.txt", "fresh\n", "add new");
  return session;
}

test("a worker's commits are reviewed against its starting point, apart from uncommitted work and a moving base", async () => {
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "commit.gpgsign", "false");
  await commit(repo, "a.txt", "one\n", "init");
  const baseCommit = git(repo, "rev-parse", "HEAD");
  const { id, cwd } = await worker();
  await Bun.write(path.join(cwd, "a.txt"), "uncommitted\n");
  await Bun.write(path.join(cwd, "draft.txt"), "untracked\n");
  await commit(repo, "base.txt", "moved\n", "base moves");

  const review = await pan.branchReview(id);

  expect(review).toMatchObject({ base: "main", baseCommit, checkedOut: true });
  expect(review?.branch).toStartWith("pan/main/claude/");
  expect(review?.commits.map((c) => c.subject)).toEqual(["add new", "edit a"]);
  expect(review?.files).toEqual([
    { path: "a.txt", status: "M" },
    { path: "src/new.txt", status: "A" },
  ]);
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

test("the review needs no checkout: it outlives the removed worktree and a base that merged the branch, until the branch is pruned", async () => {
  const { id, cwd } = await worker();
  const before = await pan.branchReview(id);
  await pan.release(id);
  expect(existsSync(cwd)).toBe(false);
  git(repo, "merge", "-q", "--no-ff", "-m", "merge worker", before?.branch ?? "");

  expect(await pan.branchReview(id)).toEqual(before && { ...before, checkedOut: false });
  expect(await pan.branchDiff({ id, path: "src/new.txt" })).toContain("+fresh");
  expect(git(repo, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");

  await pan.pruneWorktrees();
  expect(await pan.branchReview(id)).toBeNull();
});

test("a session without a worktree has no branch to review", async () => {
  const { sessions } = await pan.start({
    agents: [{ profile: "codex" }],
    cwd: repo,
    text: "hi",
    worktree: "none",
  });
  const id = sessions[0]?.id ?? "";
  expect(await pan.branchReview(id)).toBeNull();
  expect(pan.branchDiff({ id, path: "a.txt" })).rejects.toThrow("no worktree");
});
