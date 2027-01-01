import { expect, test } from "bun:test";

import type { Page } from "playwright-core";

import { withDesk } from "./harness.ts";
import {
  setting,
  git,
  repository,
  session,
  button,
  open,
  comment,
  holdPatch,
} from "./review-fixture.ts";

async function checkFiles(page: Page, split: boolean) {
  await setting(page, split ? "split" : "unified");
  await page
    .locator(split ? "[data-diff-type=split]" : "[data-unified]")
    .first()
    .waitFor();
  for (const name of [
    "modified a.txt",
    "added added.txt",
    "renamed before.txt → after.txt",
    "deleted gone.txt",
    "added image.bin",
    "added new.txt",
  ]) {
    await button(page, name).waitFor();
  }
  for (const text of ["staged", "removed", "untracked content"]) {
    await page.locator("[data-line]").filter({ hasText: text }).first().waitFor();
  }
  await page.getByText("binary", { exact: true }).first().waitFor();
}

test("review changes and navigate the same files in split and unified", async () => {
  await withDesk(async (page, pan) => {
    await page.setViewportSize({ width: 1550, height: 1000 });
    await open(page, pan);
    await checkFiles(page, true);
    await checkFiles(page, false);
    await setting(page, "split");
    await page.setViewportSize({ width: 700, height: 768 });
    await page.locator("[data-unified]").first().waitFor();
    await page.setViewportSize({ width: 1550, height: 1000 });
    await page.locator("[data-diff-type=split]").first().waitFor();
  });
}, 15000);

test("old-side review comments persist across restart and append to the existing draft", async () => {
  await withDesk(async (page, pan) => {
    const cwd = await repository();
    await session(pan, cwd);
    await page.locator("aside .row").first().click();
    const draft = page.getByRole("textbox", { name: "message" });
    await draft.fill("Existing draft");
    await button(page, "review").click();
    await comment(page);
    await page.reload();
    await page.locator("aside .row").first().click();
    await button(page, "review").click();
    await page.getByText("keep the pear", { exact: true }).first().waitFor();
    await button(page, "add to composer").click();
    expect(await draft.inputValue()).toMatch(
      /^Existing draft\n\n.*a\.txt.*old.*1\n```\npear\n```\n\nkeep the pear/su,
    );
  });
}, 15000);

test("a stale review keeps its patch until reload, then lists outdated comments", async () => {
  await withDesk(async (page, pan) => {
    const { cwd } = await open(page, pan);
    await page.locator('[data-line-type=change-addition][data-column-number="1"]').first().click();
    await button(page, "add comment").click();
    await page.getByLabel("review comment", { exact: true }).fill("keep the pear");
    await button(page, "save comment").click();
    await Bun.write(cwd + "/a.txt", "lemon\n");
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await button(page, "changes updated · reload").waitFor();
    await page.getByText("keep the pear", { exact: true }).first().waitFor();
    await button(page, "changes updated · reload").click();
    await page.getByText("outdated", { exact: true }).first().waitFor();
    await page.getByText("keep the pear", { exact: true }).first().waitFor();
    await button(page, "delete comment").click();
    await page.getByText("keep the pear", { exact: true }).waitFor({ state: "detached" });
  });
}, 15000);

test("show_review opens the selected session and badges another until selected", async () => {
  await withDesk(async (page, pan) => {
    const cwd = await repository();
    const a = await session(pan, cwd);
    const b = await session(pan, cwd, "claude");
    await page.locator("aside nav").getByText("title codex").click();
    const note = { path: "a.txt", side: "new" as const, startLine: 1, line: 1 };
    await pan.showReview({
      sessionId: b,
      files: ["a.txt"],
      notes: [{ ...note, text: "second note" }],
    });
    await page.locator("aside").getByText("review", { exact: true }).waitFor();
    const filter = page.getByLabel("search sessions");
    const dot = button(page, "sessions").getByTitle("review waiting");
    await filter.fill("codex");
    await page.locator("aside .review-badge").waitFor({ state: "hidden" });
    expect(await dot.isVisible()).toBe(true);
    await filter.clear();
    await page.locator("aside .review-badge").waitFor();
    expect(await dot.isVisible()).toBe(false);
    await filter.blur();
    expect(await button(page, "close review").count()).toBe(0);
    await pan.showReview({
      sessionId: a,
      files: ["a.txt"],
      notes: [{ ...note, text: "first note" }],
    });
    await page.getByText("first note", { exact: true }).first().waitFor();
    expect(await button(page, "added new.txt").count()).toBe(0);
    await page.locator("aside nav").getByText("title claude").click();
    await page.getByText("second note", { exact: true }).first().waitFor();
    await page.getByText("agent", { exact: true }).first().waitFor();
    expect(await page.getByText("first note", { exact: true }).count()).toBe(0);
    expect(await button(page, "add to composer").count()).toBe(0);
  });
}, 15000);

test("an older host exposes no review commands, toolbar or Files entry", async () => {
  await withDesk(async (page, pan) => {
    await session(pan, await repository());
    await page.goto(page.url() + "&legacy-host");
    await page.locator("aside .row").first().click();
    expect(await button(page, "review").count()).toBe(0);
    const free = await page.evaluate(() =>
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", {
          code: "KeyR",
          key: "r",
          metaKey: true,
          altKey: true,
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    expect(free).toBe(true);
    await button(page, "files").click();
    await page.getByRole("button", { name: /^changes ·/u }).click();
    expect(await button(page, "open in review").count()).toBe(0);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Meta+Shift+p");
    await page.getByRole("combobox", { name: "commands" }).fill(">review");
    expect(
      await page
        .getByRole("dialog")
        .getByText(/review/u)
        .count(),
    ).toBe(0);
  });
}, 15000);

test("Files opens a plain folder review with large, empty and whitespace-only files and a manual commit", async () => {
  await withDesk(async (page) => {
    const cwd = await repository();
    await Bun.write(cwd + "/a.txt", "pear   \napple\n");
    await Bun.write(cwd + "/empty.txt", "");
    await Bun.write(cwd + "/huge.txt", new Uint8Array(10 * 1024 * 1024 + 1));
    await page.goto(page.url() + "&remote=studio");
    await button(page, "choose folder").click();
    await page.getByLabel("folder", { exact: true }).fill(cwd);
    await page.getByLabel("folder", { exact: true }).press("Enter");
    await button(page, "choose folder").waitFor();
    await button(page, "files").click();
    await page.getByRole("button", { name: /^changes ·/u }).click();
    await button(page, "open in review").click();
    await page.getByText("large file", { exact: true }).first().waitFor();
    await page.getByText("empty", { exact: true }).first().waitFor();
    await setting(page, "ignore whitespace");
    await page.getByText("only whitespace changed", { exact: true }).first().waitFor();
    await page.getByLabel("review source").selectOption("commit");
    await page.getByLabel("commit id").fill("HEAD");
    await button(page, "go").click();
    await page.locator("[data-line]").filter({ hasText: "pear" }).first().waitFor();
    expect(await page.getByText("last turn", { exact: true }).count()).toBe(0);
  });
}, 15000);

test("line ranges stay editable across layouts, find and a session switch", async () => {
  await withDesk(async (page, pan) => {
    const { cwd } = await open(page, pan);
    const added = page.locator("[data-line-type=change-addition][data-column-number]");
    await added.first().click();
    await added.nth(1).click({ modifiers: ["Shift"] });
    await button(page, "add comment").click();
    const field = page.getByLabel("review comment", { exact: true });
    await field.fill("try another fruit");
    await setting(page, "split");
    await button(page, "save comment").click();
    await button(page, "edit comment").click();
    await field.fill("add pears");
    await button(page, "save comment").click();
    await session(pan, cwd, "claude");
    await page.locator("aside nav").getByText("title claude").click();
    await page.locator("aside nav").getByText("title codex").click();
    await page.keyboard.press("Alt+Meta+r");
    await page.getByText("add pears", { exact: true }).first().waitFor();
    await button(page, "find in review").click();
    const find = page.locator(".review-code input:visible").first();
    await find.fill("plum");
    await find.press("Escape");
    await button(page, "add to composer").click();
    expect(await page.getByRole("textbox", { name: "message" }).inputValue()).toContain(
      "a.txt · new 1-2\n```\nplum\npeach\n```\n\nadd pears",
    );
  });
}, 15000);

test("turn end checks the version and a released session reports a missing turn snapshot", async () => {
  await withDesk(async (page, pan) => {
    const { id, cwd } = await open(page, pan);
    await Bun.write(cwd + "/turn.txt", "changed\n");
    await pan.send({ ids: [id], text: "FAST" });
    await button(page, "changes updated · reload").waitFor();
    await Bun.write(cwd + "/turn.txt", "changed again\n");
    await page.getByLabel("review source").selectOption("turn");
    await page.locator("[data-line]").filter({ hasText: "changed" }).first().waitFor();
    await pan.release(id);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page
      .getByRole("alert")
      .filter({ hasText: /no snapshot of a turn/u })
      .waitFor();
  });
}, 15000);

test("later files appear while the first patch is stalled, then show its failure", async () => {
  await withDesk(async (page, pan) => {
    const cwd = await repository();
    await Bun.write(cwd + "/z.txt", "last file\n");
    await session(pan, cwd);
    const release = holdPatch(pan, "a.txt", "patch unavailable");
    try {
      await page.locator("aside .row").first().click();
      await button(page, "review").click();
      await page.locator("[data-line]").filter({ hasText: "last file" }).first().waitFor();
      await page.getByText("loading…", { exact: true }).first().waitFor();
    } finally {
      release();
    }
    await page
      .locator(".review-label")
      .filter({ hasText: /failed .*patch unavailable/ })
      .first()
      .waitFor();
  });
}, 15000);

test("choosing a file in the tree before its patch arrives navigates there once loaded", async () => {
  await withDesk(async (page, pan) => {
    await page.setViewportSize({ width: 1550, height: 800 });
    const cwd = await repository();
    await Bun.write(cwd + "/new.txt", "a long change\n".repeat(900));
    await Bun.write(cwd + "/z.txt", "last file\n");
    await session(pan, cwd);
    const release = holdPatch(pan, "z.txt");
    try {
      await page.locator("aside .row").first().click();
      await button(page, "review").click();
      await page.locator("[data-line]").filter({ hasText: "a long change" }).first().waitFor();
      await button(page, "added z.txt").click();
    } finally {
      release();
    }
    await page.locator("[data-line]").filter({ hasText: "last file" }).first().waitFor();
    await button(page, "previous file").click();
    await page.locator(".review-heading[title='new.txt']").first().click();
    await page
      .locator("[data-line]")
      .filter({ hasText: "a long change" })
      .first()
      .waitFor({ state: "detached" });
  });
}, 15000);

test("an old-side comment on a rename uses its new path in the composer", async () => {
  await withDesk(async (page, pan) => {
    const cwd = await repository();
    const lines = "one\ntwo\nthree\nfour\nfive\nsix\nseven\n";
    await Bun.write(cwd + "/after.txt", lines);
    git(cwd, "add", "after.txt");
    git(cwd, "commit", "-qm", "prepare rename");
    git(cwd, "mv", "after.txt", "final.txt");
    await Bun.write(cwd + "/final.txt", lines.replace("four", "changed"));
    await session(pan, cwd);
    await page.locator("aside .row").first().click();
    await button(page, "review").click();
    await page.locator('[data-line-type=change-deletion][data-column-number="4"]').first().click();
    await button(page, "add comment").click();
    await page.getByLabel("review comment", { exact: true }).fill("check fourth");
    await button(page, "save comment").click();
    await button(page, "add to composer").click();
    expect(await page.getByRole("textbox", { name: "message" }).inputValue()).toBe(
      "final.txt · old 4\n```\nfour\n```\n\ncheck fourth",
    );
  });
}, 15000);

test("opening local review with the shortcut closes the narrow sidebar", async () => {
  await withDesk(async (page, pan) => {
    await session(pan, await repository());
    await page.locator("aside .row").first().click();
    await page.setViewportSize({ width: 700, height: 768 });
    await button(page, "close sidebar").waitFor();
    await page.keyboard.press("Alt+Meta+r");
    await page.locator(".review-code").waitFor();
    expect(await page.locator("aside").isVisible()).toBe(false);
  });
}, 15000);
