import { expect, test } from "bun:test";

import type { Page } from "playwright-core";

import { list, withGitHub } from "./github-fixture.ts";
import { delayTranscript, withDesk } from "./harness.ts";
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
    const names = await actions(page);
    expect(names).not.toContain("open in rex");
    expect(names).toEqual(
      expect.arrayContaining([
        "rename session",
        "move to category",
        "archive or restore",
        editor,
        "open in native cli",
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

test("Appearance remembers the terminal for both session and editor launches", async () => {
  await withDesk(async (page, pan) => {
    const cwd = "/studio/project";
    const id = await session(pan, cwd);
    const terminal = 'my-term --profile "Pan Dev" --cwd {cwd} -- {args}';
    await page.keyboard.press("Meta+,");
    const field = page.getByLabel("terminal", { exact: true });
    expect(await field.getAttribute("placeholder")).toBe("Terminal");
    await field.fill(terminal);
    await page.reload();
    await page.getByRole("navigation").getByText("title codex").click();
    await page.getByRole("heading", { name: "title codex" }).waitFor();
    await page.keyboard.press("Meta+,");
    expect(await field.inputValue()).toBe(terminal);
    await page.keyboard.press("Escape");
    for (const action of ["open in native cli", editor]) {
      await button(page, "more actions").click();
      await button(page, action).click();
    }
    expect(await page.evaluate(() => window.openedTargets)).toEqual([
      { kind: "terminal", id, cwd, terminal },
      { kind: "editor", id: "", cwd, terminal },
    ]);
  });
}, 15000);

async function expectPullTools(page: Page) {
  const toolbar = page.locator(".desk-tools");
  expect(await toolbar.getByRole("button", { name: /^(review|files|arena)$/ }).count()).toBe(0);
  expect(await actions(page)).toEqual(host);
  await page.keyboard.press("Control+x");
  expect(await page.getByRole("region", { name: "working folder" }).isVisible()).toBe(false);
  await page.keyboard.press("Meta+Shift+p");
  await page.getByRole("combobox", { name: "commands" }).waitFor();
  expect(await page.getByRole("option", { name: /files and git changes/ }).count()).toBe(0);
  await page.keyboard.press("Escape");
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
    for (const local of [editor, "open in native cli"]) {
      expect(names).not.toContain(local);
    }
  });
}, 15000);

test("session actions target the selected folder while its transcript loads", async () => {
  await withDesk(async (page, pan) => {
    const cwd = "/studio/project";
    await session(pan, cwd);
    const release = delayTranscript(pan);
    try {
      await page.getByRole("navigation").getByText("title codex").click();
      await page.getByRole("heading", { name: "loading…" }).waitFor();
      await button(page, "more actions").click();
      expect(await button(page, "open in native cli").isVisible()).toBe(true);
      await button(page, editor).click();
      expect(await page.evaluate(() => window.openedTargets)).toMatchObject([
        { kind: "editor", cwd },
      ]);
    } finally {
      release();
    }
  });
}, 15000);
