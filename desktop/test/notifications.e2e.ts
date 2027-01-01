import { expect, test } from "bun:test";

import type { Page } from "playwright-core";

import { withDesk } from "./harness.ts";

async function badge(page: Page, expected: string) {
  await page.waitForFunction((label) => window.dock?.badge === label, expected);
}

async function enableNotifications(page: Page) {
  await page.keyboard.press("Meta+,");
  await page.getByLabel("notify when waiting").check();
  await page.keyboard.press("Escape");
}

test("Dock follows pending snapshots and answers even when alerts are off or focused", async () => {
  await withDesk(async (page, pan, restart) => {
    await page.evaluate(() => {
      document.hasFocus = () => false;
    });
    await pan.start({ agents: [{ profile: "claude" }], cwd: "/studio", text: "PERMIT" });
    await badge(page, "1");
    await enableNotifications(page);
    await page.evaluate(() => {
      document.hasFocus = () => true;
    });
    await pan.start({ agents: [{ profile: "codex" }], cwd: "/studio", text: "PERMIT" });
    await badge(page, "2");
    expect(await page.evaluate(() => window.dock.notifications)).toEqual([]);

    await page.evaluate(() => {
      document.hasFocus = () => false;
    });
    await restart();
    await page.getByText("reconnecting", { exact: true }).waitFor();
    await badge(page, "");
    const [first, second] = await pan.pending();
    await pan.answer({ sessionId: first!.sessionId, promptId: first!.id, optionId: "deny" });
    await badge(page, "1");
    expect(await page.evaluate(() => window.dock.notifications)).toEqual([]);
    await pan.answer({ sessionId: second!.sessionId, promptId: second!.id, optionId: "deny" });
    await badge(page, "");
  });
}, 15000);

test("remote alerts reveal no prompt content and open only their own live request", async () => {
  await withDesk(async (page, pan, restart) => {
    await page.goto(page.url() + "&remote=studio-box");
    await page.getByText("connected", { exact: true }).waitFor();
    await enableNotifications(page);
    await page.evaluate(() => {
      document.hasFocus = () => false;
    });
    const first = await pan.start({
      agents: [{ profile: "claude" }],
      cwd: "/studio",
      text: "PERMIT first",
    });
    await badge(page, "1");
    const second = await pan.start({
      agents: [{ profile: "codex" }],
      cwd: "/studio",
      text: "PERMIT second",
    });
    await badge(page, "2");
    await restart();
    await badge(page, "");
    await badge(page, "2");
    const alert = {
      title: "pan",
      body: "a session on studio-box needs you",
      showWhenFocused: false,
    };
    expect(await page.evaluate(() => window.dock.notifications)).toEqual([
      { ...alert, subtitle: `claude · ${first.sessions[0]!.nativeId.slice(0, 6)}` },
      { ...alert, subtitle: `codex · ${second.sessions[0]!.nativeId.slice(0, 6)}` },
    ]);

    await page.evaluate(() => window.dock.click(1));
    await page.locator(".messages").getByText("PERMIT second").waitFor();
    await page.keyboard.press("Alt+t");
    await page.getByRole("region", { name: "timeline" }).waitFor();
    await page.evaluate(() => window.dock.click(0));
    await page.locator(".messages").getByText("PERMIT first").waitFor();
    await page.getByRole("button", { name: "deny", exact: true }).click();
    await page.getByText("claude heard: PERMIT first (deny)").waitFor();
    await badge(page, "1");
    await page.keyboard.press("Meta+n");
    await page.evaluate(() => window.dock.click(0));
    await page.getByRole("heading", { name: "new session" }).waitFor();
    expect(await page.evaluate(() => window.dock.activations)).toBe(2);
  });
}, 15000);

test("alerts dismiss choosers but wait for an edited workflow before switching sessions", async () => {
  await withDesk(async (page, pan) => {
    await enableNotifications(page);
    await page.evaluate(() => {
      document.hasFocus = () => false;
    });
    await pan.start({ agents: [{ profile: "claude" }], cwd: "/studio", text: "PERMIT mint" });
    await badge(page, "1");
    await page.keyboard.press("Meta+k");
    const dialog = page.getByRole("dialog");
    await dialog.waitFor();
    await page.evaluate(() => window.dock.click(0));
    await dialog.waitFor({ state: "hidden", timeout: 1000 });
    await page.locator(".messages").getByText("PERMIT mint").waitFor();
    await page.keyboard.press("Meta+n");
    await page.keyboard.press("Meta+k");
    await dialog.getByRole("button", { name: "panchestrator" }).click();
    const draft = dialog.getByRole("textbox", { name: "task" });
    await draft.fill("unfinished");
    await page.evaluate(() => window.dock.click(0));
    expect(await draft.inputValue()).toBe("unfinished");
    expect(await page.locator("main h1").textContent()).toBe("new session");
    await page.keyboard.press("Escape");
    await page.locator(".messages").getByText("PERMIT mint").waitFor();
    await page
      .getByRole("navigation", { name: "sessions" })
      .locator("button[aria-current=true]")
      .click({ button: "right" });
    await page.getByRole("menuitem", { name: "rename" }).click();
    const rename = page.getByLabel("rename session");
    await rename.waitFor();
    await page.evaluate(() => window.dock.click(0));
    await rename.waitFor({ state: "hidden" });
  });
}, 15000);

test("clicking an alert reveals the request over expanded shell output", async () => {
  await withDesk(async (page, pan) => {
    await enableNotifications(page);
    await page.evaluate(() => {
      document.hasFocus = () => false;
    });
    const cwd = process.cwd();
    await pan.start({ agents: [{ profile: "claude" }], cwd, text: "FAST" });
    await page.getByRole("navigation").getByText("title claude").click();
    await page.getByText("claude heard: FAST").first().waitFor();
    const input = page.getByRole("textbox", { name: "message", exact: true });
    await input.fill("!echo hi");
    await input.press("Enter");
    await page.getByRole("button", { name: "expand output" }).click();
    const output = page.getByRole("dialog", { name: "shell output" });
    await output.waitFor();
    await pan.start({ agents: [{ profile: "codex" }], cwd, text: "PERMIT review" });
    await badge(page, "1");
    await page.evaluate(() => window.dock.click(0));
    await page.locator(".messages").getByText("PERMIT review").waitFor();
    expect(await output.count()).toBe(0);
  });
}, 15000);
