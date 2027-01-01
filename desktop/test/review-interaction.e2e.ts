import { expect, test } from "bun:test";

import { withDesk } from "./harness.ts";
import { setting, begin, button, git, open, repository, session } from "./review-fixture.ts";

test("reload and whitespace reset the selected range", async () => {
  await withDesk(async (page, pan) => {
    const { cwd } = await open(page, pan);
    const line = page.locator('[data-line-type=change-addition][data-column-number="1"]').first();
    await line.click();
    await Bun.write(cwd + "/a.txt", "different\n");
    await button(page, "reload review").click();
    await page.locator("[data-line]").filter({ hasText: "different" }).first().waitFor();
    expect(await button(page, "add comment").count()).toBe(0);
    await line.click();
    await setting(page, "ignore whitespace");
    await line.waitFor();
    expect(await button(page, "add comment").count()).toBe(0);
    await setting(page, "ignore whitespace");
    await line.waitFor();
    expect(await button(page, "add comment").count()).toBe(0);
  });
}, 15000);

test("cross-hunk ranges explain why commenting is disabled", async () => {
  await withDesk(async (page, pan) => {
    const cwd = await repository();
    const original = Array.from({ length: 30 }, (_, i) => "item" + i + "\n").join("");
    await Bun.write(cwd + "/a.txt", original);
    git(cwd, "commit", "-qam", "lines");
    await Bun.write(
      cwd + "/a.txt",
      original.replace("item1\n", "updated\n").replace("item27", "end"),
    );
    await session(pan, cwd);
    await begin(page);
    await page.locator('[data-line-type=change-addition][data-column-number="2"]').first().click();
    await page
      .locator('[data-line-type=change-addition][data-column-number="28"]')
      .first()
      .click({ modifiers: ["Shift"] });
    expect(await page.evaluate(() => getSelection()?.toString())).toBe("");
    expect(await button(page, "add comment").isDisabled()).toBe(true);
    expect(await button(page, "add comment").getAttribute("title")).toMatch(/hunk/);
  });
}, 15000);

test("next comment passes distinct notes sharing a line", async () => {
  await withDesk(async (page, pan) => {
    const cwd = await repository();
    await Bun.write(cwd + "/a.txt", "fruit\n".repeat(900));
    const id = await session(pan, cwd);
    await page.locator("aside .row").first().click();
    const anchor = { path: "a.txt", side: "new" as const, startLine: 1, line: 1 };
    await pan.showReview({
      sessionId: id,
      files: [],
      notes: [
        { ...anchor, text: "first" },
        { ...anchor, text: "second" },
        { ...anchor, startLine: 900, line: 900, text: "tail note" },
      ],
    });
    await page.getByText("first", { exact: true }).first().waitFor();
    for (let i = 0; i < 3; i += 1) await button(page, "next comment").click();
    await page.getByText("tail note", { exact: true }).first().waitFor();
  });
}, 15000);

test("review page keys scroll code and Find keeps option arrows", async () => {
  await withDesk(async (page, pan) => {
    const cwd = await repository();
    await Bun.write(cwd + "/a.txt", "fruit\n".repeat(800));
    await session(pan, cwd);
    await begin(page);
    await button(page, "review").focus();
    await page.keyboard.press("End");
    await page.locator("[data-line]").filter({ hasText: "untracked content" }).first().waitFor();
    await page.keyboard.press("Home");
    await page.waitForFunction(() => document.querySelector(".review-code")!.scrollTop === 0);
    await button(page, "find in review").click();
    const find = page.locator(".review-code input:visible").first();
    await find.focus();
    const free = await find.evaluate((el) =>
      el.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "ArrowDown",
          code: "ArrowDown",
          altKey: true,
          composed: true,
          cancelable: true,
          bubbles: true,
        }),
      ),
    );
    expect(free).toBe(true);
    await find.press("Escape");
    await page.evaluate(() => document.body.focus());
    await page.keyboard.press("PageDown");
    await page.waitForFunction(() => document.querySelector(".review-code")!.scrollTop > 100);
    await page.keyboard.press("End");
    await page.locator("[data-line]").filter({ hasText: "untracked content" }).first().waitFor();
    await page.keyboard.press("Home");
    await page.waitForFunction(() => document.querySelector(".review-code")!.scrollTop === 0);
  });
}, 15000);

test("comment Escape and command Enter stay in the editor", async () => {
  await withDesk(async (page, pan) => {
    await open(page, pan);
    await page.locator('[data-line-type=change-deletion][data-column-number="1"]').first().click();
    const field = page.getByLabel("review comment", { exact: true });
    await page.evaluate(() =>
      window.addEventListener("keydown", (e) => {
        if (["Escape", "Enter"].includes(e.key)) document.body.dataset["leaked"] = e.key;
      }),
    );
    await button(page, "add comment").click();
    await field.press("Escape");
    await button(page, "add comment").click();
    await field.fill("saved");
    await field.press("Meta+Enter");
    await page.getByText("saved", { exact: true }).first().waitFor();
    expect(await page.locator("body").getAttribute("data-leaked")).toBeNull();
  });
}, 15000);

test("drawer dismisses on Escape and outside click", async () => {
  await withDesk(async (page, pan) => {
    await open(page, pan);
    await page.setViewportSize({ width: 650, height: 740 });
    const tree = page.getByRole("navigation", { name: "review files" });
    await tree.waitFor({ state: "hidden" });
    await button(page, "file tree").click();
    await tree.waitFor();
    await page.keyboard.press("Escape");
    await tree.waitFor({ state: "hidden" });
    await button(page, "file tree").click();
    await tree.waitFor();
    await page.mouse.click(580, 450);
    await tree.waitFor({ state: "hidden" });
  });
}, 15000);

test("tree joins single-child folders and keeps filename prefixes", async () => {
  await withDesk(async (page, pan) => {
    await page.setViewportSize({ width: 1550, height: 840 });
    const cwd = await repository();
    await Bun.write(
      cwd + "/src/features/review/long-filename-for-the-current-review-component-and-toolbar.ts",
      "content",
    );
    await session(pan, cwd);
    await begin(page);
    const tree = page.locator(".review-tree");
    const folder = tree.locator("summary").filter({ hasText: /^src\/features\/review$/ });
    await folder.waitFor();
    expect(
      await folder.evaluate(
        (el) =>
          el.parentElement!.clientHeight - el.clientHeight - el.nextElementSibling!.clientHeight,
      ),
    ).toBe(0);
    expect(
      await tree
        .getByText(/^long-filename/)
        .evaluate((e) => getComputedStyle(e.parentElement!).direction),
    ).toBe("ltr");
  });
}, 15000);

test("pending reviews reach collapsed parents and categories and disappear on archive", async () => {
  await withDesk(async (page, pan) => {
    const cwd = await repository();
    const id = await session(pan, cwd);
    const { sessions } = await pan.start({
      agents: [{ profile: "claude" }],
      cwd,
      parentId: id,
      text: "FAST",
    });
    const child = sessions[0]!.id;
    await page.locator("aside .row").first().click();
    await pan.showReview({ sessionId: child, files: [], notes: [] });
    await page.locator("aside .row .review-badge").waitFor();
    const prompt = page.getByLabel("message", { exact: true });
    await prompt.fill("/category garden");
    await prompt.press("Enter");
    const folder = page.locator('aside [data-category="garden"]');
    await folder.waitFor();
    if ((await folder.getAttribute("aria-expanded")) === "true") await folder.click();
    await folder.locator(".review-badge").waitFor();
    await pan.archive({ ids: [child], archived: true });
    await folder.locator(".review-badge").waitFor({ state: "hidden" });
    await button(page, "archived").click();
    await page.locator("aside .row").first().waitFor();
    expect(await page.locator("aside .review-badge").count()).toBe(0);
  });
}, 15000);

test("renames show the new basename and keep both paths in the title", async () => {
  await withDesk(async (page, pan) => {
    await page.setViewportSize({ width: 1550, height: 840 });
    const cwd = await repository();
    await Bun.write(cwd + "/src/features/old.ts", "old code");
    git(cwd, "add", ".");
    git(cwd, "commit", "-qm", "folder");
    git(cwd, "mv", "src/features/old.ts", "src/features/new.ts");
    await session(pan, cwd);
    await begin(page);
    const paths = "src/features/old.ts → src/features/new.ts";
    const row = button(page, "renamed " + paths);
    expect(await row.getAttribute("title")).toBe(paths);
    const name = row.locator(".review-path");
    expect(await name.textContent()).toBe("new.ts");
    expect(
      await name.evaluate(
        (el) =>
          el.scrollWidth <= el.clientWidth &&
          el.clientHeight <= parseFloat(getComputedStyle(el).lineHeight),
      ),
    ).toBe(true);
  });
}, 15000);

test("show_review ignores an already archived session", async () => {
  await withDesk(async (page, pan) => {
    const cwd = await repository();
    const id = await session(pan, cwd);
    const other = await session(pan, cwd, "claude");
    await page.locator("aside nav").getByText("title codex").click();
    await pan.archive({ ids: [other], archived: true });
    await button(page, "archived").click();
    await page.locator("aside nav").getByText("title claude").waitFor();
    await pan.showReview({ sessionId: other, files: [], notes: [] });
    await pan.showReview({ sessionId: id, files: [], notes: [] });
    await button(page, "close review").waitFor();
    expect(await page.locator("aside .review-badge").count()).toBe(0);
  });
}, 15000);

test("Find keeps the completed count while newly visible files highlight", async () => {
  await withDesk(async (page, pan) => {
    const cwd = await repository();
    for (let i = 0; i < 30; i++)
      await Bun.write(cwd + "/f" + i + ".ts", 'export const v = "MATCH_";\n'.repeat(12));
    await session(pan, cwd);
    await begin(page);
    await page.locator(".review-top").getByText("loading…").waitFor({ state: "hidden" });
    await button(page, "find in review").click();
    await page.locator(".review-code input:visible").first().fill("MATCH_");
    const count = page.locator("[data-matches]").filter({ hasText: /360/ }).first();
    await count.evaluate((el) => {
      new MutationObserver(() => {
        if (!el.textContent?.includes("360")) document.body.dataset["lostCount"] = "yes";
      }).observe(el, { childList: true, attributes: true, subtree: true });
    });
    for (let i = 1; i <= 5; i++) {
      await page.locator(".review-code").evaluate((el, n) => {
        el.scrollTop = n * 600;
      }, i);
      await page.waitForTimeout(80);
    }
    expect(await page.locator("body").getAttribute("data-lost-count")).toBeNull();
    expect(await count.innerText()).toContain("360");
  });
}, 15000);

test("an agent review waits during Find and opens when the keyboard selects the current session", async () => {
  await withDesk(async (page, pan) => {
    const { id } = await open(page, pan);
    await button(page, "find in review").click();
    const find = page.locator(".review-code input:visible").first();
    await find.fill("pear");
    await pan.showReview({ sessionId: id, files: ["new.txt"], notes: [] });
    const badge = page.locator('aside .row[aria-current="true"] .review-badge');
    await badge.waitFor({ timeout: 1800 });
    expect(await find.inputValue()).toBe("pear");
    expect(await find.evaluate((el) => el.matches(":focus"))).toBe(true);
    await page.keyboard.press("Meta+p");
    await page.getByRole("option", { name: /title codex/ }).waitFor();
    await page.keyboard.press("Enter");
    await badge.waitFor({ state: "detached" });
    await page.locator("[data-line]").getByText("untracked content").first().waitFor();
    expect(await page.locator('.review-heading[title="a.txt"]').count()).toBe(0);
  });
}, 15000);

test("opening a newer review clears the older request on that session", async () => {
  await withDesk(async (page, pan) => {
    const { id } = await open(page, pan);
    await button(page, "find in review").click();
    await page.locator(".review-code input:visible").first().fill("pear");
    await pan.showReview({ sessionId: id, files: ["a.txt"], notes: [] });
    const row = page.locator('aside .row[aria-current="true"]');
    const badge = row.locator(".review-badge");
    await badge.waitFor();
    await page.keyboard.press("Escape");
    const note = { path: "new.txt", side: "new" as const, line: 1, startLine: 1, text: "latest" };
    await pan.showReview({ sessionId: id, files: ["new.txt"], notes: [note] });
    const latest = page.locator(".review-note").getByText("latest");
    await latest.waitFor();
    expect(await badge.count()).toBe(0);
    await row.click();
    expect(await latest.isVisible()).toBe(true);
  });
}, 15000);

test("file and comment shortcuts from the gutter leave line navigation alone", async () => {
  await withDesk(async (page, pan) => {
    await page.setViewportSize({ width: 1550, height: 540 });
    const cwd = await repository();
    const id = await session(pan, cwd);
    await page.locator("aside .row").first().click();
    await pan.showReview({
      sessionId: id,
      files: [],
      notes: [{ path: "new.txt", side: "new", startLine: 1, line: 1, text: "last file" }],
    });
    const line = page.locator('[data-path="a.txt"] [data-column-number][tabindex="0"]').first();
    await page.getByText("last file", { exact: true }).first().waitFor();
    for (const [key, file] of [
      ["Alt+ArrowDown", "added.txt"],
      ["Alt+Shift+ArrowDown", "new.txt"],
    ] as const) {
      await line.press(key);
      expect(await line.evaluate((el) => el.matches(":focus"))).toBe(true);
      await page.locator(`.review-tree [title="${file}"][aria-current=true]`).waitFor();
    }
    await line.press("Control+ArrowDown");
    expect(await line.evaluate((el) => el.matches(":focus"))).toBe(true);
    await line.evaluate((el) =>
      el.addEventListener("keydown", (event) => event.preventDefault(), { once: true }),
    );
    await line.press("ArrowDown");
    expect(await line.evaluate((el) => el.matches(":focus"))).toBe(true);
    await line.press("ArrowDown");
    expect(await line.evaluate((el) => el.matches(":focus"))).toBe(false);
  });
}, 15000);
