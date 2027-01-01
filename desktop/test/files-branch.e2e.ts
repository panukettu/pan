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
  return { id, cwd, repo, base: git(repo, "rev-parse", "--short=7", "HEAD~1") };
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
    await pan.settings({ "worktreeCleanup.release": true });
    await pan.release(id);
    expect(existsSync(cwd)).toBe(false);
    await files.getByLabel("refresh files").click();
    await files.getByLabel("commit edit a").waitFor();
    await page.keyboard.press("Escape");
    await files.waitFor({ state: "hidden" });
    await openFiles(page);
    await files.getByLabel("branch a.txt").click();
    await files.getByText("+two", { exact: true }).waitFor();
    expect(await files.getByRole("button", { name: "open in review" }).count()).toBe(0);
    expect(await files.getByRole("button", { name: /^(files|changes)/ }).count()).toBe(0);
  });
}, 15000);

async function direction(page: Page, text: string) {
  const subject = page.getByRole("region", { name: "working folder" }).getByText(text);
  return subject.evaluateAll((nodes) => nodes.map((node) => getComputedStyle(node).direction));
}

test("a rewritten branch drops its stale preview, and a failed review shows on its tab only", async () => {
  await withDesk(async (page, pan) => {
    const { cwd } = await worker(pan);
    await page.getByRole("navigation").getByText("title codex").click();
    const files = await openFiles(page);
    await files.getByRole("button", { name: "branch · 2" }).click();
    await files.getByLabel("commit add new").click();
    await files.getByText("+fresh", { exact: true }).waitFor();
    expect(await direction(page, "add new")).toEqual(["ltr", "ltr"]);

    git(cwd, "reset", "-q", "--hard", "HEAD~1");
    await files.getByLabel("refresh files").click();
    await files.getByRole("button", { name: "branch · 1" }).waitFor();
    await files.locator(".file-preview").waitFor({ state: "detached" });
    expect(await files.getByLabel("commit add new").count()).toBe(0);

    const empty = git(cwd, "hash-object", "-t", "tree", "-w", "/dev/null");
    git(cwd, "reset", "-q", "--hard", git(cwd, "commit-tree", empty, "-m", "unrelated"));
    await files.getByLabel("refresh files").click();
    await files.getByText(/shares no history/).waitFor();
    await files.getByRole("button", { name: "files", exact: true }).click();
    await files.getByText("draft.txt").waitFor();
    expect(await files.getByText(/shares no history/).count()).toBe(0);
    await files.getByRole("button", { name: /^changes/ }).click();
    await files.getByLabel("untracked draft.txt").waitFor();
    await files.getByRole("button", { name: "branch", exact: true }).click();
    await files.getByText(/shares no history/).waitFor();
  });
}, 15000);

test("a worktree removed under a file preview moves to Branch without the stale preview, and a failed refresh stays there", async () => {
  await withDesk(async (page, pan) => {
    const { id, cwd, repo } = await worker(pan);
    await page.getByRole("navigation").getByText("title codex").click();
    const files = await openFiles(page);
    await files.getByText("a.txt", { exact: true }).click();
    await files.locator(".file-preview").waitFor();

    await rm(cwd + "/draft.txt");
    await pan.settings({ "worktreeCleanup.release": true });
    await pan.release(id);
    await files.getByLabel("refresh files").click();
    await files.getByLabel("commit edit a").waitFor();
    expect(await files.locator(".file-preview").count()).toBe(0);
    expect(await files.getByText(/ENOENT/).count()).toBe(0);

    const { branch = "" } = (await pan.branchReview(id)) ?? {};
    const empty = git(repo, "hash-object", "-t", "tree", "-w", "/dev/null");
    git(repo, "update-ref", `refs/heads/${branch}`, git(repo, "commit-tree", empty, "-m", "lone"));
    await files.getByLabel("refresh files").click();
    await files.getByText(/shares no history/).waitFor();
    expect(await files.getByRole("button", { name: "open in review" }).count()).toBe(0);
    expect(await files.getByRole("button", { name: /^(files|changes)/ }).count()).toBe(0);
    expect(await files.getByText(/ENOENT/).count()).toBe(0);
  });
}, 15000);

test("a removed worktree whose first review fails shows that error, not the missing folder", async () => {
  await withDesk(async (page, pan) => {
    const { id, cwd, repo } = await worker(pan);
    const { branch = "" } = (await pan.branchReview(id)) ?? {};
    await rm(cwd + "/draft.txt");
    await pan.settings({ "worktreeCleanup.release": true });
    await pan.release(id);
    const empty = git(repo, "hash-object", "-t", "tree", "-w", "/dev/null");
    git(repo, "update-ref", `refs/heads/${branch}`, git(repo, "commit-tree", empty, "-m", "lone"));
    await page.getByRole("button", { name: "archived", exact: true }).click();
    await page.getByRole("navigation").getByText("saved", { exact: true }).click();
    const files = await openFiles(page);
    await files.getByText(/shares no history/).waitFor();
    expect(await files.getByText(/ENOENT/).count()).toBe(0);
  });
}, 15000);

test("open a branch review and choose one worktree commit", async () => {
  await withDesk(async (page, pan) => {
    const { base } = await worker(pan);
    await page.getByRole("navigation").getByText("title codex").click();
    const files = await openFiles(page);
    await files.getByRole("button", { name: "branch · 2" }).click();
    await files.getByRole("button", { name: "open in review" }).click();
    await page.locator("[data-line]").filter({ hasText: "fresh" }).first().waitFor();
    expect(await page.getByLabel("base", { exact: true }).inputValue()).toStartWith(base);
    await page.getByLabel("review source").selectOption("commit");
    await page.getByLabel("branch commit").selectOption({ index: 1 });
    await page.locator("[data-line]").filter({ hasText: "two" }).first().waitFor();
    expect(await page.locator("[data-line]").filter({ hasText: "fresh" }).count()).toBe(0);
  });
}, 15000);

test("comments on an agent's branch review survive reopening it from the source picker", async () => {
  await withDesk(async (page, pan) => {
    const { id, cwd } = await worker(pan);
    await page.getByRole("navigation").getByText("title codex").click();
    await pan.showReview({ sessionId: id, source: { kind: "branch", cwd }, files: [], notes: [] });
    await page.locator('[data-line-type=change-deletion][data-column-number="1"]').first().click();
    await page.getByRole("button", { name: "add comment" }).click();
    await page.getByLabel("review comment", { exact: true }).fill("check this change");
    await page.getByRole("button", { name: "save comment" }).click();
    await page.getByRole("button", { name: "close review" }).click();
    await page.getByRole("button", { name: "review", exact: true }).click();
    await page.getByLabel("review source").selectOption("branch");
    await page.getByText("check this change", { exact: true }).first().waitFor();
  });
}, 15000);
