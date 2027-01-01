import { expect, test, spyOn } from "bun:test";

import { togglePulls, withGitHub, detail, seed, files } from "./github-fixture.ts";
import { withDesk } from "./harness.ts";
import { button, open } from "./review-fixture.ts";

test("GitHub names cannot reorder check states, branches or headings", async () => {
  await withGitHub(async (page, github) => {
    await github.change((state) =>
      Object.assign(state.pulls[0]!, {
        headRef: "feature\u202e",
        title: "A title\u2066",
        checks: [
          {
            __typename: "StatusContext",
            context: "job\u202e",
            state: "FAILURE",
            targetUrl: "https://ci",
            isRequired: true,
          },
        ],
      }),
    );
    await togglePulls(page);
    await page.locator(".pull-row").first().click();
    await button(page, "checks").click();
    const failed = page.locator('[data-state="failing"]');
    expect(await failed.locator("bdi").allTextContents()).toEqual(["job\u202e"]);
    expect(await failed.innerText()).not.toContain("failing");
    const status = failed.getByRole("img", { name: "failing" });
    expect(await status.getAttribute("title")).toBe("failing");
    expect(await button(page, "checks").getAttribute("title")).toBe("checks · failing");
    expect(await page.locator(".pull-summary .failing").count()).toBe(0);
    expect(await page.locator(".pull-summary bdi, .pull-title bdi").allTextContents()).toEqual(
      expect.arrayContaining(["A title\u2066", "feature\u202e"]),
    );
  });
}, 15000);

test("bidirectional controls in GitHub patches warn on the affected file", async () => {
  await withGitHub(async (page, github, pan) => {
    await seed(github, 2);
    const read = pan.reviewPatch.bind(pan);
    spyOn(pan, "reviewPatch").mockImplementation(async (input) => {
      const patch = await read(input);
      if (input.path === "entry.ts" && patch.kind === "text")
        patch.patch = patch.patch.replace("Published", "Published\u202e");
      return patch;
    });
    await files(page);
    const warnings = page.locator(".review-heading").filter({ hasText: /bidirectional/i });
    expect(await warnings.count()).toBe(1);
    expect(await warnings.first().getAttribute("title")).toBe("entry.ts");
  });
}, 15000);

test("a local patch also warns about bidi isolates", async () => {
  await withDesk(async (page, pan) => {
    const { cwd } = await open(page, pan);
    await Bun.write(cwd + "/a.txt", "unsafe\u2069\n");
    await button(page, "reload review").click();
    await page
      .locator("[data-line]")
      .getByText(/unsafe/)
      .first()
      .waitFor();
    expect(await page.locator('.review-heading[title="a.txt"]').innerText()).toMatch(
      /bidirectional/i,
    );
  });
}, 15000);

test("link titles expose look-alike hostnames in Markdown and check links", async () => {
  await withGitHub(async (page, github) => {
    const url = "https://gіthub.com";
    await github.change((state) =>
      Object.assign(state.pulls[0]!, {
        body: "[link](" + url + ")",
        checks: [{ __typename: "StatusContext", context: "job", state: "PENDING", targetUrl: url }],
      }),
    );
    await detail(page);
    expect(await button(page, "link").getAttribute("title")).toBe(new URL(url).href);
    await button(page, "checks").click();
    expect(await page.locator(".pull-reading button.link").getAttribute("title")).toBe(
      new URL(url).href,
    );
  });
}, 15000);
