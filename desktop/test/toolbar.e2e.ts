import { expect, test } from "bun:test";

import type { Page } from "playwright-core";

import { list, withGitHub } from "./github-fixture.ts";
import { withDesk } from "./harness.ts";
import { button, repository, session } from "./review-fixture.ts";

const host = ["usage", "open settings"];
const editor = "open folder in editor";

async function actions(page: Page) {
  await button(page, "more actions").click();
  const panel = page.locator("#actions");
  await panel.waitFor();
  const names = await panel.getByRole("button").allInnerTexts();
  await page.keyboard.press("Escape");
  return names;
}

test("home, session and review offer tools for the visible folder", async () => {
  await withDesk(async (page, pan) => {
    await pan.settings({ "experimental.arena": true });
    await button(page, "arena").waitFor();
    expect(await actions(page)).toEqual([editor, ...host]);
    await session(pan, await repository());
    await page.getByRole("navigation").getByText("title codex").click();
    await page.getByRole("heading", { name: "title codex" }).waitFor();
    expect(await actions(page)).toEqual(
      expect.arrayContaining([
        "rename session",
        "move to category",
        "archive or restore",
        editor,
        "open in native cli",
        "open in rex",
        ...host,
      ]),
    );
    await button(page, "review").click();
    await page.getByRole("button", { name: "review", pressed: true, exact: true }).waitFor();
    expect(await button(page, "arena").count()).toBe(0);
    expect(await button(page, "files").isVisible()).toBe(true);
    expect(await actions(page)).toEqual([editor, ...host]);
  });
}, 15000);

async function expectPullTools(page: Page) {
  const toolbar = page.locator(".desk-tools");
  expect(await toolbar.getByRole("button", { name: /^(review|files|arena)$/ }).count()).toBe(0);
  expect(await actions(page)).toEqual(host);
}

test("pulls list and detail never target the session underneath", async () => {
  await withGitHub(async (page, _github, pan) => {
    await pan.settings({ "experimental.arena": true });
    await session(pan, "/studio");
    await page.getByRole("navigation").getByText("title codex").click();
    await page.getByRole("heading", { name: "title codex" }).waitFor();
    await list(page);
    await expectPullTools(page);
    await button(page, "Improve the editor").click();
    await button(page, "conversation").waitFor();
    await expectPullTools(page);
    await page.keyboard.press("Meta+Shift+p");
    await page.getByRole("option", { name: editor }).click();
    await page.getByText("no local folder to open").waitFor();
    await page.keyboard.press("Meta+Shift+p");
    await page.getByRole("option", { name: "release session" }).click();
    await page.getByText("select a session", { exact: true }).waitFor();
  });
}, 15000);

test("remote sessions keep session actions without local launchers", async () => {
  await withDesk(async (page, pan) => {
    await session(pan, "/studio");
    await page.goto(page.url() + "&remote=studio-box");
    await page.getByText("⇄ studio-box").waitFor();
    await page.getByRole("navigation").getByText("title codex").click();
    await page.getByRole("heading", { name: "title codex" }).waitFor();
    const names = await actions(page);
    expect(names).toContain("rename session");
    for (const local of [editor, "open in native cli", "open in rex"]) {
      expect(names).not.toContain(local);
    }
  });
}, 15000);
