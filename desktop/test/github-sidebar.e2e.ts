import { expect, spyOn, test } from "bun:test";

import { detail, seed, withGitHub } from "./github-fixture.ts";
import { button, session } from "./review-fixture.ts";

test("opened PRs ignore the saved session filter and keep their own search", async () => {
  await withGitHub(async (page) => {
    const sessions = page.getByLabel("search sessions");
    await sessions.fill("2d");
    await button(page, "save as default").click();
    await page.reload();
    await page.getByText("connected", { exact: true }).waitFor();
    await detail(page);
    const search = page.getByLabel("search pull requests");
    expect(await search.inputValue()).toBe("");
    await page.locator("aside .row[aria-current=true]").getByText("Improve the editor").waitFor();
    await search.fill("editor");
    await button(page, "sessions").click();
    expect(await sessions.inputValue()).toBe("2d");
    await button(page, "opened pull requests").click();
    expect(await search.inputValue()).toBe("editor");
  });
}, 15000);

test("a PR URL in the sidebar opens and reveals the PR", async () => {
  await withGitHub(async (page) => {
    await button(page, "opened pull requests").click();
    const search = page.getByLabel("search pull requests");
    await search.fill("https://github.com/acme/app/pull/2/files");
    await search.press("Enter");
    await button(page, "conversation").waitFor();
    await page.locator("aside .row[aria-current=true]").getByText("Fix scrolling").waitFor();
    expect(await search.inputValue()).toBe("");
  });
}, 15000);

test("the conversation sidebar opens a distant file and keeps the parent reachable", async () => {
  await withGitHub(async (page, github) => {
    const paths = await seed(github, 120);
    await detail(page);
    const row = page.locator("aside .row[aria-current=true]");
    await page.locator("aside .review-tree").waitFor();
    await row.press("ArrowDown");
    expect(await page.locator("aside .review-tree button:focus").getAttribute("title")).toBe(
      "entry.ts",
    );
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowLeft");
    expect(await page.locator("aside .review-tree").isVisible()).toBe(false);
    expect(await button(page, "show 120 files").innerText()).toBe("120");
    await row.press("ArrowRight");
    const path = paths[105]!;
    const file = page.locator(`aside button[title="${path}"]`);
    await file.scrollIntoViewIfNeeded();
    await file.getByText("+2", { exact: true }).waitFor();
    await file.click();
    const heading = page.locator(`.review-heading[title="${path}"]`);
    await heading.waitFor();
    await page.locator(".review-top").getByText("loading…").waitFor({ state: "detached" });
    const code = await page.locator(".review-code").boundingBox();
    expect((await heading.boundingBox())?.y).toBeCloseTo(code!.y, 0);
    expect(await file.getAttribute("aria-current")).toBe("true");
    expect(await file.evaluate((el) => el.matches(":focus"))).toBe(true);
    expect(await row.evaluate((el) => el.getBoundingClientRect().top)).toBeGreaterThan(0);
    expect(await page.locator("main .review-tree").count()).toBe(0);
    await page.locator(".review-code").evaluate((el) => el.scrollTo(0, 0));
    await page.locator('aside .review-tree [title="entry.ts"][aria-current="true"]').waitFor();
  });
}, 20000);

test("the PR owns the top bar even with a session selected", async () => {
  await withGitHub(async (page, github, pan) => {
    const id = await session(pan, github.root);
    await page.locator("aside .row").first().click();
    await button(page, "copy session ID " + id).waitFor();
    await button(page, "groups").click();
    await detail(page);
    const bar = page.locator("header.bar");
    expect(await bar.innerText()).toContain("Improve the editor");
    expect(await bar.innerText()).not.toContain("acme/app#1");
    expect(await page.locator(".pull-summary").innerText()).toContain("acme/app#1");
    expect(await bar.innerText()).not.toMatch(/connected|session|title codex/);
    expect(await bar.locator(".session-id").count()).toBe(0);
    await page.keyboard.press("Meta+p");
    await page.getByRole("option", { name: /title codex/ }).waitFor();
    await page.keyboard.press("Enter");
    await button(page, "copy session ID " + id).waitFor();
    expect(await button(page, "groups").getAttribute("aria-pressed")).toBe("true");
  });
}, 15000);

test("the sidebar opens the finder on first use and offers it again after opening a PR", async () => {
  await withGitHub(async (page) => {
    expect(await button(page, "pull requests").count()).toBe(0);
    await button(page, "opened pull requests").click();
    await button(page, "Improve the editor").click();
    await button(page, "conversation").waitFor();
    await button(page, "find pull requests").click();
    await page.getByLabel("search or open pull request").waitFor();
    expect(await page.locator("header.bar").innerText()).not.toMatch(/new session|connected/);
  });
}, 15000);

test("a sidebar file on Checks closes the narrow overlay and opens the diff", async () => {
  await withGitHub(async (page, github) => {
    await seed(github, 3);
    await detail(page);
    await button(page, "checks").click();
    await page.setViewportSize({ width: 700, height: 840 });
    await button(page, "toggle sidebar").click();
    await page.locator("aside .row[aria-current=true]").click();
    expect(await page.locator("aside").isVisible()).toBe(false);
    await button(page, "toggle sidebar").click();
    await button(page, "modified src/editor/file002.ts").click();
    await page.locator('.review-heading[title="src/editor/file002.ts"]').waitFor();
    expect(await page.locator("aside").isVisible()).toBe(false);
    expect(await button(page, "files changed").getAttribute("aria-pressed")).toBe("true");
  });
}, 15000);

test("switching PRs with the keyboard enters only the newly opened tree", async () => {
  await withGitHub(async (page, github) => {
    await github.change(({ pulls }) => {
      pulls[0]!.files = ["first.ts"];
      pulls[1]!.files = ["second.ts"];
    });
    await detail(page);
    const filter = page.getByLabel("search pull requests");
    await filter.fill("https://github.com/acme/app/pull/2");
    await filter.press("Enter");
    await button(page, "modified second.ts").waitFor();
    expect(await page.locator("aside .fold").count()).toBe(1);
    expect(await page.locator("aside .review-tree h2").count()).toBe(0);
    await page.locator("aside .row").filter({ hasText: "Improve the editor" }).press("ArrowRight");
    await button(page, "modified first.ts").waitFor();
    expect(await button(page, "modified second.ts").count()).toBe(0);
    await page.keyboard.press("ArrowDown");
    expect(await page.locator(":focus").getAttribute("title")).toBe("first.ts");
  });
}, 15000);

test("a long PR title gets two full lines across window sizes", async () => {
  await withGitHub(async (page, github) => {
    const title =
      "Keep the editor selection and keyboard focus intact when switching between workspace panes";
    await github.change(({ pulls }) => {
      pulls[0]!.title = title;
    });
    await button(page, "opened pull requests").click();
    await button(page, title).click();
    const heading = page.getByRole("heading", { name: title, exact: true });
    await heading.waitFor();
    await page.evaluate(() => document.fonts.ready);
    for (const width of [1440, 1000, 700]) {
      await page.setViewportSize({ width, height: 840 });
      await page.locator("aside").waitFor({ state: width === 700 ? "hidden" : "visible" });
      expect(await heading.evaluate((el) => el.scrollHeight <= el.clientHeight + 1)).toBe(true);
      expect(await page.locator(".pull-branches code").isVisible()).toBe(width === 1440);
    }
  });
}, 15000);

test("the finder and PR keep a hidden wide sidebar hidden", async () => {
  await withGitHub(async (page) => {
    await button(page, "toggle sidebar").click();
    await detail(page);
    const aside = page.locator("aside");
    expect(await aside.isVisible()).toBe(false);
    await button(page, "back to pull requests").click();
    expect(await aside.isVisible()).toBe(false);
    await button(page, "toggle sidebar").click();
    await page.locator("aside .opened-pull").waitFor();
  });
}, 15000);

test("opening a PR reveals the right account despite a filter matching the other", async () => {
  await withGitHub(async (page, github) => {
    await seed(github);
    await detail(page);
    await button(page, "GitHub account · ada").click();
    await button(page, "switch to bob").click();
    const rows = page.locator("aside .opened-pull .row");
    await rows.nth(1).waitFor();
    await button(page, "back to pull requests").click();
    await button(page, "GitHub account · bob").click();
    await button(page, "switch to ada").click();
    const filter = page.getByLabel("search pull requests");
    await filter.fill("bob");
    await button(page, "Improve the editor").click();
    await button(page, "conversation").waitFor();
    expect(await filter.inputValue()).toBe("");
    await button(page, "modified entry.ts").waitFor();
    for (const login of ["ada", "bob"]) {
      const row = page
        .locator("aside")
        .getByRole("button", { name: new RegExp("Improve the editor.*" + login) });
      expect(await row.innerText()).toContain(login);
      expect(await row.getAttribute("aria-current")).toBe(String(login === "ada"));
      expect(await button(page, "remove acme/app#1 · " + login).count()).toBe(1);
    }
  });
}, 20000);

test("the PR tab drops session marks and never archives a hidden session", async () => {
  await withGitHub(async (page, github, pan) => {
    await session(pan, github.root);
    await page.locator("aside .row").click();
    await page.keyboard.press("Alt+Space");
    await page.getByText("1 marked", { exact: true }).waitFor();
    await button(page, "opened pull requests").click();
    await button(page, "sessions").click();
    expect(await page.getByRole("toolbar", { name: "marked sessions" }).count()).toBe(0);
    await button(page, "opened pull requests").click();
    await page.keyboard.press("Alt+d");
    await button(page, "sessions").click();
    expect((await pan.sessions()).some((s) => s.archived)).toBe(false);
  });
}, 15000);

test("closing the PR restores the archived list even with an active session selected", async () => {
  await withGitHub(async (page, github, pan) => {
    await session(pan, github.root);
    await page.locator("aside .row").click();
    await button(page, "archived").click();
    await detail(page);
    await button(page, "close pull requests").click();
    expect(await button(page, "archived").getAttribute("aria-pressed")).toBe("true");
  });
}, 15000);

test("choosing the current session in the palette leaves the PR list", async () => {
  await withGitHub(async (page, github, pan) => {
    const id = await session(pan, github.root);
    await page.locator("aside .row").click();
    await detail(page);
    await button(page, "close pull requests").click();
    await button(page, "opened pull requests").click();
    await page.locator("aside .opened-pull").waitFor();
    await page.keyboard.press("Meta+p");
    await page.getByRole("option", { name: /title codex/ }).click();
    await button(page, "copy session ID " + id).waitFor();
    expect(await button(page, "sessions").getAttribute("aria-pressed")).toBe("true");
  });
}, 15000);

test("removing a PR focuses the next row and then the filter", async () => {
  await withGitHub(async (page) => {
    await detail(page);
    const filter = page.getByLabel("search pull requests");
    await filter.fill("https://github.com/acme/app/pull/2");
    await filter.press("Enter");
    await button(page, "remove acme/app#2").press("Enter");
    expect(await page.locator("aside .row:focus").count()).toBe(1);
    await button(page, "remove acme/app#1").press("Enter");
    expect(await filter.evaluate((el) => el.matches(":focus"))).toBe(true);
  });
}, 15000);

test("option j and k step through PRs in sidebar order", async () => {
  await withGitHub(async (page) => {
    await detail(page);
    const filter = page.getByLabel("search pull requests");
    await filter.fill("https://github.com/acme/app/pull/2");
    await filter.press("Enter");
    await page.getByRole("heading", { name: "Fix scrolling" }).waitFor();
    await page.keyboard.press("Alt+j");
    await page.getByRole("heading", { name: "Improve the editor" }).waitFor();
    await page.keyboard.press("Alt+k");
    await page.getByRole("heading", { name: "Fix scrolling" }).waitFor();
  });
}, 15000);

test("a GitHub account refresh leaves the session search in place", async () => {
  await withGitHub(async (page, github) => {
    await detail(page);
    await button(page, "sessions").click();
    const filter = page.getByLabel("search sessions");
    await filter.fill("cod");
    await github.change((state) => {
      state.active = "bob";
    });
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await button(page, "GitHub account · bob").waitFor();
    expect(await button(page, "sessions").getAttribute("aria-pressed")).toBe("true");
    await page.keyboard.type("ex");
    expect(await filter.inputValue()).toBe("codex");
  });
}, 15000);

test("option minus and the review tree command share the PR fold across sidebar tabs", async () => {
  await withGitHub(async (page, github) => {
    await seed(github, 2);
    await detail(page);
    const tree = page.locator("aside .review-tree");
    await tree.waitFor();
    await page.keyboard.press("Alt+Minus");
    await button(page, "show 2 files").waitFor();
    await button(page, "sessions").click();
    await button(page, "opened pull requests").click();
    expect(await tree.isVisible()).toBe(false);
    await page.evaluate(() =>
      window.dispatchEvent(new CustomEvent("pan-command", { detail: "review.tree" })),
    );
    await tree.waitFor();
    const folder = tree.locator("summary");
    await folder.press("Alt+Minus");
    expect(await tree.locator("button:visible").count()).toBe(1);
    await page.keyboard.press("ArrowRight");
    expect(await tree.locator("button:visible").count()).toBe(2);
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("ArrowLeft");
    expect(await page.locator("aside .opened-pull .row:focus").count()).toBe(1);
  });
}, 15000);

test("option j and k traverse PR files and folders before moving to the next PR", async () => {
  await withGitHub(async (page, github) => {
    await seed(github, 2);
    await button(page, "opened pull requests").click();
    await button(page, "assigned").click();
    await button(page, "Fix scrolling").click();
    await button(page, "conversation").waitFor();
    await button(page, "back to pull requests").click();
    await button(page, "review requested").click();
    await button(page, "Improve the editor").click();
    await button(page, "modified entry.ts").waitFor();
    await page.keyboard.press("Alt+j");
    await page.locator('aside .review-tree button[title="entry.ts"]:focus').waitFor();
    await page.locator('.review-heading[title="entry.ts"]').waitFor();
    await page.keyboard.press("Alt+j");
    await page.locator("aside summary:focus").waitFor();
    await page.keyboard.press("Alt+j");
    await page.locator('aside .review-tree button[title="src/editor/file001.ts"]:focus').waitFor();
    await page.keyboard.press("Alt+k");
    await page.locator("aside summary:focus").waitFor();
    await page.keyboard.press("Alt+Minus");
    expect(await page.locator("aside summary:focus").count()).toBe(1);
    expect(await page.locator("aside details[open]").count()).toBe(0);
    await page.keyboard.press("Alt+j");
    await page.getByRole("heading", { name: "Fix scrolling" }).waitFor();
    await page.keyboard.press("Alt+k");
    await button(page, "hide 2 files").waitFor();
    await page.keyboard.press("Alt+Minus");
    await page.keyboard.press("Alt+j");
    await page.getByRole("heading", { name: "Fix scrolling" }).waitFor();
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowRight");
    await button(page, "hide 2 files").waitFor();
  });
}, 20000);

test("PR views protect the background session from session commands", async () => {
  await withGitHub(async (page, github, pan) => {
    await session(pan, github.root);
    await page.locator("aside .row").click();
    const input = page.getByRole("textbox", { name: "message", exact: true });
    await input.fill("/category studio");
    await input.press("Enter");
    const folder = page.locator('aside [data-category="studio"]');
    const color = await folder.getAttribute("data-tint");
    const curate = spyOn(pan, "curate");
    await detail(page);
    await button(page, "sessions").click();
    for (const command of [
      "session.color",
      "session.category",
      "session.curate",
      "session.rename",
    ]) {
      await page.evaluate(
        (detail) => window.dispatchEvent(new CustomEvent("pan-command", { detail })),
        command,
      );
      expect(await page.locator("dialog[open], aside .rename").count(), command).toBe(0);
    }
    expect(await folder.getAttribute("data-tint")).toBe(color);
    await button(page, "close pull requests").click();
    await button(page, "opened pull requests").click();
    await page.keyboard.press("Alt+0");
    await page.keyboard.press("F2");
    expect(await page.locator("aside .rename").count()).toBe(0);
    expect(await button(page, "opened pull requests").getAttribute("aria-pressed")).toBe("true");
    expect(curate).not.toHaveBeenCalled();
  });
}, 15000);

test("option minus reveals the open PR tree from a hidden sidebar or the sessions tab", async () => {
  await withGitHub(async (page, github) => {
    await seed(github);
    await detail(page);
    const file = button(page, "modified entry.ts");
    await file.waitFor();
    await page.keyboard.press("Meta+b");
    await file.waitFor({ state: "hidden" });
    await page.keyboard.press("Alt+Minus");
    await file.waitFor();
    await button(page, "sessions").click();
    await file.waitFor({ state: "hidden" });
    await page.keyboard.press("Alt+Minus");
    await file.waitFor();
  });
}, 15000);
