import { test, expect, spyOn } from "bun:test";

import type { Page } from "playwright-core";

import type { Pan } from "../../src/core/pan.ts";
import { git, type FakeGitHub } from "../../test/fake-github.ts";
import { seed, togglePulls, withGitHub } from "./github-fixture.ts";
import { button, session } from "./review-fixture.ts";

async function branch(page: Page, github: FakeGitHub, pan: Pan) {
  await seed(github);
  const cwd = github.root + "/source";
  git(github.root + "/acme/app.git", "config", "http.receivepack", "true");
  git(cwd, "remote", "add", "origin", "https://github.com/acme/app");
  git(cwd, "update-ref", "refs/remotes/origin/main", "HEAD~1");
  git(cwd, "switch", "-qc", "editor");
  await Bun.write(cwd + "/local", "not committed");
  await github.change((s) => {
    s.repos = [
      {
        name: "acme/app",
        permissions: { ada: "WRITE", bob: "READ" },
        templates: [
          { filename: "Brief.md", body: "Brief" },
          { filename: "Long.md", body: "Long" },
        ],
      },
    ];
  });
  await session(pan, cwd);
  await page.locator("aside .row").first().click();
  await togglePulls(page);
  await button(page, "push session branch").click();
  await page.getByText("Publish the title", { exact: true }).waitFor();
  return cwd;
}
test("a push plan precedes the push and a separate draft PR confirmation", async () => {
  await withGitHub(async (page, github, pan) => {
    await branch(page, github, pan);
    const plan = page.locator(".pull-plan");
    for (const s of ["acme/app", "editor", "ada", "t <t@t>", "1 uncommitted"])
      expect(await plan.innerText()).toContain(s);
    await button(page, "push branch").click();
    expect(await page.getByRole("dialog").innerText()).toContain("t <t@t>");
    expect(github.pushes()).toEqual([]);
    await button(page, "confirm push branch").click();
    await page.getByText(/pushing branch/).waitFor({ timeout: 1500 });
    const title = page.getByLabel("title", { exact: true });
    await title.fill("Review the editor");
    await page.getByLabel("template").selectOption({ label: "Brief.md" });
    await page.getByLabel("draft", { exact: true }).check();
    await button(page, "create pull request").click();
    expect((await github.state()).pulls.length).toBe(2);
    await button(page, "confirm create pull request").click();
    await page.getByRole("heading", { name: "Review the editor" }).waitFor();
    expect(
      await page.evaluate(() =>
        Object.keys(localStorage).filter((k) => k.startsWith("github.input.")),
      ),
    ).toEqual([]);
    expect(github.pushes()).toEqual(["ada"]);
    expect((await github.state()).pulls[2]).toMatchObject({
      title: "Review the editor",
      draft: true,
      body: "Brief",
      baseRef: "main",
    });
    await button(page, "back to pull requests").click();
    await button(page, "push session branch").click();
    await page.getByRole("heading", { name: "Review the editor" }).waitFor();
    expect((await github.state()).pulls.length).toBe(3);
  });
}, 25000);
test("a changed branch gets a new plan and an unknown push stays locked across reopening", async () => {
  await withGitHub(async (page, github, pan) => {
    const cwd = await branch(page, github, pan);
    const back = await button(page, "back to list").boundingBox();
    const refresh = await button(page, "refresh plan").boundingBox();
    expect(back!.x).toBeGreaterThan((await page.locator(".pull-view").boundingBox())!.x + 5);
    expect(refresh!.y).toBe(back!.y);
    await button(page, "push branch").click();
    git(cwd, "commit", "-qm", "late", "--allow-empty");
    await button(page, "confirm push branch").click();
    await page.getByText("late", { exact: true }).waitFor();
    expect(github.pushes()).toHaveLength(0);
    const write = spyOn(pan, "pushBranch").mockRejectedValueOnce(new Error("lost"));
    await button(page, "push branch").click();
    await button(page, "confirm push branch").click();
    await button(page, "compared").waitFor();
    await button(page, "close pull requests").click();
    await togglePulls(page);
    await button(page, "push session branch").click();
    await button(page, "compared").waitFor();
    expect(await button(page, "push branch").isDisabled()).toBe(true);
    expect(write).toHaveBeenCalledTimes(1);
  });
}, 20000);
test("refused plans explain why and never send", async () => {
  await withGitHub(async (page, github, pan) => {
    await branch(page, github, pan);
    await button(page, "GitHub account · ada").click();
    await button(page, "switch to bob").click();
    await button(page, "push session branch").click();
    await page.getByText(/may not push/).waitFor();
    expect(await button(page, "push branch").count()).toBe(0);
    expect(github.pushes()).toHaveLength(0);
  });
}, 15000);
test("an uncertain creation keeps the submitted text visible for comparison with the existing PR", async () => {
  await withGitHub(async (page, github, pan) => {
    await branch(page, github, pan);
    await button(page, "push branch").click();
    await button(page, "confirm push branch").click();
    await page.getByLabel("title", { exact: true }).fill("exact submitted title");
    await page.getByLabel("description", { exact: true }).fill("compare this");
    const create = pan.createPullRequest.bind(pan);
    const write = spyOn(pan, "createPullRequest").mockImplementationOnce(async (input) => {
      await create(input);
      throw new Error("lost");
    });
    await button(page, "create pull request").click();
    await button(page, "confirm create pull request").click();
    await button(page, "compared").waitFor();
    expect(await page.locator(".pull-plan").innerText()).toContain("compare this");
    expect(await page.evaluate(() => Object.values(localStorage).includes("compare this"))).toBe(
      true,
    );
    await button(page, "open acme/app#3").click();
    await page.getByRole("heading", { name: "exact submitted title" }).waitFor();
    expect(write).toHaveBeenCalledTimes(1);
  });
}, 20000);

test("opening a PR from the sidebar leaves the push plan, so the list is reachable again", async () => {
  await withGitHub(async (page, github, pan) => {
    await branch(page, github, pan);
    for (const leave of ["find pull requests", "back to pull requests"]) {
      await button(page, "opened pull requests").click();
      const search = page.getByLabel("search pull requests");
      await search.fill("https://github.com/acme/app/pull/1");
      await search.press("Enter");
      await button(page, "conversation").waitFor();
      await button(page, leave).click();
      await button(page, "Improve the editor").waitFor();
      expect(await page.locator(".pull-plan").count()).toBe(0);
      await button(page, "push session branch").click();
      await page.getByText("Publish the title", { exact: true }).waitFor();
    }
  });
}, 20000);
