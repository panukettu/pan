import { test, expect, spyOn } from "bun:test";

import { files, seed, togglePulls, withGitHub } from "./github-fixture.ts";
import { withDesk } from "./harness.ts";
import { button, open } from "./review-fixture.ts";

test("warnings cover RLM and ALM, removed code and names, excluding LRM", async () => {
  await withDesk(async (page, pan) => {
    await page.setViewportSize({ width: 1550, height: 950 });
    const { cwd } = await open(page, pan);
    for (const [name, content] of [
      ["rlm", "\u200f"],
      ["alm", "\u061c"],
      ["lrm", "\u200e"],
      ["bad\u200f", "plain"],
    ] as const)
      await Bun.write(cwd + "/" + name, content);
    await button(page, "reload review").click();
    await page.locator(".review-tree button[title=rlm]").waitFor();
    for (const name of ["rlm", "alm", "lrm", "bad\u200f"]) {
      await page.locator('.review-tree button[title="' + name + '"]').click();
      const item = page.locator('.review-heading[title="' + name + '"]');
      expect((await item.innerText()).includes("bidirectional")).toBe(name !== "lrm");
    }
  });
}, 15000);
test("visible paths and timeline branches stay separate from ranges and other names", async () => {
  await withGitHub(async (page, github) => {
    await seed(github);
    await github.change((s) => {
      s.pulls[0]!.events = [
        {
          __typename: "BaseRefChangedEvent",
          actor: { login: "ada" },
          previousRefName: "old\u202e",
          currentRefName: "new",
          createdAt: "2026-03-01T10:00:00Z",
        },
      ];
    });
    await files(page);
    await page.locator('[data-line-type=change-addition][data-column-number="1"]').first().click();
    await button(page, "GitHub comment").click();
    expect(await page.locator(".pull-editor bdi").first().textContent()).toBe("entry.ts");
    await page.getByLabel("GitHub draft", { exact: true }).fill("local");
    await button(page, "close draft").click();
    await button(page, "drafts · 1").click();
    expect(await page.locator(".pull-drafts bdi").allTextContents()).toContain("entry.ts");
    await button(page, "add local note").click();
    expect(await page.locator(".review-note bdi").first().textContent()).toBe("entry.ts");
    await button(page, "conversation").click();
    expect(await page.locator(".pull-reading bdi").allTextContents()).toEqual(
      expect.arrayContaining(["old\u202e", "new"]),
    );
  });
}, 15000);
test("rename headers isolate the old and new names separately", async () => {
  await withDesk(async (page, pan) => {
    await open(page, pan);
    expect(
      await page.locator('.review-heading[title="before.txt → after.txt"] bdi').allTextContents(),
    ).toEqual(["before.txt", "after.txt"]);
  });
}, 15000);
test("rate limit time omits seconds", async () => {
  await withGitHub(async (page, _gh, pan) => {
    spyOn(pan, "pullRequests").mockResolvedValueOnce({
      kind: "rateLimited",
      until: "2026-12-31T12:34:56Z",
    });
    await togglePulls(page);
    expect(await page.getByRole("alert").innerText()).not.toMatch(/\d+:\d+:\d+/);
  });
}, 15000);
