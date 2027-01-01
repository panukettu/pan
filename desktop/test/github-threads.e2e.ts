import { test, expect } from "bun:test";

import { files, seed, withGitHub } from "./github-fixture.ts";
import { setting, button } from "./review-fixture.ts";

test("line threads stay in the diff, file and outdated discussions remain accessible", async () => {
  await withGitHub(async (page, github) => {
    await seed(github);
    await github.change((state) => {
      state.pulls[0]!.threads = ["old", "new", "file", "outdated"].map((body, i) => ({
        id: "t" + i,
        path: "entry.ts",
        side: i === 0 ? "LEFT" : "RIGHT",
        line: i > 1 ? null : 1,
        file: i === 2,
        outdated: i === 3,
        resolved: i === 1,
        comments: [{ author: "bob", id: "c" + i, body: body + " remark" }],
      }));
    });
    await files(page);
    await page.locator(".review-code").getByText("old remark").waitFor();
    await button(page, "resolved · entry.ts · new 1").click();
    await page.getByText("new remark").waitFor();
    await page.getByText("file remark").waitFor();
    await page.getByText("outdated remark").waitFor();
    await setting(page, "split");
    await page.locator(".review-code").getByText("old remark").waitFor();
    await page
      .locator(".pull-thread")
      .filter({ hasText: "old remark" })
      .getByRole("button", { name: "resolve" })
      .click();
    await button(page, "resolved · entry.ts · old 1").waitFor();
    await button(page, "mark viewed").click();
    await button(page, "mark unviewed").waitFor();
    expect((await github.state()).pulls[0]!.viewed["ada"]!["entry.ts"]).toBe("VIEWED");
  });
}, 20000);

test("suggestions quote selected new lines and posted comments support replies, reactions, editing and deletion", async () => {
  await withGitHub(async (page, github) => {
    await seed(github);
    await files(page);
    await page.locator('[data-line-type=change-addition][data-column-number="1"]').first().click();
    await button(page, "GitHub comment").click();
    await button(page, "insert suggestion").click();
    const editor = page.getByLabel("GitHub draft", { exact: true });
    expect(await editor.inputValue()).toBe("```suggestion\nexport const title = 'Published'\n```");
    await button(page, "post single comment as ada").click();
    await page
      .locator(".pull-post code")
      .getByText(/Published/)
      .waitFor();
    await button(page, "reply").click();
    expect(await page.locator(".pull-editor .pull-author bdi").allTextContents()).toEqual([
      "entry.ts",
    ]);
    await editor.fill("one more");
    await button(page, "post single comment as ada").click();
    const reply = page.locator(".pull-post").filter({ hasText: "one more" });
    await reply.locator("select").selectOption("ROCKET");
    await reply.getByRole("button", { name: "remove ROCKET" }).waitFor();
    await reply.getByRole("button", { name: "edit" }).click();
    await editor.fill("amended");
    await button(page, "save edit as ada").click();
    await page.getByText("amended", { exact: true }).waitFor();
    await page
      .locator(".pull-post")
      .filter({ hasText: "amended" })
      .getByRole("button", { name: "delete" })
      .click();
    await button(page, "confirm delete as ada").click();
    await page.getByText("amended", { exact: true }).waitFor({ state: "detached" });
    expect((await github.state()).pulls[0]!.threads[0]!.comments.length).toBe(1);
  });
}, 30000);

test("every file keeps the chosen layout when revisiting a scrolled discussion", async () => {
  await withGitHub(async (page, github) => {
    await page.setViewportSize({ width: 1500, height: 890 });
    const paths = await seed(github, 36);
    await github.change((state) => {
      state.pulls[0]!.threads = paths.map((path, i) => ({
        path,
        side: "RIGHT",
        id: "t" + i,
        line: 1,
        comments: [{ author: "bob", id: "c" + i, body: "check this title " + i }],
      }));
    });
    await files(page);
    await page.getByText("check this title 1", { exact: true }).waitFor();
    const code = page.locator(".review-code");
    await button(page, "modified src/editor/file035.ts").click();
    await page.getByText("check this title 35").waitFor();
    await code.evaluate((el) => {
      el.scrollTop = 0;
    });
    await page.getByText("check this title 1", { exact: true }).waitFor();
    await setting(page, "split");
    await page.locator("[data-diff-type=split]").first().waitFor();
    await button(page, "modified src/editor/file035.ts").click();
    await page.getByText("check this title 35").waitFor();
    await page.locator("[data-diff-type=single]").first().waitFor({ state: "detached" });
    expect(await page.locator("[data-diff-type=split]").count()).toBeGreaterThan(1);
  });
}, 20000);

test("comment timestamps omit seconds and small actions omit the login", async () => {
  await withGitHub(async (page, github) => {
    await seed(github);
    await files(page);
    await button(page, "comment on file").click();
    await page.getByLabel("GitHub draft", { exact: true }).fill("a comment");
    await button(page, "post single comment as ada").click();
    const post = page.locator(".pull-post");
    expect(await post.locator("time").innerText()).not.toMatch(/\d+:\d+:\d+/);
    expect(await post.innerText()).not.toContain("as ada");
  });
}, 15000);
