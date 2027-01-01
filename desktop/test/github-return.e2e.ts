import { test, expect, spyOn } from "bun:test";

import type { Page } from "playwright-core";

import type { Pan } from "../../src/core/pan.ts";
import { git, type FakeGitHub } from "../../test/fake-github.ts";
import { detail, files, seed, withGitHub } from "./github-fixture.ts";
import { button, gate, session } from "./review-fixture.ts";

const editor = (page: Page) => page.getByLabel("GitHub draft", { exact: true });
const tree = (page: Page) => page.locator("aside .review-tree button");

async function openUrl(page: Page, path: string) {
  await button(page, "opened pull requests").click();
  const search = page.getByLabel("search pull requests");
  await search.fill("https://github.com/" + path);
  await search.press("Enter");
}
async function visitOther(page: Page) {
  await openUrl(page, "acme/app/pull/2");
  await page.getByRole("heading", { name: "Fix scrolling" }).waitFor();
}
async function comeBack(page: Page) {
  await page.locator("aside .row").filter({ hasText: "Improve the editor" }).click();
  await page.getByRole("heading", { name: "Improve the editor" }).waitFor();
}
async function push(github: FakeGitHub, text: string) {
  const cwd = github.root + "/source";
  const parent = git(cwd, "rev-parse", "HEAD");
  await Bun.write(cwd + "/entry.ts", text + "\n");
  git(cwd, "commit", "-qam", text);
  const head = git(cwd, "rev-parse", "HEAD");
  git(cwd, "push", "-q", github.root + "/acme/app.git", "HEAD:refs/pull/1/head");
  await github.change((s) => {
    const pr = s.pulls[0]!;
    pr.head = head;
    pr.commits.push({ oid: head, subject: text, parent });
  });
  return { head, parent };
}
async function showsOnlyEntry(page: Page) {
  await button(page, "hide 1 file").waitFor();
  expect(await tree(page).count()).toBe(1);
  expect(await tree(page).getAttribute("title")).toBe("entry.ts");
}

async function updateBehind(page: Page, github: FakeGitHub, pan: Pan) {
  await github.change((s) => {
    s.pulls[0]!.mergeState = "BEHIND";
  });
  await detail(page);
  await button(page, "manage").click();
  const hold = gate();
  const write = pan.writePullRequest.bind(pan);
  spyOn(pan, "writePullRequest").mockImplementationOnce(async (input) => {
    await hold.wait;
    return write(input);
  });
  const talk = spyOn(pan, "pullRequestDiscussion");
  try {
    await button(page, "update by merge as ada").click();
    await page.getByText("posting as ada…").waitFor();
    await visitOther(page);
  } finally {
    talk.mockClear();
    hold.release();
  }
  while (!talk.mock.calls.some(([pr]) => pr.number === 1)) await Bun.sleep(20);
  await Bun.sleep(300);
}
test("an update that finished behind another PR leaves no reload notice on return", async () => {
  await withGitHub(async (page, github, pan) => {
    await updateBehind(page, github, pan);
    await comeBack(page);
    await page.locator(".pull-branches code").getByText("ffffffff").waitFor();
    expect(await button(page, "head changed · reload").count()).toBe(0);
    await button(page, "conversation").click();
    await button(page, "new conversation comment").click();
    await editor(page).fill("unlocked");
    await page.waitForSelector(".pull-editor .pull-primary:enabled");
  });
}, 20000);

test("returning to files after a push shows the new diff and marks the old draft outdated", async () => {
  await withGitHub(async (page, github) => {
    await seed(github);
    await files(page);
    await page.locator('[data-line-type=change-addition][data-column-number="1"]').first().click();
    await button(page, "GitHub comment").click();
    await editor(page).fill("about the old line");
    await visitOther(page);
    await push(github, "pushed meanwhile");
    await comeBack(page);
    await page.locator("[data-line]").getByText("pushed meanwhile").first().waitFor();
    await showsOnlyEntry(page);
    expect(await button(page, "head changed · reload").count()).toBe(0);
    await button(page, "drafts · 1").click();
    await page.locator("#pull-drafts button").click();
    expect(await editor(page).inputValue()).toBe("about the old line");
    expect(await editor(page).isEditable()).toBe(false);
  });
}, 20000);

test("a push found after writing has begun on a reopened PR waits for a reload", async () => {
  await withGitHub(async (page, github, pan) => {
    await detail(page);
    await button(page, "submit review").waitFor();
    await visitOther(page);
    await github.change((s) => {
      s.pulls[0]!.head = "c".repeat(40);
    });
    const hold = gate();
    const read = pan.pullRequest.bind(pan);
    spyOn(pan, "pullRequest").mockImplementationOnce(async (pr) => {
      await hold.wait;
      return read(pr);
    });
    try {
      await comeBack(page);
      await button(page, "new conversation comment").click();
      await editor(page).fill("half a sentence");
    } finally {
      hold.release();
    }
    await button(page, "head changed · reload").waitFor();
    expect(await editor(page).inputValue()).toBe("half a sentence");
    expect(await editor(page).isEditable()).toBe(true);
  });
}, 15000);

async function whileRefreshing(page: Page, pan: Pan, work: () => Promise<void>) {
  const hold = gate();
  const read = pan.pullRequest.bind(pan);
  const held = spyOn(pan, "pullRequest").mockImplementation(async (pr) => {
    await hold.wait;
    return read(pr);
  });
  try {
    await comeBack(page);
    await work();
  } finally {
    hold.release();
    held.mockRestore();
  }
}

test("merge choices made while a reopened PR refreshes stay until a reload", async () => {
  await withGitHub(async (page, github, pan) => {
    await detail(page);
    await button(page, "merge").click();
    const method = page.getByLabel("merge method");
    const other = await method.locator("option:not(:checked)").first().innerText();
    await visitOther(page);
    await github.change((s) => {
      s.pulls[0]!.head = "c".repeat(40);
    });
    const remove = page.getByLabel("delete branch after merge");
    await whileRefreshing(page, pan, async () => {
      await method.selectOption(other);
      await remove.check();
    });
    await button(page, "head changed · reload").waitFor();
    expect(await method.inputValue()).toBe(other);
    expect(await remove.isChecked()).toBe(true);
  });
}, 15000);

test("reading a reopened PR while it refreshes still takes the new head at once", async () => {
  await withGitHub(async (page, github, pan) => {
    const { head } = await seededPush(page, github);
    await whileRefreshing(page, pan, async () => {
      await page.getByLabel("start from review").selectOption("latest");
      await button(page, "conversation").click();
      await page.locator(".pull-view > .pull-scroll").evaluate((el) => (el.scrollTop = 40));
      await button(page, "new conversation comment").click();
      await button(page, "close draft").click();
    });
    await page.locator(".pull-branches code").getByText(head.slice(0, 8)).waitFor();
    expect(await button(page, "head changed · reload").count()).toBe(0);
  });
}, 20000);
async function seededPush(page: Page, github: FakeGitHub) {
  await seed(github);
  await github.change((s) => {
    const pr = s.pulls[0]!;
    pr.reviews = [{ id: "mine", author: "ada", state: "APPROVED", commit: pr.head, body: "" }];
  });
  await files(page);
  await visitOther(page);
  return push(github, "pushed meanwhile");
}

test("a line selection or an opened note on a single commit survives the first refresh", async () => {
  await withGitHub(async (page, github, pan) => {
    await seed(github);
    await detail(page);
    await button(page, "commits").click();
    await page.locator(".pull-commit").first().click();
    const line = page.locator('[data-line-type=change-addition][data-column-number="1"]').first();
    const note = page.getByLabel("review comment", { exact: true });
    await line.click();
    await visitOther(page);
    await push(github, "pushed once");
    await whileRefreshing(page, pan, async () => line.click());
    await button(page, "head changed · reload").waitFor();
    await button(page, "add local note").click();
    await note.fill("saved");
    await button(page, "save comment").click();
    await visitOther(page);
    await push(github, "pushed twice");
    await whileRefreshing(page, pan, async () => {
      await button(page, "edit comment").click();
      await note.and(page.locator(":focus")).waitFor();
    });
    await button(page, "head changed · reload").waitFor();
    await page.keyboard.type(" and typed on");
    expect(await note.inputValue()).toContain("typed on");
  });
}, 25000);

test("a GitHub draft closed before the first refresh ends is not outdated without notice", async () => {
  await withGitHub(async (page, github, pan) => {
    await detail(page);
    await button(page, "submit review").waitFor();
    await visitOther(page);
    await github.change((s) => {
      s.pulls[0]!.head = "c".repeat(40);
    });
    await whileRefreshing(page, pan, async () => {
      await button(page, "new conversation comment").click();
      await editor(page).fill("written early");
      await button(page, "close draft").click();
    });
    await button(page, "head changed · reload").waitFor();
    await button(page, "drafts · 1").click();
    await page.locator("#pull-drafts button").click();
    expect(await editor(page).isEditable()).toBe(true);
  });
}, 15000);

test("a draft started at once after an own update is current", async () => {
  await withGitHub(async (page, github, pan) => {
    await updateBehind(page, github, pan);
    await whileRefreshing(page, pan, async () => {
      await page.locator(".pull-branches code").getByText("ffffffff").waitFor();
      await button(page, "conversation").click();
      await button(page, "new conversation comment").click();
      await editor(page).fill("right away");
    });
    await page.waitForSelector(".pull-editor .pull-primary:enabled");
    expect(await button(page, "head changed · reload").count()).toBe(0);
  });
}, 20000);

test("a waiting review opened under another account survives switching to its own", async () => {
  await withGitHub(async (page, github, pan) => {
    await seed(github, 3);
    const cwd = github.root + "/source";
    const first = await session(pan, cwd);
    const second = await session(pan, cwd);
    const row = (id: string) => page.locator(`aside [data-id="${id}"]`).first();
    await row(first).click();
    const pr = { login: "ada", owner: "acme", repo: "app", number: 1 };
    await pan.showReview({
      sessionId: second,
      source: { kind: "pr", pr },
      files: ["entry.ts"],
      notes: [{ path: "entry.ts", line: 1, startLine: 1, side: "new", text: "for ada" }],
    });
    await github.change((s) => {
      s.active = "bob";
    });
    await row(second).click();
    await page.getByRole("alert").filter({ hasText: "belongs to ada" }).waitFor();
    await button(page, "GitHub account · bob").click();
    await button(page, "switch to ada").click();
    await page.locator(".review-note").getByText("for ada").waitFor();
    await showsOnlyEntry(page);
  });
}, 20000);

test("a single commit keeps its files and range on every tab", async () => {
  await withGitHub(async (page, github) => {
    await seed(github, 3);
    await push(github, "second commit");
    await detail(page);
    await button(page, "hide 3 files").waitFor();
    await button(page, "commits").click();
    await page.locator(".pull-commit").filter({ hasText: "second commit" }).click();
    await showsOnlyEntry(page);
    for (const tab of ["conversation", "checks"]) {
      await button(page, tab).click();
      await page.locator(".pull-scroll").nth(1).waitFor();
      await showsOnlyEntry(page);
    }
    await visitOther(page);
    await comeBack(page);
    await showsOnlyEntry(page);
    await tree(page).click();
    await page.locator('.review-heading[title="entry.ts"]').waitFor();
    await showsOnlyEntry(page);
    await button(page, "all changes").click();
    await button(page, "hide 3 files").waitFor();
    await button(page, "conversation").click();
    await button(page, "hide 3 files").waitFor();
  });
}, 25000);

test("changes since a review keep their files and range on other tabs, also after a push", async () => {
  await withGitHub(async (page, github) => {
    await seed(github, 3);
    const { parent } = await push(github, "after my review");
    await github.change((s) => {
      const pr = s.pulls[0]!;
      pr.otherCommits = { [parent]: pr.base };
      pr.reviews = [{ id: "mine", author: "ada", state: "APPROVED", commit: parent, body: "" }];
    });
    await detail(page);
    await button(page, "files changed").click();
    await page.getByLabel("start from review").selectOption("latest");
    await showsOnlyEntry(page);
    await button(page, "conversation").click();
    await showsOnlyEntry(page);
    await tree(page).click();
    const picker = page.getByLabel("start from review");
    expect(await picker.inputValue()).toBe("mine");
    await button(page, "conversation").click();
    await Bun.write(github.root + "/source/another.ts", "export {}\n");
    git(github.root + "/source", "add", ".");
    await push(github, "and one more");
    await button(page, "refresh").click();
    await button(page, "added another.ts").waitFor();
    expect(await tree(page).count()).toBe(2);
  });
}, 25000);

async function requestFiles(page: Page, github: FakeGitHub, pan: Pan) {
  const sessionId = await session(pan, github.root + "/source");
  await page.locator("aside .row").first().click();
  const pr = { login: "ada", owner: "acme", repo: "app", number: 1 };
  await pan.showReview({
    sessionId,
    source: { kind: "pr", pr },
    files: ["entry.ts"],
    notes: [{ path: "entry.ts", line: 1, startLine: 1, side: "new", text: "agent remark" }],
  });
}
test("an agent's choice of files stays on other tabs until all changes are asked for", async () => {
  await withGitHub(async (page, github, pan) => {
    await seed(github, 3);
    await requestFiles(page, github, pan);
    await showsOnlyEntry(page);
    await button(page, "conversation").click();
    await showsOnlyEntry(page);
    await tree(page).click();
    await page.locator(".review-note").getByText("agent remark").waitFor();
    await showsOnlyEntry(page);
    await button(page, "all changes").click();
    await button(page, "hide 3 files").waitFor();
  });
}, 20000);

test("the review verdict stays with its text", async () => {
  await withGitHub(async (page, github) => {
    await seed(github);
    await detail(page);
    const verdict = page.getByLabel("verdict");
    await button(page, "submit review").click();
    await verdict.selectOption("requestChanges");
    await editor(page).fill("please rename this");
    await button(page, "commits").click();
    await page.locator(".pull-commit").first().click();
    await editor(page).waitFor({ state: "detached" });
    await button(page, "conversation").click();
    expect(await editor(page).inputValue()).toBe("please rename this");
    expect(await verdict.inputValue()).toBe("requestChanges");
    await verdict.selectOption("approve");
    await page.reload();
    await page.getByText("connected", { exact: true }).waitFor();
    await openUrl(page, "acme/app/pull/1");
    await button(page, "submit review").click();
    expect(await editor(page).inputValue()).toBe("please rename this");
    await button(page, "approve as ada").click();
    await editor(page).waitFor({ state: "detached" });
    expect((await github.state()).pulls[0]!.reviews[0]).toMatchObject({
      state: "APPROVED",
      body: "please rename this",
    });
  });
}, 20000);

test("a verdict without text survives a look at a commit, an untouched review is no draft", async () => {
  await withGitHub(async (page, github) => {
    await seed(github);
    await detail(page);
    const verdict = page.getByLabel("verdict");
    const lookAtCommit = async () => {
      await button(page, "commits").click();
      await page.locator(".pull-commit").first().click();
      await editor(page).waitFor({ state: "detached" });
      await button(page, "conversation").click();
      await editor(page).waitFor();
    };
    await button(page, "submit review").click();
    await lookAtCommit();
    expect(await button(page, "drafts · 1").count()).toBe(0);
    await verdict.selectOption("approve");
    await lookAtCommit();
    expect(await verdict.inputValue()).toBe("approve");
    await button(page, "clear draft").click();
    await button(page, "submit review").click();
    expect(await verdict.inputValue()).toBe("comment");
    expect(await button(page, "drafts · 1").count()).toBe(0);
    await verdict.selectOption("approve");
    await lookAtCommit();
    await button(page, "approve as ada").click();
    await editor(page).waitFor({ state: "detached" });
    expect(await button(page, "drafts · 1").count()).toBe(0);
    expect((await github.state()).pulls[0]!.reviews[0]).toMatchObject({ state: "APPROVED" });
  });
}, 20000);

test("letter case in a PR address leads to the same tab, drafts, edits and notes", async () => {
  await withGitHub(async (page, github) => {
    await seed(github);
    await files(page);
    await page.locator('[data-line-type=change-addition][data-column-number="1"]').first().click();
    await button(page, "add local note").click();
    await page.getByLabel("review comment", { exact: true }).fill("note to self");
    await button(page, "save comment").click();
    await button(page, "manage").click();
    await page.getByLabel("title", { exact: true }).fill("A better title");
    await button(page, "submit review").click();
    await editor(page).fill("unfinished");
    await visitOther(page);
    await openUrl(page, "ACME/APP/pull/1");
    await button(page, "drafts · 1").waitFor();
    expect(await button(page, "manage").getAttribute("aria-pressed")).toBe("true");
    expect(await page.getByLabel("title", { exact: true }).inputValue()).toBe("A better title");
    await button(page, "files changed").click();
    await page.locator(".review-note").getByText("note to self").waitFor();
    expect(await page.locator("aside .opened-pull").count()).toBe(2);
    await button(page, "back to pull requests").click();
    expect(
      await button(page, "Improve the editor").evaluate((el) => el === document.activeElement),
    ).toBe(true);
  });
}, 20000);
