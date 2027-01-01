import { test, expect, spyOn } from "bun:test";

import { detail, togglePulls, withGitHub, seed, files } from "./github-fixture.ts";
import { button, gate } from "./review-fixture.ts";

test("a draft stays with its account after a terminal switch, and survives reopening the app", async () => {
  await withGitHub(async (page, github) => {
    await detail(page);
    await button(page, "new conversation comment").click();
    const editor = page.getByLabel("GitHub draft", { exact: true });
    await editor.fill("not from bob");
    await github.change((state) => {
      state.active = "bob";
    });
    await button(page, "post comment as ada").click();
    await button(page, "GitHub account · bob").waitFor();
    await button(page, "new conversation comment").click();
    expect(await editor.inputValue()).toBe("");
    await page.reload();
    await page.getByText("connected", { exact: true }).waitFor();
    await togglePulls(page);
    await button(page, "GitHub account · bob").click();
    await button(page, "switch to ada").click();
    await button(page, "Improve the editor").click();
    await button(page, "new conversation comment").click();
    expect(await editor.inputValue()).toBe("not from bob");
    expect((await github.state()).pulls[0]!.comments).toHaveLength(0);
  });
}, 20000);

test("unknown and rejected writes preserve text, reload and never repeat", async () => {
  await withGitHub(async (page, github, pan) => {
    await detail(page);
    await button(page, "new conversation comment").click();
    const editor = page.getByLabel("GitHub draft", { exact: true });
    await editor.fill("check before sending");
    const write = spyOn(pan, "writePullRequest");
    await github.change((state) => {
      state.next = { on: "addComment", fault: "saved, then lost" };
    });
    await button(page, "post comment as ada").click();
    await page.locator(".pull-post").getByText("check before sending").waitFor();
    await page.getByText(/outcome unknown/).waitFor();
    expect(await editor.inputValue()).toBe("check before sending");
    expect(await button(page, "post comment as ada").isDisabled()).toBe(true);
    expect(write).toHaveBeenCalledTimes(1);
    await button(page, "compared").click();
    await editor.fill("another");
    write.mockRejectedValueOnce(new Error("offline"));
    await button(page, "post comment as ada").click();
    await page.getByText(/outcome unknown/).waitFor();
    expect(await editor.inputValue()).toBe("another");
    expect(write).toHaveBeenCalledTimes(2);
  });
}, 20000);

test("a push blocks writes and keeps the previous head's text separately", async () => {
  await withGitHub(async (page, github) => {
    await seed(github);
    await files(page);
    await button(page, "comment on file").click();
    const editor = page.getByLabel("GitHub draft", { exact: true });
    await editor.fill("quoted before push");
    await github.change((state) => {
      state.pulls[0]!.head = "c".repeat(40);
    });
    await button(page, "post single comment as ada").click();
    await button(page, "head changed · reload").click();
    await page.getByText(/cccccccc/).waitFor();
    await button(page, "drafts · 1").click();
    const drafts = page.locator("#pull-drafts");
    await drafts.locator("button:focus").waitFor();
    const trigger = await button(page, "drafts · 1").boundingBox();
    expect((await drafts.boundingBox())!.y).toBeCloseTo(trigger!.y + trigger!.height + 5, 0);
    await page.keyboard.press("Escape");
    expect(await button(page, "drafts · 1").evaluate((el) => el.matches(":focus"))).toBe(true);
    await page.keyboard.press("Enter");
    await page.getByRole("button", { name: / · entry.ts/ }).click();
    expect(await editor.inputValue()).toBe("quoted before push");
    expect(await editor.isEditable()).toBe(false);
    expect((await github.state()).pulls[0]!.comments).toHaveLength(0);
  });
}, 15000);

test("returning during a write keeps it in flight and prevents duplicate submission", async () => {
  await withGitHub(async (page, github, pan) => {
    const hold = gate();
    const post = pan.writePullRequest.bind(pan);
    spyOn(pan, "writePullRequest").mockImplementationOnce(async (input) => {
      await hold.wait;
      return post(input);
    });
    await detail(page);
    await button(page, "new conversation comment").click();
    await page.getByLabel("GitHub draft", { exact: true }).fill("only once");
    try {
      await button(page, "post comment as ada").click();
      await button(page, "back to pull requests").click();
      await button(page, "Improve the editor").click();
      await page.getByText("posting as ada…").waitFor();
    } finally {
      hold.release();
    }
    await page.locator(".pull-post").getByText("only once").waitFor();
    expect(await page.getByLabel("GitHub draft", { exact: true }).count()).toBe(0);
    expect((await github.state()).pulls[0]!.comments).toHaveLength(1);
  });
}, 15000);

test("losing comment permission leaves the draft available without a post action", async () => {
  await withGitHub(async (page, github) => {
    await detail(page);
    await button(page, "new conversation comment").click();
    await page.getByLabel("GitHub draft", { exact: true }).fill("keep my draft");
    await page.locator(".pull-post select:enabled").waitFor();
    await github.change((state) => {
      const pr = state.pulls[0]!;
      pr.permissions["ada"] = "READ";
      pr.locked = true;
    });
    await button(page, "refresh").click();
    await button(page, "new conversation comment").waitFor({ state: "detached" });
    expect(await page.getByLabel("GitHub draft", { exact: true }).inputValue()).toBe(
      "keep my draft",
    );
    expect(await button(page, "post comment as ada").count()).toBe(0);
  });
}, 15000);
