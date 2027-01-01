import { expect, test, spyOn } from "bun:test";

import type { Page } from "playwright-core";

import type { FakeGitHub } from "../../test/fake-github.ts";
import { togglePulls, withGitHub, detail, seed, files } from "./github-fixture.ts";
import { withDesk } from "./harness.ts";
import { button, open } from "./review-fixture.ts";

function typography(node: Element) {
  const { fontFamily, fontSize, lineHeight, fontWeight } = getComputedStyle(node);
  return [fontFamily.split(",")[0], fontSize, lineHeight, fontWeight];
}

async function seedDiscussion(github: FakeGitHub) {
  await seed(github);
  await github.change(({ pulls }) => {
    pulls[0]!.threads = [
      {
        id: "thread",
        path: "entry.ts",
        side: "RIGHT",
        line: 1,
        comments: [
          { author: "bob", id: "comment", body: "Try `title`\n\n```ts\nconst title = 1\n```" },
        ],
      },
    ];
  });
}

async function pullFonts(page: Page) {
  const diff = await page.locator(".review-view").evaluate((node) => {
    const style = getComputedStyle(node);
    return ["font-family", "font-size", "line-height", "font-weight"].map((key) =>
      style.getPropertyValue(`--diffs-${key}`).trim(),
    );
  });
  return {
    ui: await page.locator(".pull-view").evaluate(typography),
    code: await page.locator("pre[data-diff]").first().evaluate(typography),
    diff,
  };
}

async function chooseCodeFont(page: Page) {
  const code = page.getByLabel("pr code font", { exact: true });
  expect(await code.locator("option").allTextContents()).not.toContain("Sans");
  await code.selectOption("term-condensed");
  await page.getByLabel("pr code font size").selectOption("20");
  await page.getByLabel("pr code line height").selectOption("1.6");
  await page.getByLabel("pr code weight").selectOption("600");
}

test("PR text, PR code and other text have independent, persistent typography", async () => {
  await withGitHub(async (page, github) => {
    await seedDiscussion(github);
    await files(page);
    const initial = await pullFonts(page);
    await page.keyboard.press("Meta+,");
    await page.getByLabel("others font size").selectOption("11");
    const others = await page.locator("html").evaluate(typography);
    expect(await pullFonts(page)).toEqual(initial);

    await chooseCodeFont(page);
    const changed = await pullFonts(page);
    expect(changed.ui).toEqual(["term", "14px", "20.3px", "450"]);
    expect(changed.code).toEqual(["term-condensed", "20px", "32px", "600"]);
    expect(changed.diff).toEqual([
      expect.stringMatching(/^term-condensed,/),
      "20px",
      "calc(20px * 1.6)",
      "600",
    ]);

    await page.getByLabel("pr font", { exact: true }).selectOption("sans");
    await page.getByLabel("pr font size").selectOption("16");
    await page.getByLabel("pr line height").selectOption("1.5");
    await page.getByLabel("pr weight").selectOption("500");
    const expected = { ...changed, ui: ["sans", "16px", "24px", "500"] };
    expect(await pullFonts(page)).toEqual(expected);
    expect(await page.locator("html").evaluate(typography)).toEqual(others);
    await page.reload();
    await page.getByText("connected", { exact: true }).waitFor();
    await files(page);
    expect(await pullFonts(page)).toEqual(expected);
    expect(await page.locator(".review-file").evaluate(typography)).toEqual(expected.ui);
    expect(await page.locator(".pull-thread p").evaluate(typography)).toEqual(expected.ui);
    expect(await page.locator(".pull-thread pre").evaluate(typography)).toEqual(expected.code);
    expect(await page.locator(".pull-thread p code").evaluate(typography)).toEqual([
      expected.code[0],
      ...expected.ui.slice(1),
    ]);
  });
}, 15000);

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
