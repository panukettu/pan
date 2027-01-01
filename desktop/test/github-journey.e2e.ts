import { expect, test } from "bun:test";

import type { Page } from "playwright-core";

import { list, withGitHub } from "./github-fixture.ts";

function button(page: Page, name: string) {
  return page.getByRole("button", { name, exact: true });
}

async function checkSections(page: Page) {
  const view = page.getByRole("region", { name: "pull requests" });
  const width = await view.evaluate((el) => el.clientWidth);
  for (const name of ["conversation", "commits", "checks", "files changed"]) {
    const box = await button(page, name).boundingBox();
    expect(box?.width).toBeCloseTo(width / 4, 0);
  }
}

test("PR sections span the view and Review sits beside the account except on single commits", async () => {
  await withGitHub(async (page, github) => {
    await list(page);
    await button(page, "Improve the editor").click();
    await page.getByText("marked this ready for review").waitFor();
    await checkSections(page);
    const account = button(page, "GitHub account · ada");
    const comment = await button(page, "new conversation comment").boundingBox();
    const initial = await account.boundingBox();
    expect(initial!.y).toBeGreaterThan(comment!.y);
    const review = button(page, "submit review");
    const action = await review.boundingBox();
    expect(action!.y).toBe(initial!.y);
    expect(action!.x).toBeGreaterThan(initial!.x);
    await button(page, "commits").click();
    await page.getByRole("button", { name: /Publish the editor/ }).click();
    await button(page, "all changes").waitFor();
    expect(await review.isVisible()).toBe(false);
    await page.setViewportSize({ width: 510, height: 768 });
    await checkSections(page);
    const branch = page.getByTitle(`fix → main · ${github.head}`);
    expect(await branch.innerText()).toContain(github.head.slice(0, 8));
    expect((await branch.boundingBox())!.y).toBeGreaterThan(comment!.y);
    expect((await account.boundingBox())!.y).toBe(initial!.y);
    await account.click();
    await button(page, "switch to bob").waitFor();
  });
}, 20000);

async function comment(page: Page) {
  await button(page, "files changed").click();
  await page
    .locator("[data-line]")
    .getByText(/Published/)
    .first()
    .waitFor();
  await page.locator('[data-line-type=change-deletion][data-column-number="1"]').first().click();
  await button(page, "GitHub comment").click();
  const draft = page.getByLabel("GitHub draft", { exact: true });
  await draft.fill("keep the title");
  const post = button(page, "post single comment as ada");
  await post.click();
  await page.getByText(/outcome unknown/).waitFor();
  expect(await post.isDisabled()).toBe(true);
  await button(page, "compared").click();
  await button(page, "close draft").click();
  await button(page, "drafts · 1").click();
  await page.getByRole("button", { name: / · entry.ts/ }).click();
  expect(await draft.inputValue()).toBe("keep the title");
  await button(page, "close draft").click();
}

test("a lost comment reply keeps the draft, then Ada approves and merges the reviewed PR", async () => {
  await withGitHub(async (page, github) => {
    await list(page);
    await button(page, "Improve the editor").click();
    await comment(page);
    await button(page, "submit review").click();
    await page.getByLabel("GitHub draft", { exact: true }).fill("ship it");
    await page.getByLabel("verdict").selectOption("approve");
    await button(page, "approve as ada").click();
    await button(page, "merge").click();
    await button(page, "merge now").click();
    const { head } = github;
    const line = {
      body: "keep the title",
      path: "entry.ts",
      commit_id: head,
      side: "LEFT",
      line: 1,
    };
    const approval = {
      pullRequestId: "PR7",
      commitOID: head,
      event: "APPROVE",
      body: "ship it",
    };
    expect(await github.writes()).toEqual([
      ["ada", "POST", "repos/acme/app/pulls/7/comments", line],
      ["ada", "addPullRequestReview", approval],
    ]);
    await button(page, "confirm merge now").click();
    await page.getByText("pull request merged", { exact: true }).waitFor();
    const writes = await github.writes();
    expect(writes).toHaveLength(3);
    const merge = {
      sha: head,
      merge_method: "squash",
      commit_title: "Ship",
      commit_message: "",
    };
    expect(writes[2]).toEqual(["ada", "PUT", "repos/acme/app/pulls/7/merge", merge]);
  });
}, 20000);
