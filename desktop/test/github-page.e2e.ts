import { test, expect, spyOn } from "bun:test";

import { togglePulls, withGitHub, seed, detail, files } from "./github-fixture.ts";
import { setting, button } from "./review-fixture.ts";

test("description, activity, checks and PR links use the selected account without fetching images", async () => {
  await withGitHub(async (page, github) => {
    await github.change((state) =>
      Object.assign(state.pulls[0]!, {
        body: "**A change** ![preview](https://example.test/a.png) [unsafe](file:///tmp/foo)",
        issues: [4],
        comments: [
          { author: "ada", id: "a", body: "[See also](https://github.com/acme/app/pull/2)" },
        ],
        checks: [
          {
            __typename: "StatusContext",
            context: "build",
            state: "PENDING",
            targetUrl: "https://ci",
            isRequired: true,
          },
        ],
      }),
    );
    await detail(page);
    await page.locator(".pull-view").getByText("A change", { exact: true }).waitFor();
    expect(await page.locator(".pull-view img").count()).toBe(0);
    expect(await button(page, "unsafe").count()).toBe(0);
    await button(page, "image · preview").waitFor();
    await page.getByText(/acme\/app#4/).waitFor();
    expect(await button(page, "checks").getAttribute("title")).toBe("checks · pending");
    await button(page, "checks").click();
    const build = page.getByRole("button", { name: /build/ });
    await build.getByText("required").waitFor();
    await build.getByRole("img", { name: "pending" }).waitFor();
    await button(page, "conversation").click();
    await button(page, "See also").click();
    await page.getByRole("heading", { name: "Fix scrolling" }).waitFor();
    expect((await github.state()).active).toBe("ada");
  });
}, 15000);

test("a PR and a single commit use the same local review controls", async () => {
  await withGitHub(async (page, github) => {
    await seed(github);
    await files(page);
    await setting(page, "split");
    await setting(page, "unified");
    await button(page, "commits").click();
    await page.getByRole("button", { name: /Publish the title/ }).click();
    await page
      .locator("[data-line]")
      .getByText(/Published/)
      .first()
      .waitFor();
    await button(page, "close pull requests").click();
    await togglePulls(page);
    await page.locator('[data-line-type=change-addition][data-column-number="1"]').first().click();
    await button(page, "add local note").waitFor();
    expect(await button(page, "GitHub comment").count()).toBe(0);
    await button(page, "all changes").click();
    await page
      .locator("[data-line]")
      .getByText(/Published/)
      .first()
      .waitFor();
  });
}, 20000);

test("a rejected review stays in the diff area and retries independently", async () => {
  await withGitHub(async (page, github, pan) => {
    await seed(github);
    spyOn(pan, "review").mockRejectedValueOnce(new Error("fetch failed"));
    await detail(page);
    await button(page, "files changed").click();
    await page
      .locator(".review-doc")
      .getByText(/fetch failed/)
      .waitFor();
    await button(page, "refresh").click();
    await page
      .locator("[data-line]")
      .getByText(/Published/)
      .first()
      .waitFor();
  });
}, 20000);

test("a push before opening files leaves old discussions off the new diff", async () => {
  await withGitHub(async (page, github) => {
    await seed(github);
    await github.change((state) => {
      state.pulls[0]!.threads = [
        {
          id: "old",
          path: "entry.ts",
          side: "RIGHT",
          line: 1,
          comments: [{ id: "c", author: "ada", body: "for the old head" }],
        },
      ];
    });
    await detail(page);
    await page.locator(".pull-post select:enabled").waitFor();
    await github.change((state) => {
      state.pulls[0]!.head = "c".repeat(40);
    });
    await button(page, "files changed").click();
    await button(page, "head changed · reload").waitFor();
    expect(await page.getByText("for the old head").count()).toBe(0);
  });
}, 15000);

test("the palette keeps the tree command in conversation and split in files", async () => {
  await withGitHub(async (page, github) => {
    await seed(github);
    await files(page);
    await page.keyboard.press("Meta+Shift+p");
    const input = page.getByRole("combobox", { name: "commands" });
    await input.fill(">toggle split review");
    await page.getByRole("dialog").getByText("toggle split review", { exact: true }).click();
    await page.locator("[data-diff-type=split]").first().waitFor();
    await button(page, "conversation").click();
    await page.keyboard.press("Meta+Shift+p");
    await input.fill(">toggle split review");
    expect(
      await page.getByRole("dialog").getByText("toggle split review", { exact: true }).count(),
    ).toBe(0);
    await input.fill(">toggle review file tree");
    await page.getByRole("dialog").getByText("toggle review file tree", { exact: true }).click();
    await button(page, "show 1 file").waitFor();
    await page.keyboard.press("Meta+Shift+p");
    await input.fill(">toggle review file tree");
    await input.press("Enter");
    await button(page, "modified entry.ts").waitFor();
  });
}, 15000);

test("GitHub attachment markup gives only a labelled link, raw HTML stays inert", async () => {
  await withGitHub(async (page, github) => {
    await github.change((state) => {
      state.pulls[0]!.body =
        '<img width="318" alt="attachment" src="https://github.com/user-attachments/assets/abcd" />\n\n<img src="file:///tmp/private" alt="private" />\n\n<script>throw "bad"</script>';
    });
    await detail(page);
    await button(page, "image · attachment").waitFor();
    expect(await page.locator(".pull-view img, .pull-view script").count()).toBe(0);
    expect(await button(page, "image · private").count()).toBe(0);
  });
}, 15000);

test("diff actions follow line selection and comments without shifting the other tools", async () => {
  await withGitHub(async (page, github) => {
    await seed(github);
    await files(page);
    const tools = page.locator(".review-actions");
    const divider = tools.getByRole("separator");
    expect(await divider.count()).toBe(0);
    for (const name of [
      "add local note",
      "GitHub comment",
      "previous comment",
      "next comment",
      "add to composer",
    ])
      expect(await button(page, name).count()).toBe(0);
    expect(await tools.getByLabel("comments · 0").count()).toBe(0);
    const settings = button(page, "review settings");
    const box = await settings.boundingBox();
    const gutter = page.locator('[data-line-type=change-addition][data-column-number="1"]').first();
    await gutter.hover();
    expect(await gutter.evaluate((el) => getComputedStyle(el, "::after").content)).toBe('"+"');
    await gutter.click();
    expect(await button(page, "GitHub comment").isEnabled()).toBe(true);
    expect(await settings.boundingBox()).toEqual(box);
    await button(page, "add local note").click();
    await page.getByLabel("review comment", { exact: true }).fill("check focus");
    await button(page, "save comment").click();
    await tools.getByLabel("comments · 1").waitFor();
    const line = await divider.boundingBox({ timeout: 1000 });
    expect(line?.width).toBe(1);
    expect(line!.x).toBeGreaterThan((await button(page, "next comment").boundingBox())!.x);
    expect(line!.x).toBeLessThan((await button(page, "previous file").boundingBox())!.x);
    for (const name of ["previous comment", "next comment", "add to composer"])
      expect(await button(page, name).isEnabled()).toBe(true);
    const next = button(page, "next comment");
    const before = await next.boundingBox();
    await gutter.click();
    expect(await next.boundingBox()).toEqual(before);
    expect(await settings.boundingBox()).toEqual(box);
  });
}, 15000);

test("the keyboard can select a line and start a GitHub comment", async () => {
  await withGitHub(async (page, github) => {
    await seed(github);
    await files(page);
    await button(page, "mark viewed").focus();
    await page.keyboard.press("Tab");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await page.getByLabel("GitHub draft", { exact: true }).waitFor();
    expect(await page.locator(".pull-editor").innerText()).toContain("entry.ts");
  });
}, 15000);
