import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, rmSync, symlinkSync } from "node:fs";
import path from "node:path";

import { approvedBootstrap, BootstrapRequiredError } from "../src/core/bootstrap.ts";
import type { StartRequest } from "../src/types.ts";
import { commit, git, host, repository, stopHosts } from "./core-harness.ts";

afterEach(stopHosts);

async function project() {
  const worktreeCleanup = { release: true, archive: false };
  const core = host({ worktree: "worktree", worktreeCleanup });
  const repo = await repository();
  const open = async (request: Partial<StartRequest> = {}) => {
    const { id, cwd } = await core.start("FAST", repo, request);
    return { id, cwd, branch: git(cwd, "branch", "--show-current") };
  };
  const branches = () => git(repo, "branch", "--list", "pan/*", "--format=%(refname:short)");
  const setup = async (value: object) =>
    Bun.write(path.join(core.config.home, "bootstrap.json"), JSON.stringify({ [repo]: value }));
  return { ...core, repo, open, branches, setup };
}

test("release and prune remove only what is merged, and resuming brings a checkout back", async () => {
  const { pan, repo, open, branches } = await project();
  const clean = await open();
  const dirty = await open();
  const ahead = await open();
  const merged = await open();
  const picked = await open();
  await Bun.write(path.join(dirty.cwd, "draft"), "keep");
  for (const { cwd, branch } of [ahead, merged, picked]) await commit(cwd, branch, "work");
  git(repo, "merge", "-q", merged.branch);
  for (const { id } of [clean, dirty, ahead, merged, picked]) await pan.release(id);
  git(repo, "cherry-pick", picked.branch);
  const left = [dirty, ahead, picked].map((s) => s.branch);
  expect(branches().split("\n").toSorted()).toEqual(left.toSorted());
  expect([clean, dirty, ahead].map((s) => existsSync(s.cwd))).toEqual([false, true, false]);
  const preview = await pan.previewPrune();
  expect(preview).toEqual({ removed: [picked.branch], kept: 2 });
  expect(branches()).toContain(picked.branch);
  expect(await pan.pruneWorktrees()).toEqual(preview);
  expect(await Bun.file(path.join(dirty.cwd, "draft")).text()).toBe("keep");
  await pan.send({ ids: [ahead.id], text: "FAST again" });
  expect(await Bun.file(path.join(ahead.cwd, ahead.branch)).text()).toBe("work");
});

test("a checkout stays while a handoff uses it, and so does one put in its place", async () => {
  const { pan, repo, open } = await project();
  const { id, cwd } = await open();
  const next = await pan.handoff({ from: id, to: "codex", instruction: "FAST" });
  expect(next.cwd).toBe(cwd);
  await pan.release(id);
  expect((await pan.pruneWorktrees()).removed).toEqual([]);
  expect(existsSync(cwd)).toBe(true);
  git(repo, "worktree", "remove", cwd);
  git(repo, "worktree", "add", "-qb", "mine", cwd);
  await Bun.write(path.join(cwd, "secret"), "ignored by git");
  await pan.release(next.id);
  expect((await pan.pruneWorktrees()).removed).toEqual([]);
  expect(existsSync(path.join(cwd, "secret"))).toBe(true);
});

test.each([true, false])(
  "a file saved during cleanup survives (on release: %p)",
  async (release) => {
    const { pan, config, open, branches } = await project();
    config.worktreeCleanup.release = release;
    const { id, cwd, branch } = await open();
    const wrapper = path.join(config.home, "bin/git");
    const save = `[ "$2 $7" = '${cwd} --git-common-dir' ] && echo keep > "$2/late"`;
    await Bun.write(wrapper, `#!/bin/sh\n${save}\nexec '${Bun.which("git")}' "$@"\n`);
    chmodSync(wrapper, 0o755);
    const saved = process.env["PATH"];
    process.env["PATH"] = `${path.dirname(wrapper)}:${saved}`;
    try {
      await pan.release(id);
      expect((await pan.pruneWorktrees()).removed).toEqual([]);
    } finally {
      process.env["PATH"] = saved;
    }
    expect(await Bun.file(path.join(cwd, "late")).text()).toBe("keep\n");
    expect(branches()).toBe(branch);
  },
);

test("a failed setup starts nothing and removes its checkout, but keeps commits", async () => {
  const { world, repo, open, branches, setup } = await project();
  await setup({ commands: [["false"]] });
  await expect(open({ permissions: "full" })).rejects.toThrow("failed with exit code 1");
  expect(branches()).toBe("");
  const save = "git -c user.name=t -c user.email=t@t commit -qm saved --allow-empty; exit 3";
  await setup({ commands: [["sh", "-c", save]] });
  await expect(open({ permissions: "full" })).rejects.toThrow("exit code 3");
  expect(git(repo, "log", "-1", "--format=%s", branches())).toBe("saved");
  expect(git(repo, "worktree", "list").split("\n")).toHaveLength(1);
  expect(world.opened).toEqual([]);
});

test("setup runs only as approved, and never copies from outside the project", async () => {
  const { pan, config, repo, open, setup } = await project();
  const approve = () => {
    try {
      approvedBootstrap(config, repo);
    } catch (error) {
      if (error instanceof BootstrapRequiredError) error.approve(config.home);
    }
  };
  await Bun.write(path.join(repo, "secret"), "key");
  await setup({ copy: ["secret"] });
  await expect(open()).rejects.toThrow("needs approval");
  approve();
  const { id, cwd } = await open();
  await pan.release(id);
  await pan.send({ ids: [id], text: "FAST" });
  expect(await Bun.file(path.join(cwd, "secret")).text()).toBe("key");
  await setup({ copy: ["secret"], commands: [["true"]] });
  await expect(open()).rejects.toThrow("needs approval");
  approve();
  rmSync(path.join(repo, "secret"));
  symlinkSync(path.join(config.home, "bootstrap.json"), path.join(repo, "secret"));
  await expect(open()).rejects.toThrow("copy");
});
