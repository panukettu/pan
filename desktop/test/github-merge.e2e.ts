import { test, expect, spyOn } from "bun:test";

import { detail, withGitHub } from "./github-fixture.ts";
import { button } from "./review-fixture.ts";

test("merge confirmation names the exact method, text, branch and account and reports deletion separately", async () => {
  await withGitHub(async (page, github, pan) => {
    await github.change((state) =>
      Object.assign(state.pulls[0]!, { methods: ["SQUASH", "REBASE"], headNeeded: true }),
    );
    const write = spyOn(pan, "writePullRequest");
    await detail(page);
    await button(page, "merge").click();
    const method = page.getByLabel("merge method");
    expect(await method.locator("option").count()).toBe(2);
    await method.selectOption("squash");
    await page.getByLabel("commit title").fill("Ship editor");
    await page.getByLabel("commit body").fill("body");
    await page.getByLabel("delete branch after merge").check();
    await button(page, "merge now").click();
    const dialog = page.getByRole("dialog");
    for (const s of [
      "ada",
      "acme/app#1",
      "squash",
      "commit title",
      "commit body",
      "Ship editor",
      "body",
      "feat/one",
      "main",
      "delete branch",
      "only while its repository exists",
    ])
      expect(await dialog.innerText()).toContain(s);
    expect(write).not.toHaveBeenCalled();
    await button(page, "confirm merge now").click();
    await page.getByText(/merged · delete branch.*can't be deleted/).waitFor();
    expect(write.mock.calls.map(([r]) => r.action.kind)).toEqual(["merge", "headBranch"]);
    expect((await github.state()).pulls[0]!.state).toBe("MERGED");
  });
}, 15000);
test("moving the head dismisses a merge and an unknown merge never deletes", async () => {
  await withGitHub(async (page, github, pan) => {
    await detail(page);
    await button(page, "merge").click();
    await page.getByLabel("delete branch after merge").check();
    await button(page, "merge now").click();
    await github.change((state) => {
      state.pulls[0]!.head = "c".repeat(40);
    });
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await button(page, "head changed · reload").waitFor();
    expect(await page.getByRole("dialog").count()).toBe(0);
    await button(page, "head changed · reload").click();
    await page.getByText(/cccccccc/).waitFor();
    const write = spyOn(pan, "writePullRequest").mockRejectedValueOnce(new Error("lost"));
    await page.getByLabel("delete branch after merge").check();
    await button(page, "merge now").click();
    await button(page, "confirm merge now").click();
    await button(page, "compared").waitFor();
    expect(write).toHaveBeenCalledTimes(1);
  });
}, 15000);
test("blockers explain checks and reviews, auto-merge is reversible and stacks stay on GitHub", async () => {
  await withGitHub(async (page, github) => {
    await github.change((state) =>
      Object.assign(state.pulls[0]!, {
        mergeState: "BLOCKED",
        decision: "REVIEW_REQUIRED",
        rule: { requiredApprovingReviewCount: 2, requiredStatusCheckContexts: ["test"] },
      }),
    );
    await detail(page);
    await button(page, "merge").click();
    await page.getByText(/2 approvals/).waitFor();
    await page.getByText("test", { exact: true }).waitFor();
    expect(await button(page, "merge now").isEnabled()).toBe(false);
    await button(page, "enable auto-merge").click();
    expect(await page.getByRole("dialog").innerText()).toContain("without asking again");
    await button(page, "confirm enable auto-merge").click();
    await button(page, "disable auto-merge as ada").click();
    await button(page, "enable auto-merge").waitFor();
    await github.change((state) => {
      state.pulls[0]!.stacked = true;
    });
    await button(page, "refresh").click();
    await button(page, "view stack on GitHub").waitFor();
    expect(await button(page, "merge now").count()).toBe(0);
  });
}, 15000);
test("queue membership replaces methods", async () => {
  await withGitHub(async (page, github) => {
    await github.change((state) => {
      state.pulls[0]!.queue = { entry: null };
    });
    await detail(page);
    await button(page, "merge").click();
    expect(await page.getByLabel("merge method").count()).toBe(0);
    await button(page, "join merge queue").click();
    await button(page, "confirm join merge queue").click();
    await page.getByText(/position 1/).waitFor();
    await button(page, "leave merge queue as ada").click();
    await button(page, "join merge queue").waitFor();
  });
}, 15000);
test("a base changed during confirmation stops the merge and preserves the message", async () => {
  await withGitHub(async (page, github) => {
    await detail(page);
    await button(page, "merge").click();
    const title = page.getByLabel("commit title");
    await title.fill("Editor fixes");
    await button(page, "merge now").click();
    await github.change((s) => {
      s.pulls[0]!.baseRef = "release";
    });
    await button(page, "confirm merge now").click();
    await button(page, "base changed · reload").click({ timeout: 3000 });
    await page.getByText("Merge into release").waitFor();
    expect(await title.inputValue()).toBe("Editor fixes");
    expect((await github.state()).pulls[0]!.state).toBe("OPEN");
  });
}, 15000);
