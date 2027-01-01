import { test, expect, spyOn } from "bun:test";

import type { Page } from "playwright-core";

import { files, seed, togglePulls, withGitHub, detail } from "./github-fixture.ts";
import { button, gate, session } from "./review-fixture.ts";

async function restored(page: Page) {
  await page.waitForFunction(
    () => Math.abs((document.querySelector(".review-code")?.scrollTop ?? 0) - 850) < 10,
  );
}
test("the palette and opened pull requests restore the diff after selecting a session", async () => {
  await withGitHub(async (page, github, pan) => {
    await seed(github, 30);
    await session(pan, github.root);
    await files(page);
    const code = page.locator(".review-code");
    await page.waitForFunction(() => document.querySelector(".review-code")!.scrollHeight > 2000);
    await code.evaluate((el) => (el.scrollTop = 850));
    await restored(page);
    await button(page, "sessions").click();
    await page.locator("aside .row[data-id]").first().click();
    await togglePulls(page);
    await restored(page);
    await button(page, "sessions").click();
    await page.locator("aside .row[data-id]").first().click();
    await button(page, "opened pull requests").click();
    const row = page.locator("aside .row").filter({ hasText: "Improve the editor" });
    await row.click();
    await restored(page);
    expect(await row.getAttribute("aria-current")).toBe("true");
    await page.reload();
    await button(page, "opened pull requests").click();
    await row.waitFor();
    await page.getByLabel("search pull requests").fill("elsewhere");
    expect(await row.count()).toBe(0);
    await page.getByLabel("search pull requests").fill("app#1");
    await row.waitFor();
    await row.click();
    await button(page, "submit review").click();
    const draft = page.getByLabel("GitHub draft", { exact: true });
    await draft.fill("unfinished");
    await row.hover();
    await button(page, "remove acme/app#1").click();
    expect(await page.getByRole("heading", { name: "Improve the editor" }).count()).toBe(1);
    expect(await draft.inputValue()).toBe("unfinished");
    expect(await row.count()).toBe(0);
  });
}, 25000);

test("returning shows the saved conversation immediately and locks writes until refreshed", async () => {
  await withGitHub(async (page, github, pan) => {
    await github.change((s) => {
      s.pulls[0]!.body = "example\n\n".repeat(150);
    });
    await detail(page);
    await button(page, "submit review").waitFor();
    const scroll = page.locator(".pull-view > .pull-scroll");
    await scroll.evaluate((el) => (el.scrollTop = 500));
    await button(page, "close pull requests").click();
    const hold = gate();
    const read = pan.pullRequest.bind(pan);
    spyOn(pan, "pullRequest").mockImplementationOnce(async (pr) => {
      await hold.wait;
      return read(pr);
    });
    try {
      await togglePulls(page);
      expect(await scroll.evaluate((el) => el.scrollTop)).toBe(500);
      await button(page, "submit review").click();
      await page.getByLabel("GitHub draft", { exact: true }).fill("not yet");
      expect(await button(page, "submit comment as ada").isDisabled()).toBe(true);
    } finally {
      hold.release();
    }
    await button(page, "back to pull requests").click();
    await button(page, "close pull requests").click();
    await togglePulls(page);
    await button(page, "Improve the editor").waitFor();
    await button(page, "GitHub account · ada").click();
    await button(page, "switch to bob").click();
    await button(page, "GitHub account · bob").waitFor();
    await button(page, "opened pull requests").click();
    await page.locator("aside .row").first().click();
    await page.getByRole("alert").filter({ hasText: "belongs to ada" }).waitFor();
    expect((await github.state()).active).toBe("bob");
  });
}, 20000);
