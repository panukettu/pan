import { test, expect, spyOn } from "bun:test";

import { files, seed, withGitHub, detail } from "./github-fixture.ts";
import { button, gate } from "./review-fixture.ts";

test("pending line and file comments stay private until an explicit verdict", async () => {
  await withGitHub(async (page, github) => {
    await seed(github);
    await files(page);
    await page.locator('[data-line-type=change-deletion][data-column-number="1"]').first().click();
    await button(page, "GitHub comment").click();
    const editor = page.getByLabel("GitHub draft", { exact: true });
    expect(await button(page, "insert suggestion").count()).toBe(0);
    await editor.fill("keep the old title");
    await button(page, "start pending review as ada").click();
    await page.locator(".pull-post[data-pending=true]").getByText("keep the old title").waitFor();
    await button(page, "comment on file").click();
    expect(await button(page, "post single comment as ada").count()).toBe(0);
    await editor.fill("update the tests");
    await button(page, "add to pending review as ada").click();
    await button(page, "pending review · 2").click();
    const draft = (await github.state()).pulls[0]!;
    expect(draft.threads[0]).toMatchObject({ path: "entry.ts", side: "LEFT", line: 1 });
    expect(draft.reviews[0]!.state).toBe("PENDING");
    await editor.fill("one last thing");
    await page.getByLabel("verdict").selectOption("requestChanges");
    await button(page, "request changes as ada").click();
    await button(page, "submit review").waitFor();
    const posted = (await github.state()).pulls[0]!;
    expect(posted.reviews[0]).toMatchObject({
      state: "CHANGES_REQUESTED",
      author: "ada",
      body: "one last thing",
    });
    expect(await page.locator(".pull-post[data-pending=true]").count()).toBe(0);
  });
}, 25000);

test("a replacement pending review must be seen before submitting or discarding", async () => {
  await withGitHub(async (page, github) => {
    await detail(page);
    await button(page, "submit review").click();
    const editor = page.getByLabel("GitHub draft", { exact: true });
    await editor.fill("my verdict");
    await github.change((state) => {
      state.pulls[0]!.reviews = [
        {
          id: "different",
          state: "PENDING",
          author: "ada",
          commit: "a".repeat(40),
          body: "started elsewhere",
        },
      ];
    });
    await button(page, "submit comment as ada").click();
    await page.getByText("pending review changed").waitFor();
    await page.getByText("started elsewhere", { exact: true }).first().waitFor();
    expect(await editor.inputValue()).toBe("my verdict");
    expect(await button(page, "submit comment as ada").isDisabled()).toBe(true);
    await button(page, "use updated review").click();
    expect(await button(page, "submit comment as ada").isEnabled()).toBe(true);
    expect((await github.state()).pulls[0]!.reviews).toHaveLength(1);
    await button(page, "discard pending review as ada").click();
    await button(page, "confirm discard as ada").click();
    await button(page, "submit review").waitFor();
    expect((await github.state()).pulls[0]!.reviews).toHaveLength(0);
  });
}, 20000);

test("switching accounts changes verdicts and the review author", async () => {
  await withGitHub(async (page, github) => {
    await github.change((state) => {
      state.pulls[0]!.author = "ada";
    });
    await detail(page);
    await button(page, "submit review").click();
    expect(await page.getByLabel("verdict").locator("option").allTextContents()).toEqual([
      "comment",
    ]);
    await button(page, "GitHub account · ada").click();
    await button(page, "switch to bob").click();
    await button(page, "GitHub account · bob").waitFor();
    await button(page, "submit review").click();
    await page.getByLabel("verdict").selectOption("approve");
    await button(page, "approve as bob").click();
    await page.locator(".pull-post").getByText("approved", { exact: false }).first().waitFor();
    expect((await github.state()).pulls[0]!.reviews[0]).toMatchObject({
      author: "bob",
      state: "APPROVED",
    });
  });
}, 20000);

test("a review opened during an account switch closes and keeps its text with the original account", async () => {
  await withGitHub(async (page, github, pan) => {
    await detail(page);
    const hold = gate();
    const change = pan.switchGitHub.bind(pan);
    spyOn(pan, "switchGitHub").mockImplementationOnce(async (login) => {
      await hold.wait;
      return change(login);
    });
    const editor = page.getByLabel("GitHub draft", { exact: true });
    await button(page, "GitHub account · ada").click();
    await button(page, "switch to bob").click();
    try {
      await button(page, "submit review").click();
      await button(page, "submit comment as ada").waitFor();
      await editor.fill("Ada's unfinished review");
    } finally {
      hold.release();
    }
    await button(page, "GitHub account · bob").waitFor();
    expect(await editor.count()).toBe(0);
    await button(page, "submit review").click();
    expect(await editor.inputValue()).toBe("");
    await button(page, "GitHub account · bob").click();
    await button(page, "switch to ada").click();
    await button(page, "GitHub account · ada").waitFor();
    await button(page, "submit review").click();
    expect(await editor.inputValue()).toBe("Ada's unfinished review");
    expect(github.writes()).toEqual([]);
  });
}, 20000);
