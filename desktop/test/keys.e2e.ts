import { expect, test } from "bun:test";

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
