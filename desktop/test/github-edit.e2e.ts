import { test, expect } from "bun:test";

import { detail, withGitHub } from "./github-fixture.ts";
import { button } from "./review-fixture.ts";

test("stale title and body edits stay available beside the new text", async () => {
  await withGitHub(async (page, github) => {
    await detail(page);
    await button(page, "manage").click();
    const title = page.getByLabel("title", { exact: true });
    await title.fill("my title");
    await page.getByLabel("description", { exact: true }).fill("new description");
    await github.change((state) => {
      state.pulls[0]!.title = "another title";
    });
    await button(page, "save title as ada").click();
    await page.getByText(/changed.*reloaded/).waitFor();
    expect(await title.inputValue()).toBe("my title");
    await page.getByRole("heading", { name: "another title" }).waitFor();
    await button(page, "keep editing over current title").click();
    await button(page, "save title as ada").click();
    await page.getByRole("heading", { name: "my title" }).waitFor();
    await button(page, "conversation").click();
    await button(page, "manage").click();
    await button(page, "save description as ada").click();
    await button(page, "conversation").click();
    await page.getByText("new description", { exact: true }).waitFor();
  });
}, 15000);
test("pick a base, label and team, toggle draft, close, delete, restore and reopen", async () => {
  await withGitHub(async (page, github) => {
    await github.change((s) =>
      Object.assign(s, { branches: ["main", "release"], teams: ["acme/core"], labels: ["bug"] }),
    );
    await detail(page);
    await button(page, "manage").click();
    await page.getByLabel("base branch", { exact: true }).fill("release");
    await button(page, "change base").click();
    expect(await page.getByRole("dialog").innerText()).toContain("may dismiss approvals");
    await button(page, "confirm change base").click();
    await page.locator(".pull-summary").getByText("release", { exact: true }).waitFor();
    await page.getByLabel("label", { exact: true }).fill("bug");
    await button(page, "add label as ada").click();
    await button(page, "remove bug").waitFor();
    await page.getByLabel("reviewer", { exact: true }).fill("acme/core");
    await button(page, "request review as ada").click();
    await button(page, "remove acme/core").waitFor();
    await button(page, "convert to draft as ada").click();
    await button(page, "mark ready as ada").click();
    expect(
      await button(page, "close pull request").evaluate((b) => getComputedStyle(b).backgroundColor),
    ).toBe("rgba(0, 0, 0, 0)");
    await button(page, "close pull request").click();
    await button(page, "confirm close pull request").click();
    expect(
      await button(page, "delete branch").evaluate((b) => getComputedStyle(b).backgroundColor),
    ).toBe("rgba(0, 0, 0, 0)");
    await button(page, "delete branch").click();
    expect(await page.getByRole("dialog").innerText()).toContain(
      "only while its repository exists",
    );
    await button(page, "confirm delete branch").click();
    await button(page, "restore branch as ada").click();
    await button(page, "delete branch").waitFor();
    await button(page, "reopen pull request as ada").click();
    await button(page, "close pull request").waitFor();
    expect((await github.state()).pulls[0]!.state).toBe("OPEN");
  });
}, 25000);
test("update by rebase requires a new confirmation after switching accounts", async () => {
  await withGitHub(async (page, github) => {
    await github.change((s) => {
      s.pulls[0]!.mergeState = "BEHIND";
    });
    await detail(page);
    await button(page, "manage").click();
    await button(page, "update by rebase").click();
    await github.change((s) => {
      s.active = "bob";
    });
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await button(page, "GitHub account · bob").waitFor();
    await button(page, "manage").click();
    expect(await page.getByRole("dialog").count()).toBe(0);
    await button(page, "update by rebase").click();
    expect(await page.getByRole("dialog").innerText()).toContain("as bob");
    expect(await page.getByRole("dialog").innerText()).toContain("rewrites the head branch");
    expect((await github.state()).pulls[0]!.head).toBe("a".repeat(40));
  });
}, 15000);
