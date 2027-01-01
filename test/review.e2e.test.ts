import { afterEach, expect, test } from "bun:test";
import path from "node:path";

import type { Review } from "../src/types.ts";
import { commit, git, host, repository, stopHosts, until } from "./core-harness.ts";

afterEach(stopHosts);

const changes = ({ files }: Review) => files.map((f) => `${f.status} ${f.path}`);

test("a review shows uncommitted work as it was, and changes nothing in the repository", async () => {
  const { pan } = host();
  const repo = await repository();
  await Bun.write(path.join(repo, "a.txt"), "stashed\n");
  git(repo, "stash");
  await Bun.write(path.join(repo, "a.txt"), "two\n");
  await Bun.write(path.join(repo, "sub/new ü.txt"), "new\n");
  await Bun.write(path.join(repo, "secret"), "key");
  const state = () => [
    git(repo, "ls-files", "--stage"),
    git(repo, "stash", "list", "--format=%H"),
    git(repo, "status", "--porcelain", "--branch", "-uall"),
  ];
  const before = state();
  const review = await pan.review({ kind: "uncommitted", cwd: path.join(repo, "sub") });
  expect(changes(review)).toEqual(["modified a.txt", "added sub/new ü.txt"]);
  expect(state()).toEqual(before);
  await Bun.write(path.join(repo, "a.txt"), "three\n");
  const { root, range } = review;
  const patch = await pan.reviewPatch({ root, range, path: "a.txt" });
  expect(patch).toMatchObject({ patch: expect.stringContaining("-one\n+two\n") });
});

test("a turn's review shows only what changed since its prompt", async () => {
  const { pan, start, allow } = host();
  const repo = await repository();
  await Bun.write(path.join(repo, "a.txt"), "the user's\n");
  const { id } = await start("PERMIT", repo);
  const source = { kind: "turn", sessionId: id } as const;
  await until(async () => (await pan.detail(id)).prompts.length);
  await pan.reviewVersion(source);
  await Bun.write(path.join(repo, "agent.txt"), "one\n");
  await allow(id);
  await pan.wait({ ids: [id] });
  expect(changes(await pan.review(source))).toEqual(["added agent.txt"]);
  await expect(pan.send({ ids: [id], text: "BADSEND" })).rejects.toThrow("send failed");
  expect(changes(await pan.review(source))).toEqual(["added agent.txt"]);
  await pan.send({ ids: [id], text: "FAST nothing" });
  expect(changes(await pan.review(source))).toEqual([]);
});

test("a worker's merged branch can still be reviewed after its release and a restart", async () => {
  const first = host({ worktree: "worktree" });
  const repo = await repository();
  const { id, cwd } = await first.start("FAST", repo);
  await commit(cwd, "a.txt", "two\n");
  await commit(repo, "base.txt", "moved\n");
  git(repo, "merge", "-q", git(cwd, "branch", "--show-current"));
  await first.pan.release(id);
  await first.pan.pruneWorktrees();
  expect(git(repo, "branch", "--list", "pan/*")).toBe("");
  await first.quit();
  const { pan } = host({ home: first.config.home }, first);
  expect((await pan.branchReview(id))?.files).toEqual([{ path: "a.txt", status: "M" }]);
  expect(await pan.branchDiff({ id, path: "a.txt" })).toContain("-one\n+two");
});
