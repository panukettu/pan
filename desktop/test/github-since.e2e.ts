import { test, expect, spyOn } from "bun:test";

import type { Page } from "playwright-core";

import type { Pan } from "../../src/core/pan.ts";
import { git, type FakeGitHub } from "../../test/fake-github.ts";
import { files, seed, togglePulls, withGitHub } from "./github-fixture.ts";
import { button, session } from "./review-fixture.ts";

async function revision(github: FakeGitHub, first: string, last: string) {
  const cwd = github.root + "/source";
  const lines = [first, ...Array.from({ length: 18 }, (_, i) => "context " + i), last];
  await Bun.write(cwd + "/entry.ts", lines.join("\n") + "\n");
  git(cwd, "commit", "-qam", first);
  const id = git(cwd, "rev-parse", "HEAD");
  git(cwd, "push", "-q", github.root + "/acme/app.git", id + ":refs/kept/" + id);
  return id;
}
async function history(github: FakeGitHub) {
  await seed(github);
  const root = await revision(github, "original", "return to original");
  const reviewed = await revision(github, "first attempt", "undone");
  git(github.root + "/source", "checkout", "-q", "--detach", root);
  const base = await revision(github, "from base", "return to original");
  const head = await revision(github, "Published again", "return to original");
  await github.change((s) => {
    const pr = s.pulls[0]!;
    Object.assign(pr, { head, base, mergeBase: base, otherCommits: { [reviewed]: root } });
    pr.commits = [{ oid: head, parent: base, subject: "Published again" }];
    pr.reviews = [
      { id: "r1", author: "ada", state: "APPROVED", commit: null, body: "" },
      { id: "r2", author: "ada", state: "COMMENTED", commit: reviewed, body: "needs work" },
      { id: "r3", author: "ada", state: "COMMENTED", commit: head, body: "" },
      { id: "r4", author: "bob", state: "CHANGES_REQUESTED", commit: head, body: "bob" },
    ];
  });
  return { head, reviewed };
}
async function since(page: Page) {
  await files(page);
  await page.getByLabel("start from review").selectOption("latest");
  await page.locator("[data-line]").getByText("first attempt", { exact: true }).first().waitFor();
}
test("since defaults to my latest substantive review, lists mixed files and handles a missing commit", async () => {
  await withGitHub(async (page, github) => {
    const { reviewed, head } = await history(github);
    await since(page);
    await button(page, "close pull requests").click();
    await togglePulls(page);
    const picker = page.getByLabel("start from review");
    expect(await picker.locator("optgroup option").count()).toBe(3);
    expect(await picker.locator("option:checked").innerText()).toContain(reviewed.slice(0, 10));
    await page
      .getByText(/may include changes from the base branch/)
      .filter({ hasText: "entry.ts" })
      .waitFor();
    await picker.selectOption({ index: 2 });
    expect(await picker.locator("option:checked").innerText()).toContain(head.slice(0, 10));
    await page.getByText("no changes", { exact: true }).waitFor();
    await picker.selectOption({ index: 4 });
    await page.getByText(/commit is no longer available/).waitFor();
    await page.getByLabel("start from review").selectOption("");
    await page.locator("[data-line]").getByText("from base", { exact: true }).first().waitFor();
  });
}, 20000);
test("since only offers GitHub comments on new ranges present in the full PR", async () => {
  await withGitHub(async (page, github, pan) => {
    await history(github);
    const write = spyOn(pan, "writePullRequest");
    await since(page);
    const action = button(page, "GitHub comment");
    expect(await button(page, "comment on file").count()).toBe(0);
    await page.locator('[data-line-type=change-deletion][data-column-number="1"]').first().click();
    expect(await action.isDisabled()).toBe(true);
    expect(await button(page, "add local note").isEnabled()).toBe(true);
    await page.locator('[data-line-type=change-addition][data-column-number="20"]').first().click();
    expect(await action.isDisabled()).toBe(true);
    await page.locator('[data-line-type=change-addition][data-column-number="1"]').first().click();
    await action.click();
    await page.getByLabel("GitHub draft", { exact: true }).fill("publish this");
    await button(page, "post single comment as ada").click();
    await page.locator(".pull-post").getByText("publish this").waitFor();
    expect(write.mock.calls[0]![0].action).toMatchObject({
      kind: "comment",
      on: { path: "entry.ts", side: "new", line: 1 },
    });
  });
}, 20000);
test("an agent review since a commit keeps its own old side and only offers drafts on valid new lines", async () => {
  await withGitHub(async (page, github, pan) => {
    const { reviewed } = await history(github);
    await github.change((s) => {
      s.pulls[0]!.threads = [
        {
          id: "other",
          path: "other.ts",
          line: 1,
          side: "RIGHT",
          comments: [{ author: "bob", id: "elsewhere", body: "another file" }],
        },
      ];
    });
    const sessionId = await session(pan, github.root + "/source");
    await page.locator("aside .row").first().click();
    const pr = { login: "ada", owner: "acme", repo: "app", number: 1 };
    const line = { path: "entry.ts", line: 1, startLine: 1 };
    await pan.showReview({
      sessionId,
      source: { kind: "pr", pr, since: reviewed },
      files: ["entry.ts"],
      notes: [
        { ...line, side: "old", text: "earlier code" },
        { ...line, side: "new", text: "current code" },
      ],
    });
    await page
      .locator("[data-line]")
      .getByText("first attempt", { exact: true })
      .first()
      .waitFor({ timeout: 2000 });
    await button(page, "draft GitHub comment").click();
    expect(await page.getByText("another file").count()).toBe(0);
    expect(await page.getByLabel("GitHub draft", { exact: true }).inputValue()).toBe(
      "current code",
    );
    await button(page, "all changes").click();
    await page.locator("[data-line]").getByText("from base", { exact: true }).first().waitFor();
    expect(await page.locator(".review-note").count()).toBe(0);
  });
}, 20000);

async function comparison(github: FakeGitHub, pan: Pan, count: number) {
  const paths = await seed(github, 32);
  await github.change((s) => {
    const pr = s.pulls[0]!;
    pr.reviews = [{ id: "mine", author: "ada", state: "APPROVED", commit: pr.base, body: "" }];
  });
  const path = paths[23]!;
  const missing = "src/" + "long-".repeat(19) + "removed.ts";
  const review = pan.review.bind(pan);
  spyOn(pan, "review").mockImplementation(async (source) => {
    if (!("since" in source)) return review(source);
    const full = await review({ kind: "pr", pr: source.pr });
    const files = full.files.slice(0, count);
    const mixed = [...files.slice(0, 1).map((f) => f.path), path, missing];
    return { ...full, source, files, mixed };
  });
  return { path, missing };
}
test("a conflict with no comparison lines links to its file in all changes, even in a narrow window", async () => {
  await withGitHub(async (page, github, pan) => {
    const { path, missing } = await comparison(github, pan, 0);
    await page.setViewportSize({ width: 580, height: 820 });
    await button(page, "close sidebar").click();
    await files(page);
    await page.getByLabel("start from review").selectOption("latest");
    const warnings = page.locator(".review-mixed");
    await warnings.getByText(path, { exact: true }).waitFor();
    expect(await page.getByText("no changes", { exact: true }).count()).toBe(0);
    expect(await button(page, "file tree").count()).toBe(0);
    for (const name of ["previous file", "next file"])
      expect(await button(page, name).isDisabled()).toBe(true);
    const link = button(page, "open " + path + " in all changes");
    await link.waitFor();
    expect(await warnings.innerText()).toContain("both sides changed");
    expect(await warnings.innerText()).toContain("can’t show the resolution");
    expect(await warnings.innerText()).toContain(missing);
    expect(await warnings.getByRole("button").count()).toBe(1);
    expect(await warnings.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.setViewportSize({ width: 1550, height: 840 });
    expect(await page.locator(".review-tree").count()).toBe(0);
    await page.setViewportSize({ width: 580, height: 820 });
    await link.click();
    await page.getByLabel("start from review").waitFor();
    const heading = page.locator(".review-heading").and(page.getByTitle(path)).first();
    await heading.waitFor();
    await page.waitForFunction(() => document.querySelector(".review-code")!.scrollTop > 0);
    const box = await heading.boundingBox(),
      view = await page.locator(".review-code").boundingBox();
    expect(box!.y).toBeGreaterThanOrEqual(view!.y - 2);
    expect(box!.y).toBeLessThan(view!.y + view!.height);
  });
}, 20000);
test("only patches count for file navigation when other conflicts have no lines", async () => {
  await withGitHub(async (page, github, pan) => {
    await page.setViewportSize({ width: 1600, height: 840 });
    const { path } = await comparison(github, pan, 2);
    await files(page);
    await page.locator(".review-top").getByText("loading…").waitFor({ state: "detached" });
    const patches = spyOn(pan, "reviewPatch");
    await page.getByLabel("start from review").selectOption("latest");
    await button(page, "hide 2 files").waitFor();
    const tree = page.locator(".review-tree button");
    await page.locator(".review-heading").nth(1).waitFor();
    expect(await tree.count()).toBe(2);
    const warnings = page.locator(".review-mixed p");
    expect(
      await warnings.filter({ hasText: "may include changes from the base branch" }).count(),
    ).toBe(1);
    await warnings.filter({ hasText: path }).getByRole("button").waitFor();
    const current = page.locator(".review-tree [aria-current=true]");
    for (const [name, index] of [
      ["next file", 1],
      ["next file", 0],
      ["previous file", 1],
    ] as const) {
      await button(page, name).click();
      expect(await current.getAttribute("title")).toBe(await tree.nth(index).getAttribute("title"));
    }
    expect(patches.mock.calls.some(([request]) => request.path === path)).toBe(false);
  });
}, 20000);

test("my reviews include GitHub login capitalization changes", async () => {
  await withGitHub(async (page, github) => {
    await history(github);
    await github.change((s) => {
      for (const review of s.pulls[0]!.reviews) {
        if (review.author === "ada") review.author = "Ada";
      }
    });
    await files(page);
    expect(await page.getByLabel("start from review").count()).toBe(1);
  });
}, 15000);

test("a comparison lists threads on its patches and other conflicts only", async () => {
  await withGitHub(async (page, github, pan) => {
    const { path } = await comparison(github, pan, 1);
    await github.change((s) => {
      s.pulls[0]!.threads = ["entry.ts", path, "src/editor/file002.ts"].map((file, i) => ({
        id: "thread" + i,
        path: file,
        side: "RIGHT",
        line: 1,
        comments: [{ id: "comment" + i, author: "bob", body: "question " + i }],
      }));
    });
    await files(page);
    await page.getByLabel("start from review").selectOption("latest");
    await page.locator(".review-code").getByText("question 0").waitFor();
    await page.locator(".review-listed").getByText("question 1").waitFor();
    expect(await page.getByText("question 2").count()).toBe(0);
  });
}, 18000);

test("file, old-side and reply drafts keep their targets and can be posted from a comparison", async () => {
  await withGitHub(async (page, github, pan) => {
    await history(github);
    await github.change((s) => {
      s.pulls[0]!.threads = ["file", "old", "outdated"].map((body, i) => ({
        id: "t" + i,
        path: "entry.ts",
        side: "LEFT",
        line: i ? 1 : null,
        file: !i,
        outdated: i === 2,
        comments: [{ id: "c" + i, author: "bob", body: body + " remark" }],
      }));
    });
    const write = spyOn(pan, "writePullRequest");
    await files(page);
    for (const name of ["file", "old", "outdated"]) {
      await page
        .locator(".pull-thread")
        .filter({ hasText: name + " remark" })
        .getByRole("button", { name: "reply" })
        .click();
      await compareDraft(page, "reply to " + name);
    }
    await button(page, "comment on file").click();
    await compareDraft(page, "file draft");
    await page.locator('[data-line-type=change-deletion][data-column-number="1"]').first().click();
    await button(page, "GitHub comment").click();
    await compareDraft(page, "old draft");
    await page.getByLabel("start from review").selectOption("latest");
    await button(page, "post single comment as ada").click();
    await button(page, "drafts · 4").waitFor();
    expect(write.mock.calls[0]![0].action).toMatchObject({
      kind: "comment",
      body: "old draft",
      on: { path: "entry.ts", side: "old", line: 1 },
    });
  });
}, 25000);
async function compareDraft(page: Page, text: string) {
  await page.getByLabel("GitHub draft", { exact: true }).fill(text);
  await page.getByLabel("start from review").selectOption("latest");
  await page.locator("[data-line]").getByText("first attempt", { exact: true }).first().waitFor();
  expect(await button(page, "post single comment as ada").isEnabled()).toBe(true);
  expect(await button(page, "start pending review as ada").isEnabled()).toBe(true);
  await page.getByLabel("start from review").selectOption("");
  await page.locator("[data-line]").getByText("from base", { exact: true }).first().waitFor();
}

test("opening a conflict in all changes jumps only once across tab switches and refreshes", async () => {
  await withGitHub(async (page, github, pan) => {
    const { path } = await comparison(github, pan, 0);
    await page.setViewportSize({ width: 1500, height: 840 });
    await files(page);
    await page.getByLabel("start from review").selectOption("latest");
    await button(page, "open " + path + " in all changes").click();
    await page.waitForFunction(() => (document.querySelector(".review-code")?.scrollTop ?? 0) > 0);
    await button(page, "modified entry.ts").click();
    await page.waitForFunction(
      () => (document.querySelector(".review-code")?.scrollTop ?? Infinity) < 100,
    );
    const active = page.locator(".review-tree [aria-current=true]");
    await button(page, "conversation").click();
    await button(page, "files changed").click();
    await page.locator(".review-code").waitFor();
    expect(await active.getAttribute("title")).toBe("entry.ts");
    const code = await page.locator(".review-code").elementHandle();
    await button(page, "refresh").click();
    await page.waitForFunction((previous) => !previous.isConnected, code);
    await page.locator(".review-code").waitFor();
    expect(await active.getAttribute("title")).toBe("entry.ts");
  });
}, 20000);
