import { expect, test } from "bun:test";

import type { Page } from "playwright-core";

import { pressMacOpt, withDesk } from "./harness.ts";

const punctuation = [
  ["Comma", ","],
  ["Slash", "/"],
  ["Slash", "/", "–"],
  ["Minus", "-"],
  ["BracketRight", "]"],
  ["BracketLeft", "["],
  ["Equal", "="],
  ["Backslash", "\\"],
  ["Semicolon", ";"],
  ["Quote", "'"],
  ["Period", "."],
  ["Backquote", "`"],
] as const;

test("Mac Option punctuation reopens the keybindings editor by physical key", async () => {
  await withDesk(async (page) => {
    await page.keyboard.press("Meta+,");
    await page.getByRole("button", { name: "keybindings", exact: true }).click();
    const editor = page.getByRole("textbox", { name: "keybindings.json" });
    for (const [code, key, character] of punctuation) {
      const text = JSON.stringify({
        "settings.keybindings": "Opt+" + key,
        "session.toggleChildren": "",
      });
      await editor.fill(text);
      await editor.press("Meta+s");
      await editor.waitFor({ state: "hidden" });
      await pressMacOpt(page, code, { key: character });
      expect(await editor.inputValue(), code).toBe(text);
    }
  });
}, 15000);

test("Mac Option J/K navigate, Finnish command brackets retrace history and dead U toggles usage", async () => {
  await withDesk(async (page, pan) => {
    for (const profile of ["codex", "claude"]) {
      await pan.start({ agents: [{ profile }], cwd: "/studio", text: "FAST mint" });
    }
    const nav = page.getByRole("navigation");
    await nav.getByText("title codex").waitFor();
    await nav.getByText("title claude").waitFor();
    const names = await nav.locator(".row > .name").allInnerTexts();
    const first = page.getByRole("heading", { name: names[0]!.trim() });
    const second = page.getByRole("heading", { name: names[1]!.trim() });
    await pressMacOpt(page, "KeyJ");
    await first.waitFor();
    await pressMacOpt(page, "KeyJ");
    await second.waitFor();
    await pressMacOpt(page, "KeyK");
    await first.waitFor();
    await page.keyboard.press("Alt+h");
    await second.waitFor();
    await page.keyboard.press("Alt+l");
    await first.waitFor();
    await pressMacOpt(page, "Digit8", { metaKey: true, key: "[" });
    await second.waitFor();
    await pressMacOpt(page, "Digit9", { metaKey: true, key: "]" });
    await first.waitFor();
    const usage = page.getByRole("dialog", { name: "usage" });
    await pressMacOpt(page, "KeyU");
    await usage.waitFor();
    await pressMacOpt(page, "KeyU");
    await usage.waitFor({ state: "hidden" });
  });
}, 15000);

async function pressMouse(page: Page, button: number) {
  await page.evaluate(
    (init) => {
      for (const type of ["mousedown", "mouseup", "auxclick"]) {
        document.body.dispatchEvent(new MouseEvent(type, init));
      }
    },
    { button, bubbles: true, cancelable: true },
  );
}

test("Hyper+A/D and Mouse4/5 retrace history unless a dialog is open", async () => {
  await withDesk(async (page, pan) => {
    for (const profile of ["codex", "claude"]) {
      await pan.start({ agents: [{ profile }], cwd: "/studio", text: "FAST mint" });
    }
    const nav = page.getByRole("navigation");
    await nav.getByText("title codex").waitFor();
    await nav.getByText("title claude").waitFor();
    const names = await nav.locator(".row > .name").allInnerTexts();
    const first = page.getByRole("heading", { name: names[0]!.trim() });
    const second = page.getByRole("heading", { name: names[1]!.trim() });
    await pressMacOpt(page, "KeyJ");
    await first.waitFor();
    await pressMacOpt(page, "KeyJ");
    await second.waitFor();
    await page.keyboard.press("Control+Alt+Meta+Shift+a");
    await first.waitFor();
    await page.keyboard.press("Control+Alt+Meta+Shift+d");
    await second.waitFor();
    await pressMouse(page, 3);
    await first.waitFor();
    await pressMouse(page, 4);
    await second.waitFor();
    const settings = page.getByRole("dialog", { name: "settings" });
    await page.keyboard.press("Meta+,");
    await settings.waitFor();
    await page.keyboard.press("Control+Alt+Meta+Shift+a");
    await pressMouse(page, 3);
    await page.keyboard.press("Escape");
    await settings.waitFor({ state: "hidden" });
    await second.waitFor();
    expect(await first.isVisible()).toBe(false);
  });
}, 15000);

test("explicit Hyper+A binding wins over the back fallback", async () => {
  await withDesk(async (page) => {
    await page.keyboard.press("Meta+,");
    await page.getByRole("button", { name: "keybindings", exact: true }).click();
    const editor = page.getByRole("textbox", { name: "keybindings.json" });
    await editor.fill(JSON.stringify({ "view.usage": "Hyper+A" }));
    await editor.press("Meta+s");
    await editor.waitFor({ state: "hidden" });
    await page.keyboard.press("Control+Alt+Meta+Shift+a");
    await page.getByRole("dialog", { name: "usage" }).waitFor();
  });
}, 15000);

test("secondary bindings are validated, displayed in help and usable", async () => {
  await withDesk(async (page) => {
    await page.keyboard.press("Meta+,");
    await page.getByRole("button", { name: "keybindings", exact: true }).click();
    const editor = page.getByRole("textbox", { name: "keybindings.json" });
    await editor.fill('{"help.open":["F1","Alt+H"]}');
    await editor.press("Meta+s");
    await page.getByText(/conflicts with session.back/).waitFor();
    await editor.fill('{"help.open":["F1","Cmd+W"]}');
    await editor.press("Meta+s");
    await page.getByText(/is reserved/).waitFor();
    await editor.fill('{"help.open":["F1"," Alt+H "],"session.back":"Cmd+["}');
    await editor.press("Meta+s");
    await editor.waitFor({ state: "hidden" });
    await page.keyboard.press("Alt+h");
    const help = page.getByRole("dialog", { name: "help" });
    await help.getByText("⌥h", { exact: true }).waitFor();
    await help.getByText("f1", { exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await page.keyboard.press("F1");
    await help.waitFor();
  });
}, 15000);

test("help is a shortcut and command reference available from the composer and palette", async () => {
  await withDesk(async (page) => {
    const input = page.getByRole("textbox", { name: "message", exact: true });
    await input.fill("/help");
    await input.press("Enter");
    const help = page.getByRole("dialog", { name: "help" });
    await help.getByText("/ask", { exact: true }).waitFor();
    await help.getByText("⌘⇧p", { exact: true }).waitFor();
    expect(await help.getByRole("combobox").count()).toBe(0);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Meta+Shift+p");
    await page.getByRole("option", { name: "help", exact: true }).click();
    await help.waitFor();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Alt+Meta+t");
    await page.getByRole("dialog", { name: "theme" }).waitFor();
  });
}, 15000);
