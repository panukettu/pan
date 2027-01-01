import { test, expect, spyOn } from "bun:test";

import { detail, seed, togglePulls, withGitHub } from "./github-fixture.ts";
import { button, session } from "./review-fixture.ts";

test("refreshed title and empty description require a choice even after reopening the app", async () => {
  await withGitHub(async (page, github, pan) => {
    await github.change((s) => {
      s.pulls[0]!.body = "original";
    });
    await detail(page);
    await button(page, "manage").click();
    const title = page.getByLabel("title", { exact: true }),
      body = page.getByRole("textbox", { name: "description", exact: true });
    await title.fill("my title");
    await body.fill("my description");
    await github.change((s) => Object.assign(s.pulls[0]!, { title: "teammate", body: "" }));
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.getByRole("heading", { name: "teammate" }).waitFor();
    expect(await button(page, "save title as ada").isDisabled()).toBe(true);
    await page.reload();
    await page.getByText("connected", { exact: true }).waitFor();
    await togglePulls(page);
    await button(page, "teammate").click();
    await button(page, "manage").click();
    expect(await title.inputValue()).toBe("my title");
    expect(await body.inputValue()).toBe("my description");
    expect(await button(page, "save title as ada").isDisabled()).toBe(true);
    expect(await button(page, "save description as ada").isDisabled()).toBe(true);
    await page.getByText("empty description", { exact: true }).waitFor();
    await button(page, "reset description").click();
    expect(await body.inputValue()).toBe("");
    const write = spyOn(pan, "writePullRequest");
    await button(page, "keep editing over current title").click();
    expect(write).not.toHaveBeenCalled();
    await button(page, "save title as ada").click();
    await page.getByRole("heading", { name: "my title" }).waitFor();
    expect(write.mock.calls[0]![0].action).toMatchObject({ from: "teammate", to: "my title" });
  });
}, 20000);
test("retargeting a PR leaves the edited base blocked until reset or accepted", async () => {
  await withGitHub(async (page, github) => {
    await detail(page);
    await button(page, "manage").click();
    const base = page.getByLabel("base branch", { exact: true });
    await base.fill("feature");
    await github.change((s) => {
      s.pulls[0]!.baseRef = "release";
    });
    await button(page, "refresh").click();
    await page.locator(".pull-summary").getByText("release", { exact: true }).waitFor();
    expect(await base.inputValue()).toBe("feature");
    expect(await button(page, "change base").isDisabled()).toBe(true);
    await button(page, "reset base").click();
    expect(await base.inputValue()).toBe("release");
  });
}, 15000);
test("a full store keeps keystrokes in the field and reports the problem once", async () => {
  await withGitHub(async (page) => {
    await detail(page);
    await button(page, "manage").click();
    await page.evaluate(() => {
      const set = Storage.prototype.setItem;
      let calls = 0;
      Storage.prototype.setItem = function (k, v) {
        if (k.startsWith("github.input.")) throw Error("full store " + ++calls);
        set.call(this, k, v);
      };
    });
    const title = page.getByLabel("title", { exact: true });
    await title.fill("first");
    await title.press("End");
    await title.pressSequentially(" second");
    expect(await title.inputValue()).toBe("first second");
    await page.getByText("full store 1", { exact: true }).waitFor();
  });
}, 15000);
test("a PR requested by an agent waits behind a confirmation or a draft until the session is selected", async () => {
  await withGitHub(async (page, github, pan) => {
    await seed(github);
    const sessionId = await session(pan, github.root + "/source");
    const row = page.locator("aside .row").first();
    await row.click();
    const pr = { login: "ada", owner: "acme", repo: "app", number: 1 };
    const request = () =>
      pan.showReview({ sessionId, source: { kind: "pr", pr }, files: [], notes: [] });
    await detail(page);
    await button(page, "merge").click();
    await button(page, "merge now").click();
    await request();
    const badge = button(page, "sessions").getByTitle("review waiting");
    await badge.waitFor({ timeout: 1800 });
    await button(page, "cancel").click();
    await button(page, "sessions").click();
    await page.locator("aside .review-badge").waitFor();
    await row.click();
    await page.locator(".review-code").waitFor();
    await badge.waitFor({ state: "detached" });
    await button(page, "conversation").click();
    await button(page, "new conversation comment").click();
    const box = page.getByLabel("GitHub draft", { exact: true });
    await box.fill("don't close");
    await request();
    await badge.waitFor();
    expect(await box.inputValue()).toBe("don't close");
    await button(page, "close draft").click();
    await button(page, "sessions").click();
    await page.locator("aside .review-badge").waitFor();
    await row.click();
    await page.locator(".review-code").waitFor();
    await badge.waitFor({ state: "detached" });
  });
}, 20000);

for (const [tab, field] of [
  ["work", "clone folder"],
  ["manage", "title"],
  ["files changed", "review comment"],
] as const) {
  test(
    "an agent review waits while typing in " + field,
    async () => {
      await withGitHub(async (page, github, pan) => {
        await seed(github);
        const sessionId = await session(pan, github.root + "/source");
        await page.locator("aside .row").first().click();
        await detail(page);
        await button(page, tab).click();
        if (tab === "files changed") {
          await page
            .locator('[data-line-type=change-addition][data-column-number="1"]')
            .first()
            .click();
          await button(page, "add local note").click();
        }
        const input = page.getByLabel(field, { exact: true });
        await input.fill("unfinished");
        const pr = { login: "ada", owner: "acme", repo: "app", number: 1 };
        await pan.showReview({ sessionId, source: { kind: "pr", pr }, files: [], notes: [] });
        await button(page, "sessions").getByTitle("review waiting").waitFor({ timeout: 1800 });
        expect(await input.evaluate((el) => el.matches(":focus"))).toBe(true);
        expect(await input.inputValue()).toBe("unfinished");
      });
    },
    15000,
  );
}
test("a clone folder stays with its task when returning to work", async () => {
  await withGitHub(async (page) => {
    await detail(page);
    await button(page, "work").click();
    const folder = page.getByLabel("clone folder");
    await folder.fill("/custom/repo");
    await button(page, "conversation").click();
    await button(page, "work").click();
    expect(await folder.inputValue()).toBe("/custom/repo");
  });
}, 15000);

test("an agent PR waits without replacing a focused sidebar search", async () => {
  await withGitHub(async (page, github, pan) => {
    await seed(github);
    const sessionId = await session(pan, github.root + "/source");
    await page.locator("aside .row").click();
    const filter = page.getByLabel("search sessions");
    await filter.fill("cod");
    const pr = { login: "ada", owner: "acme", repo: "app", number: 1 };
    await pan.showReview({ sessionId, source: { kind: "pr", pr }, files: [], notes: [] });
    await page.locator("aside .review-badge").waitFor({ timeout: 1800 });
    await page.keyboard.type("ex");
    expect(await filter.inputValue()).toBe("codex");
    await page.locator("aside .row").click();
    await page.locator(".review-code").waitFor();
    const search = page.getByLabel("search pull requests");
    await search.fill("editor");
    await pan.showReview({ sessionId, source: { kind: "pr", pr }, files: [], notes: [] });
    await button(page, "sessions").getByTitle("review waiting").waitFor();
    expect(await search.evaluate((el) => el.matches(":focus"))).toBe(true);
    expect(await search.inputValue()).toBe("editor");
  });
}, 20000);
