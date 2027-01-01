import { test, expect, spyOn } from "bun:test";

import { detail, files, seed, withGitHub } from "./github-fixture.ts";
import { button } from "./review-fixture.ts";

test("one summary survives starting and discarding a pending review", async () => {
  await withGitHub(async (page, github) => {
    await seed(github);
    await files(page);
    const editor = page.getByLabel("GitHub draft", { exact: true });
    await button(page, "submit review").click();
    await editor.fill("one summary");
    await button(page, "comment on file").click();
    await editor.fill("review this");
    await button(page, "start pending review as ada").click();
    await button(page, "pending review · 1").click();
    expect(await editor.inputValue()).toBe("one summary");
    expect(await button(page, "submit comment as ada").isEnabled()).toBe(true);
    await editor.fill("updated summary");
    await button(page, "discard pending review as ada").click();
    await button(page, "confirm discard as ada").click();
    await button(page, "submit review").click();
    expect(await editor.inputValue()).toBe("updated summary");
    await button(page, "submit comment as ada").click();
    await button(page, "conversation").click();
    await page.locator(".pull-post").getByText("updated summary", { exact: true }).waitFor();
    expect((await github.state()).pulls[0]!.reviews).toHaveLength(1);
  });
}, 20000);

test("full storage blocks posting until the draft and comparison lock can be saved", async () => {
  await withGitHub(async (page, github, pan) => {
    await detail(page);
    const write = spyOn(pan, "writePullRequest");
    await button(page, "new conversation comment").click();
    const editor = page.getByLabel("GitHub draft", { exact: true });
    await editor.fill("do not lose");
    await page.evaluate(() => {
      const set = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key.startsWith("github.drafts.")) throw new DOMException("full", "QuotaExceededError");
        set.call(this, key, value);
      };
    });
    await button(page, "post comment as ada").click();
    await page.getByText(/nothing sent/i).waitFor();
    expect(write).not.toHaveBeenCalled();
    expect(await editor.inputValue()).toBe("do not lose");
    expect((await github.state()).pulls[0]!.comments).toHaveLength(0);
  });
}, 15000);

test("visibility change saves the last keystroke before the app is suspended", async () => {
  await withGitHub(async (page) => {
    await detail(page);
    await button(page, "new conversation comment").click();
    await page.clock.install();
    await page.clock.pauseAt(new Date(Date.now() + 2000));
    await page.getByLabel("GitHub draft", { exact: true }).fill("before suspension");
    const saved = await page.evaluate(() => {
      document.dispatchEvent(new Event("visibilitychange"));
      return Object.values(localStorage).some((text) => text.includes("before suspension"));
    });
    expect(saved).toBe(true);
  });
}, 15000);

test("retargeting the same head preserves file and line drafts as read only", async () => {
  await withGitHub(async (page, github) => {
    await seed(github);
    await files(page);
    const editor = page.getByLabel("GitHub draft", { exact: true });
    await page.locator('[data-line-type=change-addition][data-column-number="1"]').first().click();
    await button(page, "GitHub comment").click();
    await editor.fill("line on main");
    await button(page, "comment on file").click();
    await editor.fill("file on main");
    await github.change((state) => {
      state.pulls[0]!.baseRef = "release";
    });
    await button(page, "refresh").click();
    await page
      .locator(".pull-summary")
      .getByText(/release/)
      .waitFor();
    expect(await editor.count()).toBe(0);
    for (const [i, text] of ["line on main", "file on main"].entries()) {
      await button(page, "drafts · 2").click();
      const items = page.locator(".pull-drafts button");
      await page.locator(".pull-drafts button:focus").waitFor();
      if (i) {
        await page.keyboard.press("ArrowDown");
      }
      expect(await items.nth(i).evaluate((item) => item.matches(":focus"))).toBe(true);
      await page.keyboard.press("Enter");
      expect(await editor.inputValue()).toBe(text);
      expect(await editor.isEditable()).toBe(false);
      await button(page, "close draft").click();
    }
    await button(page, "comment on file").click();
    expect(await editor.inputValue()).toBe("");
  });
}, 20000);

test("suggestions surround embedded fences with longer fences", async () => {
  await withGitHub(async (page, github, pan) => {
    await seed(github);
    const read = pan.reviewPatch.bind(pan);
    spyOn(pan, "reviewPatch").mockImplementation(async (input) => {
      const patch = await read(input);
      if (patch.kind === "text")
        patch.patch = patch.patch.replace("export const title = 'Published'", "Published ````");
      return patch;
    });
    await files(page);
    await page.locator('[data-line-type=change-addition][data-column-number="1"]').first().click();
    await button(page, "GitHub comment").click();
    await button(page, "insert suggestion").click();
    expect(await page.getByLabel("GitHub draft", { exact: true }).inputValue()).toBe(
      "`````suggestion\nPublished ````\n`````",
    );
  });
}, 15000);
