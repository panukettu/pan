import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";

import type { Page } from "playwright-core";

import type { Pan } from "../../src/core/pan.ts";
import { tempHome } from "../../test/fake-driver.ts";
import { withDesk } from "./harness.ts";

function git(cwd: string, ...args: string[]) {
  const proc = Bun.spawnSync([
    "git",
    "-C",
    cwd,
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@t",
    ...args,
  ]);
  expect(proc.exitCode, proc.stderr.toString()).toBe(0);
  return proc.stdout.toString().trim();
}

async function commit(cwd: string, file: string, text: string, message: string) {
  await Bun.write(cwd + "/" + file, text);
  git(cwd, "add", "--", file);
  git(cwd, "commit", "-q", "-m", message);
}

async function worker(pan: Pan) {
  const repo = tempHome();
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "commit.gpgsign", "false");
  await commit(repo, "a.txt", "one\n", "init");
  const start = { agents: [{ profile: "codex" }], cwd: repo, text: "FAST" };
  const { sessions } = await pan.start({ ...start, worktree: "worktree" });
  const { id = "", cwd = "" } = sessions[0] ?? {};
  await commit(cwd, "a.txt", "two\n", "edit a");
  await commit(cwd, "src/new.txt", "fresh\n", "add new");
  await Bun.write(cwd + "/draft.txt", "untracked\n");
  await commit(repo, "base.txt", "moved\n", "base moves");
  return { id, cwd, base: git(repo, "rev-parse", "--short=7", "HEAD~1") };
}

async function openFiles(page: Page) {
  await page.getByRole("button", { name: "files", exact: true }).click();
  return page.getByRole("region", { name: "working folder" });
}

test("review a worker's commits against its starting point, apart from uncommitted changes and after its worktree is removed", async () => {
  await withDesk(async (page, pan) => {
    const { id, cwd, base } = await worker(pan);
    await page.getByRole("navigation").getByText("title codex").click();
    const files = await openFiles(page);
    await files.getByText("draft.txt").waitFor();
    await files.getByRole("button", { name: "branch · 2" }).click();
    await files.getByText("main@" + base).waitFor();
    await files.getByLabel("branch src/new.txt").waitFor();
    expect(await files.getByText(/draft\.txt|base\.txt/).count()).toBe(0);
    await files.getByLabel("commit add new").click();
    await files.getByText("+fresh", { exact: true }).waitFor();
    await files.getByText("+++ b/src/new.txt", { exact: true }).waitFor();
    expect(await files.getByText("+two").count()).toBe(0);
    await files.getByLabel("branch a.txt").click();
    await files.getByText("-one", { exact: true }).waitFor();
    await files.getByText("+two", { exact: true }).waitFor();
    await files.getByRole("button", { name: "changes · 1" }).click();
    await files.getByLabel("untracked draft.txt").waitFor();
    expect(await files.getByText("new.txt").count()).toBe(0);

    await rm(cwd + "/draft.txt");
    await pan.settings({ worktreeCleanup: "delete" });
    await pan.release(id);
    expect(existsSync(cwd)).toBe(false);
    await files.getByLabel("refresh files").click();
    await files.getByLabel("commit edit a").waitFor();
    await page.keyboard.press("Escape");
    await files.waitFor({ state: "hidden" });
    await openFiles(page);
    await files.getByLabel("branch a.txt").click();
    await files.getByText("+two", { exact: true }).waitFor();
  });
}, 15000);
