import { test, expect, spyOn } from "bun:test";

import { account, pull } from "../../test/fake-github.ts";
import { togglePulls, withGitHub, list } from "./github-fixture.ts";
import { button, gate } from "./review-fixture.ts";

test("the active host account owns the list and changes on focus", async () => {
  await withGitHub(async (page, github) => {
    process.env["GH_TOKEN"] = "test-override";
    await github.change((s) => {
      s.accounts.push(account("dee"));
    });
    await list(page);
    await button(page, "GitHub account · ada").click();
    await page.getByText(/GH_TOKEN/).waitFor();
    await page.locator("#pull-accounts button:focus").waitFor();
    await page.keyboard.press("ArrowDown");
    expect(await button(page, "switch to dee").evaluate((el) => el.matches(":focus"))).toBe(true);
    await page.keyboard.press("ArrowUp");
    expect(await button(page, "switch to bob").evaluate((el) => el.matches(":focus"))).toBe(true);
    expect(await button(page, "cy · signed out").isDisabled()).toBe(true);
    await button(page, "switch to bob").click();
    await page.getByText("Fix scrolling", { exact: true }).waitFor();
    expect((await github.state()).active).toBe("bob");
    expect(await page.getByText("Improve the editor", { exact: true }).count()).toBe(0);
    await github.change((state) => {
      state.active = "ada";
    });
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.getByText("Improve the editor", { exact: true }).waitFor();
  });
}, 15000);

test("filters, search and pagination keep earlier rows", async () => {
  await withGitHub(async (page, github) => {
    await github.change((state) => {
      for (let i = 3; i <= 52; i++) state.pulls.push(pull(i, { requested: ["ada"] }));
    });
    await list(page);
    await button(page, "load more").click();
    await page.getByText("Pull 52", { exact: true }).waitFor();
    expect(await page.getByText("Improve the editor", { exact: true }).count()).toBe(1);
    await button(page, "assigned").click();
    await page.getByText("Fix scrolling", { exact: true }).waitFor();
    await button(page, "created by me").click();
    await page.getByText("Pull 4", { exact: true }).waitFor();
    const search = page.getByLabel("search or open pull request");
    await search.fill("repo:acme/missing");
    await search.press("Enter");
    await page.getByText("no pull requests", { exact: true }).waitFor();
  });
}, 15000);

test("loading, unreachable, rate limited and signed out have distinct states", async () => {
  await withGitHub(async (page, github, pan) => {
    const hold = gate();
    const read = pan.pullRequests.bind(pan);
    spyOn(pan, "pullRequests").mockImplementationOnce(async (input) => {
      await hold.wait;
      return read(input);
    });
    await github.change((state) => {
      state.next = { on: "PullRequests", answer: { status: 503, body: {} } };
    });
    try {
      await togglePulls(page);
      await page.getByText("loading pull requests…").waitFor();
    } finally {
      hold.release();
    }
    await page.getByText(/unreachable/).waitFor();
    await github.change((state) => {
      state.next = {
        on: "PullRequests",
        answer: { status: 403, body: { message: "rate limit exceeded" } },
      };
    });
    await button(page, "try again").click();
    await page.getByText(/rate limited until/).waitFor();
    await github.change((state) => {
      state.accounts = [];
    });
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.getByText(/gh auth login/).waitFor();
    expect(await button(page, "try again").count()).toBe(1);
  });
}, 15000);

test("the sidebar and palette hide pull requests on an older host", async () => {
  await withGitHub(async (page) => {
    await page.goto(page.url() + "&legacy-host");
    await page.getByText("connected", { exact: true }).waitFor();
    expect(await button(page, "opened pull requests").count()).toBe(0);
    await page.keyboard.press("Meta+Shift+p");
    await page.getByRole("combobox", { name: "commands" }).fill(">pull requests");
    expect(await page.getByRole("dialog").getByText("pull requests", { exact: true }).count()).toBe(
      0,
    );
  });
}, 15000);

test("open by URL keeps an inaccessible PR separate from an empty list", async () => {
  await withGitHub(async (page) => {
    await list(page);
    const search = page.getByLabel("search or open pull request");
    await search.fill("https://github.com/acme/demo/pull/999/files");
    await search.press("Enter");
    await page.getByText("not found or unavailable to ada").waitFor();
    await button(page, "back to pull requests").click();
    await button(page, "Improve the editor").waitFor();
  });
}, 15000);

test("keyboard navigation enters PR results from search and opens the focused row", async () => {
  await withGitHub(async (page, github) => {
    await github.change(({ pulls }) => {
      pulls.push(pull(3, { requested: ["ada"] }), pull(4, { requested: ["ada"] }));
    });
    await list(page);
    const search = page.getByLabel("search or open pull request");
    await search.fill("editor");
    await search.press("Home");
    await page.keyboard.type("the ");
    expect(await search.inputValue()).toBe("the editor");
    const focused = page.locator(".pull-row:focus");
    for (const [key, title] of [
      ["ArrowDown", "Improve the editor"],
      ["ArrowDown", "Pull 3"],
      ["End", "Pull 4"],
      ["Alt+k", "Pull 3"],
      ["ArrowUp", "Improve the editor"],
      ["Alt+j", "Pull 3"],
      ["Home", "Improve the editor"],
    ] as const) {
      await page.keyboard.press(key);
      expect(await focused.getAttribute("aria-label"), key).toBe(title);
    }
    await search.press("Alt+k");
    expect(await focused.getAttribute("aria-label")).toBe("Pull 4");
    await search.press("Alt+j");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await page.getByRole("heading", { name: "Pull 3" }).waitFor();
  });
}, 15000);
