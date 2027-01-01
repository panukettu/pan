import { test, expect, spyOn } from "bun:test";

import { detail, seed, withGitHub } from "./github-fixture.ts";
import { button, session } from "./review-fixture.ts";

const pr = { login: "ada", owner: "acme", repo: "app", number: 1 };
const note = {
  path: "entry.ts",
  side: "new",
  startLine: 1,
  line: 1,
  text: "agent suggestion",
} as const;
test("show_review filters PR files and an explicit conversion saves an editable draft without posting", async () => {
  await withGitHub(async (page, github, pan) => {
    await page.setViewportSize({ width: 1550, height: 950 });
    await seed(github, 2);
    const sessionId = await session(pan, github.root + "/source");
    await page.locator("aside .row").first().click();
    const write = spyOn(pan, "writePullRequest");
    await pan.showReview({
      sessionId,
      source: { kind: "pr", pr },
      files: ["entry.ts"],
      notes: [note],
    });
    await page.locator(".review-note").getByText("agent suggestion").waitFor();
    expect(await page.locator(".review-tree button").count()).toBe(1);
    expect(await page.locator(".pull-editor").count()).toBe(0);
    expect(await page.locator(".pull-drafts").count()).toBe(0);
    await button(page, "draft GitHub comment").click();
    const editor = page.getByLabel("GitHub draft", { exact: true });
    expect(await editor.inputValue()).toBe("agent suggestion");
    await editor.fill("unfinished edit");
    await button(page, "draft GitHub comment").click();
    expect(await editor.inputValue()).toBe("unfinished edit");
    expect(await editor.evaluate((el) => el.matches(":focus"))).toBe(true);
    await button(page, "close draft").click();
    await button(page, "drafts · 1").click();
    await page.locator(".pull-drafts button").first().click();
    await editor.fill("user edit");
    expect(write).not.toHaveBeenCalled();
    await button(page, "post single comment as ada").click();
    await page.locator(".pull-post").getByText("user edit").waitFor();
    expect(write.mock.calls[0]![0].action).toMatchObject({
      kind: "comment",
      body: "user edit",
      on: { path: "entry.ts", side: "new", line: 1 },
    });
    await button(page, "all changes").click();
    await page.locator(".review-tree button").nth(1).waitFor();
  });
}, 20000);
test("a PR review waiting on another session opens its single commit with no GitHub draft action", async () => {
  await withGitHub(async (page, github, pan) => {
    await detail(page);
    await button(page, "close pull requests").click();
    await seed(github);
    const cwd = github.root + "/source";
    const first = await session(pan, cwd);
    const second = await session(pan, cwd);
    await page
      .locator('[data-id="' + first + '"]')
      .first()
      .click();
    const commit = (await github.state()).pulls[0]!.head;
    await pan.showReview({
      sessionId: second,
      source: { kind: "pr", pr, commit },
      notes: [note],
      files: [],
    });
    expect(await page.locator(".pull-view").count()).toBe(0);
    await page
      .locator('[data-id="' + second + '"]')
      .first()
      .click();
    await button(page, "all changes").waitFor();
    await page.locator(".review-note").getByText("agent suggestion").waitFor();
    expect(await button(page, "draft GitHub comment").count()).toBe(0);
  });
}, 20000);
