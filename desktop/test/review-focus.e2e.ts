import { expect, test } from "bun:test";

import type { Locator, Page } from "playwright-core";

import type { Pan } from "../../src/core/pan.ts";
import { withDesk } from "./harness.ts";
import {
  setting,
  begin,
  button,
  comment,
  git,
  open,
  repository,
  session,
} from "./review-fixture.ts";

async function compact(page: Page, pan: Pan) {
  await open(page, pan);
  await page.setViewportSize({ width: 700, height: 700 });
  await page.locator(".review-tree").waitFor({ state: "hidden" });
}

async function focused(locator: Locator) {
  expect(await locator.evaluate((el) => el.matches(":focus"))).toBe(true);
}

test("Escape dismisses the active surface before the drawer", async () => {
  await withDesk(async (page, pan) => {
    await compact(page, pan);
    await page.locator('[data-line-type=change-deletion][data-column-number="1"]').first().click();
    await button(page, "add comment").click();
    const field = page.getByLabel("review comment", { exact: true });
    await field.fill("unsaved");
    await button(page, "file tree").click();
    const tree = page.locator(".review-tree");
    await tree.waitFor();
    for (const [key, selector] of [
      ["Meta+Shift+p", "dialog[open]"],
      ["Control+x", "#files:popover-open"],
      ["Meta+f", ".review-code input:visible"],
    ] as const) {
      await page.keyboard.press(key);
      const surface = page.locator(selector).first();
      await surface.waitFor();
      await page.keyboard.press("Escape");
      await surface.waitFor({ state: "hidden" });
      expect(await tree.isVisible()).toBe(true);
    }
    await page.keyboard.press("Meta+f");
    const find = page.locator(".review-code input:visible").first();
    await find.waitFor();
    await field.press("Escape");
    await field.waitFor({ state: "hidden" });
    expect(await find.isVisible()).toBe(true);
    expect(await tree.isVisible()).toBe(true);
  });
}, 15000);

test("drawer Escape returns to the tree toggle and closing review returns to the composer", async () => {
  await withDesk(async (page, pan) => {
    await compact(page, pan);
    const toggle = button(page, "file tree");
    await toggle.click();
    await page.locator(".review-tree button").first().press("Escape");
    await page.locator(".review-tree").waitFor({ state: "hidden" });
    await focused(toggle);
    await button(page, "close review").click();
    await focused(page.getByLabel("message", { exact: true }));
  });
}, 15000);

test("page keys belong to the focused list or foreground surface", async () => {
  await withDesk(async (page, pan) => {
    await page.setViewportSize({ width: 1550, height: 670 });
    const cwd = await repository();
    for (let i = 0; i < 40; i++) await Bun.write(cwd + "/extra" + i, "more\n".repeat(12));
    await session(pan, cwd);
    await begin(page);
    await page.locator(".review-top").getByText("loading…").waitFor({ state: "hidden" });
    const code = page.locator(".review-code");
    await page.locator(".review-tree button").first().press("End");
    expect(await code.evaluate((el) => el.scrollTop)).toBe(0);
    await page.waitForFunction(() => document.querySelector(".review-tree")!.scrollTop > 0);
    await comment(page);
    await Bun.write(cwd + "/a.txt", "pear\napple\n");
    await button(page, "reload review").click();
    const edit = page.locator(".review-listed button").first();
    await edit.waitFor();
    await edit.press("PageDown");
    expect(await code.evaluate((el) => el.scrollTop)).toBe(0);
    await button(page, "files").click();
    await page.locator("#files:popover-open").waitFor();
    await page.keyboard.press("End");
    expect(await code.evaluate((el) => el.scrollTop)).toBe(0);
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 700, height: 670 });
    await button(page, "toggle sidebar").click();
    await page.locator(".backdrop").waitFor();
    await page.evaluate(() => (document.activeElement as HTMLElement)?.blur());
    await page.keyboard.press("PageDown");
    expect(await code.evaluate((el) => el.scrollTop)).toBe(0);
  });
}, 15000);

async function longReview(page: Page, pan: Pan) {
  await page.setViewportSize({ width: 1550, height: 700 });
  const cwd = await repository();
  await Bun.write(cwd + "/a.txt", "fruit\n".repeat(800));
  await session(pan, cwd);
  await begin(page);
  await page.locator('[data-line-type=change-addition][data-column-number="1"]').first().click();
}

async function scrollToEnd(page: Page) {
  await page.locator(".review-code").evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await page.locator("[data-line]").filter({ hasText: "untracked content" }).first().waitFor();
}

test("offscreen add focuses the editor when its line mounts", async () => {
  await withDesk(async (page, pan) => {
    await longReview(page, pan);
    await scrollToEnd(page);
    await button(page, "add comment").click();
    const field = page.getByLabel("review comment", { exact: true });
    await field.waitFor();
    await focused(field);
  });
}, 15000);

test("layout changes forget the deleted comment destination", async () => {
  await withDesk(async (page, pan) => {
    await longReview(page, pan);
    await button(page, "add comment").click();
    await page.getByLabel("review comment", { exact: true }).fill("first");
    await button(page, "save comment").click();
    await button(page, "delete comment").click();
    await scrollToEnd(page);
    const cog = button(page, "review settings");
    await cog.focus();
    await page.keyboard.press("Enter");
    await page.locator('#review-settings [aria-label="unified"]:focus').waitFor();
    await page.keyboard.press("ArrowDown");
    await focused(button(page, "split"));
    await page.keyboard.press("Escape");
    await focused(cog);
    await setting(page, "split");
    await page.locator("[data-diff-type=split]").first().waitFor();
    await focused(cog);
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    expect(await page.locator(".review-code").evaluate((el) => el.scrollTop)).toBeGreaterThan(
      10000,
    );
  });
}, 15000);

test("comment actions return focus to edit, the next comment or the diff", async () => {
  await withDesk(async (page, pan) => {
    await open(page, pan);
    await comment(page);
    const edit = button(page, "edit comment");
    await focused(edit);
    await edit.click();
    const field = page.getByLabel("review comment", { exact: true });
    await field.press("Escape");
    await focused(edit);
    await page.locator('[data-line-type=change-addition][data-column-number="2"]').first().click();
    await button(page, "add comment").click();
    await field.fill("next");
    await field.press("Meta+Enter");
    await focused(edit.last());
    await button(page, "delete comment").first().click();
    await focused(edit);
    await button(page, "delete comment").press("Enter");
    const code = page.locator(".review-code");
    await focused(code);
    expect(await code.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe("none");
    const indicator = await page.locator(".review-doc").evaluate((el) => {
      const style = getComputedStyle(el, "::after");
      return [style.height, style.backgroundColor, style.zIndex];
    });
    expect(indicator[0]).toBe("2px");
    expect(indicator[1]).not.toBe("rgba(0, 0, 0, 0)");
    expect(Number(indicator[2])).toBeGreaterThan(0);
  });
}, 15000);

test("source and commit pickers keep focus across review changes", async () => {
  await withDesk(async (page, pan) => {
    const cwd = await repository();
    const { sessions } = await pan.start({
      agents: [{ profile: "codex" }],
      cwd,
      worktree: "worktree",
      text: "FAST",
    });
    const dir = sessions[0]!.cwd;
    for (const text of ["first change", "second change"]) {
      await Bun.write(dir + "/a.txt", text + "\n");
      git(dir, "commit", "-qam", text);
    }
    await Bun.write(dir + "/a.txt", "dirty\n");
    await begin(page);
    const source = page.getByLabel("review source");
    await source.focus();
    await source.selectOption("commit");
    const picker = page.getByLabel("branch commit");
    await page.locator("[data-line]").filter({ hasText: "second change" }).first().waitFor();
    await focused(source);
    await picker.focus();
    await picker.selectOption({ index: 1 });
    await page
      .locator("[data-line-type=change-addition]")
      .filter({ hasText: "first change" })
      .first()
      .waitFor();
    await focused(picker);
    await source.focus();
    await source.selectOption("uncommitted");
    await page.locator("[data-line]").filter({ hasText: "dirty" }).first().waitFor();
    await focused(source);
  });
}, 15000);
