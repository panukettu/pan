import { expect, spyOn, test } from "bun:test";

import { withDesk } from "./harness.ts";
import {
  add,
  begin,
  button,
  comment,
  git,
  holdPatch,
  open,
  repository,
  session,
  setting,
} from "./review-fixture.ts";

test("hidden and unavailable lines stay listed without an outdated label", async () => {
  await withDesk(async (page, pan) => {
    const cwd = await repository();
    await Bun.write(cwd + "/a.txt", "pear   \napple\n");
    await session(pan, cwd);
    await begin(page);
    await comment(page);
    await setting(page, "ignore whitespace");
    await page.getByText("only whitespace changed", { exact: true }).first().waitFor();
    const saved = page.getByText("keep the pear", { exact: true }).first();
    await saved.waitFor();
    expect(await page.getByText("outdated", { exact: true }).count()).toBe(0);
    spyOn(pan, "reviewPatch").mockRejectedValue(new Error("unavailable"));
    await setting(page, "ignore whitespace");
    await page
      .getByText(/failed .*unavailable/)
      .first()
      .waitFor();
    await saved.waitFor();
    expect(await page.getByText("outdated", { exact: true }).count()).toBe(0);
    await button(page, "close review").click();
    spyOn(pan, "review").mockRejectedValue(new Error("snapshot error"));
    await button(page, "review").click();
    await page
      .getByText(/snapshot error/)
      .first()
      .waitFor();
    await saved.waitFor();
    expect(await page.getByText("outdated", { exact: true }).count()).toBe(0);
  });
}, 15000);

test("filtered reviews transfer and clear only in-scope comments", async () => {
  await withDesk(async (page, pan) => {
    const { id } = await open(page, pan);
    await comment(page);
    await page.locator('[data-line-type=change-addition][data-column-number="1"]').last().click();
    await add(page, "outside");
    await pan.showReview({ sessionId: id, files: ["a.txt"], notes: [] });
    await page.locator('.review-heading[title="new.txt"]').waitFor({ state: "detached" });
    await page.getByText("outside", { exact: true }).first().waitFor();
    await button(page, "add to composer").click();
    const draft = await page.getByLabel("message", { exact: true }).inputValue();
    expect(draft).toContain("keep the pear");
    expect(draft).not.toContain("outside");
    await button(page, "review").click();
    await page.getByText("outside", { exact: true }).first().waitFor();
    expect(await page.getByText("keep the pear", { exact: true }).count()).toBe(0);
  });
}, 15000);

test("HEAD comments follow the resolved commit across aliases", async () => {
  await withDesk(async (page, pan) => {
    const { cwd } = await open(page, pan);
    const sha = git(cwd, "rev-parse", "HEAD");
    await page.getByLabel("review source").selectOption("commit");
    const field = page.getByLabel("commit id");
    await field.fill("HEAD");
    await button(page, "go").click();
    await page.locator('[data-line-type=change-addition][data-column-number="1"]').first().click();
    await add(page, "original revision");
    await button(page, "close review").click();
    await button(page, "review").click();
    await page.getByLabel("review source").selectOption("commit");
    await field.fill(sha);
    await button(page, "go").click();
    await page.getByText("original revision", { exact: true }).first().waitFor();
  });
}, 15000);

test("a failed draft save leaves the review and comments intact", async () => {
  await withDesk(async (page, pan) => {
    await open(page, pan);
    await comment(page);
    await page.evaluate(() => {
      const save = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key.startsWith("pan.drafts.")) throw new Error("storage full");
        save.call(this, key, value);
      };
    });
    await button(page, "add to composer").click();
    await page.getByRole("alert").filter({ hasText: "storage full" }).waitFor();
    expect(await button(page, "close review").count()).toBe(1);
    await page.getByText("keep the pear", { exact: true }).first().waitFor();
    await page.reload();
    await begin(page);
    await page.getByText("keep the pear", { exact: true }).first().waitFor();
  });
}, 15000);

test("oversized drafts keep the comments and original composer text", async () => {
  await withDesk(async (page, pan) => {
    await open(page, pan);
    await comment(page);
    await page.setViewportSize({ width: 1550, height: 840 });
    await setting(page, "show thread beside");
    const draft = page.getByLabel("message", { exact: true });
    await draft.fill("x".repeat(524245));
    await button(page, "add to composer").click();
    await page
      .getByRole("alert")
      .filter({ hasText: /draft limit/ })
      .waitFor();
    expect((await draft.inputValue()).length).toBe(524245);
    await page.getByText("keep the pear", { exact: true }).first().waitFor();
  });
}, 15000);

test("composer fences enclose embedded backticks and separate prose", async () => {
  await withDesk(async (page, pan) => {
    const cwd = await repository();
    await Bun.write(cwd + "/a.txt", "> ````\n");
    await session(pan, cwd);
    await begin(page);
    await page.locator('[data-line-type=change-addition][data-column-number="1"]').first().click();
    await add(page, "separate prose");
    await button(page, "add to composer").click();
    expect(await page.getByLabel("message", { exact: true }).inputValue()).toContain(
      "\n`````\n> ````\n`````\n\nseparate prose",
    );
  });
}, 15000);

test("editing focuses the box and earlier patches preserve the caret", async () => {
  await withDesk(async (page, pan) => {
    await open(page, pan);
    await comment(page);
    await button(page, "edit comment").click();
    const field = page.getByLabel("review comment", { exact: true });
    expect(await field.evaluate((e) => e.matches(":focus"))).toBe(true);
    await button(page, "save comment").click();
    await button(page, "close review").click();
    const release = holdPatch(pan, "a.txt");
    try {
      await button(page, "review").click();
      await page
        .locator('[data-line-type=change-addition][data-column-number="1"]')
        .first()
        .click();
      await button(page, "add comment").click();
      await field.fill("start");
    } finally {
      release();
    }
    await page.locator('.review-heading[title="a.txt"]').first().waitFor();
    await page.keyboard.type(" end");
    expect(await field.inputValue()).toBe("start end");
  });
}, 15000);

test("typing with Find open preserves results and flushes unsaved edits on close", async () => {
  await withDesk(async (page, pan) => {
    await open(page, pan);
    await page.locator('[data-line-type=change-deletion][data-column-number="1"]').first().click();
    await button(page, "add comment").click();
    await button(page, "find in review").click();
    const find = page.locator(".review-code input:visible").first();
    await find.fill("pear");
    await page.locator("[data-matches]").filter({ hasText: "1" }).first().waitFor();
    await page.evaluate(() => {
      const save = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key.startsWith("review.notes."))
          document.body.dataset["writes"] = String(
            Number(document.body.dataset["writes"] ?? 0) + 1,
          );
        save.call(this, key, value);
      };
      const count = document
        .querySelector("[data-search-panel-overlay]")!
        .shadowRoot!.querySelector("[data-matches]")!;
      new MutationObserver(() => {
        document.body.dataset["reset"] = "yes";
      }).observe(count, { childList: true, attributes: true, subtree: true });
    });
    const field = page.getByLabel("review comment", { exact: true });
    await field.pressSequentially("persist this");
    expect(await page.locator("body").getAttribute("data-reset")).toBeNull();
    expect(Number(await page.locator("body").getAttribute("data-writes"))).toBeLessThan(3);
    await button(page, "close review").click();
    await page.reload();
    await begin(page);
    expect(await field.inputValue()).toBe("persist this");
  });
}, 15000);

test("unfinished input survives opening a waiting review and switching sessions", async () => {
  await withDesk(async (page, pan) => {
    const { id, cwd } = await open(page, pan);
    await session(pan, cwd, "claude");
    await page.locator('[data-line-type=change-deletion][data-column-number="1"]').first().click();
    await button(page, "add comment").click();
    const field = page.getByLabel("review comment", { exact: true });
    await field.fill("unsaved");
    await pan.showReview({ sessionId: id, files: ["a.txt"], notes: [] });
    const selected = page.locator('aside nav .row[aria-current="true"]');
    const badge = selected.locator(".review-badge");
    await badge.waitFor();
    const other = page.locator('.review-heading[title="new.txt"]');
    await other.waitFor();
    expect(await field.evaluate((el) => el.matches(":focus"))).toBe(true);
    expect(await field.inputValue()).toBe("unsaved");
    await selected.click();
    await badge.waitFor({ state: "detached" });
    await other.waitFor({ state: "detached" });
    await field.waitFor();
    expect(await field.inputValue()).toBe("unsaved");
    await field.fill("still unsaved");
    await page.locator("aside nav").getByText("title claude").click();
    await page.locator("aside nav").getByText("title codex").click();
    await button(page, "review").click();
    await field.waitFor();
    expect(await field.inputValue()).toBe("still unsaved");
  });
}, 15000);

test("failed filtered comment removal rolls back the draft before retry", async () => {
  await withDesk(async (page, pan) => {
    const { id } = await open(page, pan);
    await comment(page);
    await page.locator('[data-line-type=change-addition][data-column-number="1"]').last().click();
    await add(page, "outside");
    await button(page, "close review").click();
    const draft = page.getByLabel("message", { exact: true });
    await draft.fill("existing");
    const request = { sessionId: id, files: ["a.txt"], notes: [] };
    await pan.showReview(request);
    await page.locator(".review-listed").getByText("outside").waitFor();
    await page.evaluate(() => {
      const save = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key.startsWith("review.notes.")) throw new Error("notes full");
        save.call(this, key, value);
      };
    });
    await button(page, "add to composer").click();
    await page.getByRole("alert").filter({ hasText: "notes full" }).waitFor();
    expect(await button(page, "close review").count()).toBe(1);
    expect(await draft.inputValue()).toBe("existing");
    expect(await page.getByText("keep the pear", { exact: true }).count()).toBe(1);
    await page.reload();
    await page.locator("aside .row").first().click();
    expect(await draft.inputValue()).toBe("existing");
    await pan.showReview(request);
    await page.locator(".review-listed").getByText("outside").waitFor();
    await button(page, "add to composer").click();
    expect(await draft.inputValue()).toBe(
      "existing\n\na.txt · old 1\n```\npear\n```\n\nkeep the pear",
    );
  });
}, 15000);

test("an open local note keeps an agent review waiting after focus moves to wrap", async () => {
  await withDesk(async (page, pan) => {
    const { id } = await open(page, pan);
    await page.locator('[data-line-type=change-deletion][data-column-number="1"]').first().click();
    await button(page, "add comment").click();
    const editor = page.getByLabel("review comment", { exact: true });
    await editor.fill("keep editing");
    await setting(page, "wrap lines");
    expect(await editor.evaluate((el) => el.matches(":focus"))).toBe(false);
    await pan.showReview({ sessionId: id, files: ["new.txt"], notes: [] });
    await page.locator('aside .row[aria-current="true"] .review-badge').waitFor({ timeout: 1800 });
    expect(await editor.inputValue()).toBe("keep editing");
  });
}, 15000);
