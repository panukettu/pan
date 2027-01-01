import { test, expect, spyOn } from "bun:test";

import { git, pull } from "../../test/fake-github.ts";
import { detail, files, seed, togglePulls, withGitHub } from "./github-fixture.ts";
import { pressMacOpt } from "./harness.ts";
import { button, session } from "./review-fixture.ts";

test("focus rereads the list after sign-in and retry resumes a failed page", async () => {
  await withGitHub(async (page, github, pan) => {
    await github.change((state) => {
      for (let i = 3; i <= 52; i++) state.pulls.push(pull(i, { requested: ["ada"] }));
    });
    const read = spyOn(pan, "pullRequests");
    read.mockResolvedValueOnce({ kind: "signedOut", login: "ada" });
    await togglePulls(page);
    await page.getByText(/ada signed out/).waitFor();
    expect(await button(page, "try again").count()).toBe(1);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await button(page, "Improve the editor").waitFor();
    read.mockResolvedValueOnce({ kind: "rateLimited", until: new Date().toISOString() });
    await button(page, "load more").click();
    await page.getByText(/rate limited until/).waitFor();
    read.mockResolvedValueOnce({ kind: "failed", text: "temporary problem" });
    await button(page, "try again").click();
    await page.getByText(/temporary problem/).waitFor();
    await button(page, "try again").click();
    await button(page, "Pull 52").waitFor();
    expect(await button(page, "Improve the editor").count()).toBe(1);
  });
}, 15000);

test("account trouble on focus leaves the open draft and PR mounted", async () => {
  await withGitHub(async (page, _github, pan) => {
    await detail(page);
    await button(page, "new conversation comment").click();
    const editor = page.getByLabel("GitHub draft", { exact: true });
    await editor.fill("keep open");
    const accounts = spyOn(pan, "githubAccounts");
    accounts.mockRejectedValueOnce(new Error("host hiccup"));
    for (const state of ["unreachable", "signedOut"] as const) {
      accounts.mockResolvedValueOnce({
        installed: true,
        envToken: false,
        accounts: [{ login: "ada", active: true, state }],
      });
    }
    for (const issue of [/host hiccup/, /GitHub unreachable/, /gh auth login/]) {
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await page.locator(".pull-view > p").filter({ hasText: issue }).waitFor();
      expect(await editor.count()).toBe(1);
      expect(await editor.inputValue()).toBe("keep open");
    }
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.locator(".pull-view > p").waitFor({ state: "detached" });
    expect(await editor.inputValue()).toBe("keep open");
  });
}, 15000);

test("one reload after a push replaces both the PR and the open diff", async () => {
  await withGitHub(async (page, github) => {
    await seed(github);
    await files(page);
    const cwd = github.root + "/source";
    await Bun.write(cwd + "/entry.ts", "export const title = 'Pushed'\n");
    git(cwd, "add", ".");
    git(cwd, "commit", "-qm", "push");
    const head = git(cwd, "rev-parse", "HEAD");
    git(cwd, "push", "-q", github.root + "/acme/app.git", "HEAD:refs/pull/1/head");
    await github.change((state) => {
      state.pulls[0]!.head = head;
    });
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await button(page, "head changed · reload").waitFor();
    expect(
      await page
        .locator(".pull-view")
        .getByRole("button", { name: /reload|refresh/ })
        .count(),
    ).toBe(1);
    await button(page, "head changed · reload").click();
    await page
      .locator("[data-line]")
      .getByText(/Pushed/)
      .first()
      .waitFor();
    expect(await page.locator(".pull-summary").innerText()).toContain(head.slice(0, 8));
    expect(await page.locator(".review-top").getByText("loading…").count()).toBe(0);
  });
}, 20000);

test("opening and leaving PRs and draft editors restores keyboard focus", async () => {
  await withGitHub(async (page) => {
    await detail(page);
    expect(
      await button(page, "back to pull requests").evaluate((el) => el === document.activeElement),
    ).toBe(true);
    const open = button(page, "new conversation comment");
    for (const close of ["Escape", "close draft", "clear draft"]) {
      await open.click();
      await page.getByLabel("GitHub draft", { exact: true }).fill("focus");
      if (close === "Escape") await page.keyboard.press(close);
      else await button(page, close).click();
      expect(await open.evaluate((el) => el === document.activeElement)).toBe(true);
    }
    await button(page, "back to pull requests").click();
    expect(
      await button(page, "Improve the editor").evaluate((el) => el === document.activeElement),
    ).toBe(true);
  });
}, 15000);

test("tree, patch and next file follow the same path order", async () => {
  await withGitHub(async (page, github, pan) => {
    const review = pan.review.bind(pan);
    spyOn(pan, "review").mockImplementation(async (source) => {
      const data = await review(source);
      data.files.unshift(data.files.pop()!);
      return data;
    });
    await page.setViewportSize({ width: 1500, height: 950 });
    await seed(github, 3);
    await files(page);
    await page.locator(".review-heading").nth(2).waitFor();
    const paths = await page
      .locator(".review-heading")
      .evaluateAll((els) => els.map((el) => el.getAttribute("title")));
    const tree = page.locator(".review-tree button");
    expect(await tree.evaluateAll((els) => els.map((el) => el.getAttribute("title")))).toEqual(
      paths,
    );
    for (const path of paths) {
      expect(await page.locator(".review-tree [aria-current=true]").getAttribute("title")).toBe(
        path,
      );
      await button(page, "next file").click();
    }
  });
}, 15000);

test("back and forward retrace sessions, the PR finder and PR details after closing", async () => {
  await withGitHub(async (page, github, pan) => {
    const id = await session(pan, github.root);
    await page.locator("aside .row").click();
    const selected = button(page, "copy session ID " + id);
    await selected.waitFor();
    const removed = await session(pan, github.root, "claude");
    const stale = page.locator(`aside .row[data-id="${removed}"]`);
    await stale.click();
    await detail(page);
    const search = page.getByLabel("search pull requests");
    await search.fill("https://github.com/acme/app/pull/2");
    await search.press("Enter");
    const second = page.getByRole("heading", { name: "Fix scrolling" });
    const first = page.getByRole("heading", { name: "Improve the editor" });
    const finder = page.getByLabel("search or open pull request");
    await second.waitFor();
    await button(page, "close pull requests").click();
    await button(page, "copy session ID " + removed).waitFor();
    await page.locator(`aside .row[data-id="${id}"]`).click();
    await selected.waitFor();
    const remaining = (await pan.sessions()).filter((item) => item.id !== removed);
    spyOn(pan, "sessions").mockResolvedValue(remaining);
    await button(page, "refresh sessions").click();
    await stale.waitFor({ state: "detached" });
    for (const target of [second, first, finder, selected]) {
      await pressMacOpt(page, "KeyH");
      await target.waitFor();
    }
    for (const target of [finder, first, second]) {
      await pressMacOpt(page, "KeyL");
      await target.waitFor();
    }
    await page.keyboard.press("Meta+]");
    await selected.waitFor();
    await page.keyboard.press("Meta+[");
    await second.waitFor();
    await button(page, "sessions").click();
    await page.locator("aside .row").click();
    await selected.waitFor();
    await page.keyboard.press("Meta+[");
    await second.waitFor();
  });
}, 20000);

test("Back merges finder and account opens of one PR but keeps different accounts", async () => {
  await withGitHub(async (page) => {
    await detail(page);
    for (const login of ["ada", "ADA", "bob"]) {
      await page.evaluate((login) => {
        const detail = { login, pr: { owner: "acme", repo: "app", number: 1 } };
        window.dispatchEvent(new CustomEvent("pan-open-notification", { detail }));
      }, login);
    }
    await page.getByText(/belongs to bob/).waitFor();
    await page.keyboard.press("Meta+[");
    await button(page, "conversation").waitFor();
    await page.keyboard.press("Meta+[");
    await page.getByLabel("search or open pull request").waitFor();
  });
}, 15000);

test("Back returns to the session that requested a PR review", async () => {
  await withGitHub(async (page, github, pan) => {
    await seed(github);
    const sessionId = await session(pan, github.root + "/source");
    await page.locator("aside .row").click();
    const selected = button(page, "copy session ID " + sessionId);
    await selected.waitFor();
    const pr = { login: "ada", owner: "acme", repo: "app", number: 1 };
    await pan.showReview({ sessionId, source: { kind: "pr", pr }, files: [], notes: [] });
    await page.locator('.review-heading[title="entry.ts"]').waitFor();
    await page.keyboard.press("Meta+[");
    await selected.waitFor();
  });
}, 15000);
