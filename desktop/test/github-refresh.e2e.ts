import { test, expect, spyOn } from "bun:test";

import { git, pull } from "../../test/fake-github.ts";
import { detail, files, seed, togglePulls, withGitHub } from "./github-fixture.ts";
import { button } from "./review-fixture.ts";

test("a failed cleanup never restores the already posted draft after comparison", async () => {
  await withGitHub(async (page, github) => {
    await seed(github);
    await files(page);
    const editor = page.getByLabel("GitHub draft", { exact: true });
    await button(page, "comment on file").click();
    await editor.fill("keep me");
    await button(page, "conversation").click();
    await button(page, "new conversation comment").click();
    await editor.fill("posted");
    await page.evaluate(() => {
      const set = Storage.prototype.setItem;
      let locked = false;
      Storage.prototype.setItem = function (k, v) {
        if (k.startsWith("github.drafts.")) {
          if (locked) {
            Storage.prototype.setItem = set;
            throw new Error("storage full");
          }
          locked = JSON.parse(v).compare === true;
        }
        set.call(this, k, v);
      };
    });
    await button(page, "post comment as ada").click();
    await button(page, "compared").click();
    expect(await button(page, "drafts · 1").count()).toBe(1);
    await button(page, "new conversation comment").click();
    expect(await editor.inputValue()).toBe("");
    expect((await github.state()).pulls[0]!.comments).toHaveLength(1);
  });
}, 15000);
test("rereading two pages preserves the bottom row and scroll even on a failed refresh", async () => {
  await withGitHub(async (page, github, pan) => {
    await github.change((s) => {
      for (let i = 3; i <= 65; i++) s.pulls.push(pull(i, { requested: ["ada"] }));
    });
    await togglePulls(page);
    await button(page, "load more").click();
    await button(page, "Pull 65").waitFor();
    const list = page.locator(".pull-list .pull-scroll");
    const pos = await list.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
      return el.scrollTop;
    });
    await github.change((s) => {
      s.pulls.at(-1)!.title = "last updated";
    });
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await button(page, "last updated").waitFor();
    expect(await list.evaluate((el) => el.scrollTop)).toBe(pos);
    spyOn(pan, "pullRequests").mockResolvedValueOnce({ kind: "failed", text: "lost page" });
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.getByText(/lost page/).waitFor();
    expect(await button(page, "last updated").count()).toBe(1);
    expect(await list.evaluate((el) => el.scrollTop)).toBe(pos);
  });
}, 15000);
test("a revoked token has one retry that unlocks the open editor and restores focus", async () => {
  await withGitHub(async (page, github) => {
    await detail(page);
    await button(page, "new conversation comment").click();
    await page.getByLabel("GitHub draft", { exact: true }).fill("preserve");
    await github.change((s) => {
      s.accounts[0]!.state = "refresh_expired";
    });
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.locator(".pull-view > p").getByText("gh auth login").waitFor();
    await page.getByRole("alert").first().waitFor();
    expect(await button(page, "try again").count()).toBe(1);
    await github.change((s) => {
      delete s.accounts[0]!.state;
    });
    await button(page, "try again").click();
    await page.waitForSelector(".pull-editor .pull-primary:enabled");
    expect(await page.evaluate(() => document.activeElement?.tagName)).toBe("TEXTAREA");
  });
}, 15000);
test("back on a blocked account focuses retry and recovery focuses the list", async () => {
  await withGitHub(async (page, github) => {
    await detail(page);
    await github.change((s) => {
      s.accounts[0]!.state = "refresh_expired";
    });
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.locator(".pull-view > p").first().waitFor();
    await button(page, "back to pull requests").click();
    expect(await button(page, "try again").evaluate((el) => el === document.activeElement)).toBe(
      true,
    );
    await github.change((s) => {
      delete s.accounts[0]!.state;
    });
    await button(page, "try again").click();
    await button(page, "Improve the editor").waitFor();
    expect(await page.evaluate(() => document.activeElement?.tagName)).toBe("INPUT");
  });
}, 15000);
test("a commit removed by a force push falls back to all files", async () => {
  await withGitHub(async (page, github) => {
    await seed(github);
    await detail(page);
    await button(page, "commits").click();
    await page.locator(".pull-commit").first().click();
    await page.locator("[data-line]").first().waitFor();
    const cwd = github.root + "/source";
    await Bun.write(cwd + "/entry.ts", "new content\n");
    git(cwd, "add", ".");
    git(cwd, "commit", "--amend", "-qm", "replace");
    const head = git(cwd, "rev-parse", "HEAD");
    git(cwd, "push", "-q", "-f", github.root + "/acme/app.git", "HEAD:refs/pull/1/head");
    await github.change((s) => {
      const p = s.pulls[0]!;
      p.head = head;
      p.commits = [{ oid: head, subject: "replace", parent: p.base }];
    });
    await button(page, "refresh").click();
    await page
      .locator("[data-line]")
      .getByText(/new content/)
      .first()
      .waitFor();
    expect(await button(page, "all changes").count()).toBe(0);
  });
}, 18000);
test("one page and discussion read per diff refresh and a distinct base notice", async () => {
  await withGitHub(async (page, github, pan) => {
    await seed(github);
    await files(page);
    const read = spyOn(pan, "pullRequest"),
      talk = spyOn(pan, "pullRequestDiscussion");
    const previous = await page.locator(".review-heading").first().elementHandle();
    await button(page, "refresh").click();
    await page.waitForFunction((el) => !el.isConnected, previous);
    await page.locator(".review-heading").first().waitFor();
    expect([read.mock.calls.length, talk.mock.calls.length]).toEqual([1, 1]);
    await github.change((s) => {
      s.pulls[0]!.baseRef = "release";
    });
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await button(page, "base changed · reload").waitFor();
  });
}, 15000);
