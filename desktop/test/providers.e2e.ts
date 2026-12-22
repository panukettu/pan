import { expect, test } from "bun:test";

import type { Locator, Page } from "playwright-core";

import { withDesk } from "./harness.ts";

async function openProviders(page: Page) {
  await page.keyboard.press("Meta+,");
  const dialog = page.getByRole("dialog", { name: "settings" });
  await dialog.getByRole("button", { name: "providers", exact: true }).click();
  return dialog.getByRole("region", { name: "providers" });
}

async function calls(page: Page) {
  return page.evaluate(() => window.providers.log);
}

async function overflows(target: Locator) {
  return target.evaluate((node) => node.scrollWidth > node.clientWidth);
}

async function focused(page: Page) {
  return page.evaluate(() => {
    const node = document.activeElement;
    return node?.getAttribute("aria-label") ?? node?.textContent;
  });
}

async function expectTabsFit(page: Page) {
  const dialog = page.getByRole("dialog", { name: "settings" });
  const frame = (await dialog.boundingBox())!;
  expect(frame.x).toBeGreaterThanOrEqual(0);
  expect(frame.x + frame.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  expect(await overflows(dialog)).toBe(false);
  expect(await dialog.evaluate((node) => node.scrollHeight > node.clientHeight)).toBe(false);
  for (const name of ["appearance", "host", "mcp", "providers", "keybindings"]) {
    const tab = dialog.getByRole("button", { name, exact: true });
    const box = (await tab.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(frame.x);
    expect(box.x + box.width).toBeLessThanOrEqual(frame.x + frame.width);
    expect(await overflows(tab)).toBe(false);
  }
}

test("providers lists each CLI's version and each profile's models within the settings window", async () => {
  await withDesk(async (page) => {
    await page.evaluate(() => {
      window.providers.hold = true;
    });
    const panel = await openProviders(page);
    await panel.getByText("loading…").waitFor();
    await panel.getByText("agent CLIs on local").waitFor();
    await page.evaluate(() => {
      window.providers.hold = false;
    });
    const codex = panel.getByRole("group", { name: "codex" });
    await codex.getByText("version unknown").waitFor();
    await codex.getByText("no models reported").waitFor();
    await codex.getByRole("button", { name: "update codex on local" }).waitFor();
    const agy = panel.getByRole("group", { name: "agy" });
    await agy.getByText("not installed").waitFor();
    await agy.getByText("no profiles").waitFor();
    expect(await agy.getByRole("button").count()).toBe(0);
    const claude = panel.getByRole("group", { name: "claude" });
    await claude.getByText("2.1.0", { exact: true }).waitFor();
    const own = claude.getByRole("list", { name: "claude models" });
    await own.getByText("Fake Opus").waitFor();
    await own.getByText("haiku", { exact: true }).waitFor();
    const gateway = claude.getByRole("list", { name: "gateway models" });
    expect(await gateway.getByRole("listitem").count()).toBe(8);
    await claude.getByRole("button", { name: "show all 120 gateway models" }).press("Enter");
    expect(await gateway.getByRole("listitem").count()).toBe(120);
    await claude.getByRole("button", { name: "show fewer gateway models" }).waitFor();
    await expectTabsFit(page);
    await page.setViewportSize({ width: 420, height: 520 });
    await expectTabsFit(page);
    expect(await overflows(panel)).toBe(false);
    await panel.getByRole("searchbox", { name: "filter models" }).fill("model-12");
    expect(await gateway.getByRole("listitem").allInnerTexts()).toEqual([
      "gateway-model-12",
      "gateway-model-120",
    ]);
    await claude.getByText("2 / 120").waitFor();
    expect(await own.getByRole("listitem").count()).toBe(0);
    expect(await calls(page)).toEqual(["status"]);
  });
}, 15000);

test("update runs once per press and reports only the version change it observed", async () => {
  await withDesk(async (page) => {
    const panel = await openProviders(page);
    const claude = panel.getByRole("group", { name: "claude" });
    const update = claude.getByRole("button", { name: "update claude on local" });
    await update.waitFor();
    await page.evaluate(() => {
      window.providers.hold = true;
    });
    await page.getByRole("button", { name: "providers", exact: true }).focus();
    const stops = [
      "keybindings",
      "filter models",
      "refresh",
      "update codex on local",
      "update claude on local",
    ];
    for (const stop of stops) {
      await page.keyboard.press("Tab");
      expect(await focused(page)).toBe(stop);
    }
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await claude.getByText("updating…").waitFor();
    await update.evaluate((button: HTMLButtonElement) => button.click());
    expect(await update.isDisabled()).toBe(true);
    expect(await panel.getByRole("button", { name: "update codex on local" }).isDisabled()).toBe(
      true,
    );
    expect(await panel.getByRole("button", { name: "refresh" }).isDisabled()).toBe(true);
    await page.evaluate(() => {
      window.providers.hold = false;
    });
    await claude.getByRole("status").getByText("2.1.0 → 2.2.0").waitFor();
    await claude.getByText("2.2.0", { exact: true }).waitFor();
    expect(await focused(page)).toBe("update claude on local");
    expect(await calls(page)).toEqual(["status", "update claude"]);

    await page.evaluate(() => {
      window.providers.fail = "codex update failed (exit 1)";
    });
    const codex = panel.getByRole("group", { name: "codex" });
    await codex.getByRole("button", { name: "update codex on local" }).click();
    await codex.getByRole("alert").getByText("codex update failed (exit 1)").waitFor();
    await claude.getByRole("status").getByText("2.1.0 → 2.2.0").waitFor({ state: "hidden" });
    await codex.getByText("version unknown").waitFor();
    await page.evaluate(() => {
      window.providers.fail = "";
    });
    await update.click();
    await claude.getByRole("status").getByText("version unchanged").waitFor();
    await codex.getByRole("alert").waitFor({ state: "hidden" });
    await claude.getByText("2.2.0", { exact: true }).waitFor();
    await codex.getByRole("button", { name: "update codex on local" }).click();
    await codex.getByRole("status").getByText("update finished").waitFor();
    await codex.getByText("version unknown").waitFor();
  });
}, 15000);

test("a remote host is the update target and a failed read can be retried", async () => {
  await withDesk(async (page) => {
    await page.goto(page.url() + "&remote=studio-box");
    await page.getByText("connected", { exact: true }).waitFor();
    await page.evaluate(() => {
      window.providers.fail = "host unreachable";
    });
    const panel = await openProviders(page);
    await panel.getByText("agent CLIs on studio-box").waitFor();
    await panel.getByRole("alert").getByText("host unreachable").waitFor();
    expect(await panel.getByRole("group").count()).toBe(0);
    await page.evaluate(() => {
      window.providers.fail = "";
    });
    await panel.getByRole("button", { name: "refresh" }).click();
    await panel.getByRole("alert").waitFor({ state: "hidden" });
    const claude = panel.getByRole("group", { name: "claude" });
    await claude.getByRole("button", { name: "update claude on studio-box" }).click();
    await claude.getByText("2.2.0", { exact: true }).waitFor();
    expect(await calls(page)).toEqual(["status", "status", "update claude"]);
    await page.setViewportSize({ width: 420, height: 520 });
    expect(await overflows(panel.getByText("agent CLIs on studio-box"))).toBe(false);
  });
}, 15000);

test("a host without provider updates is never asked for them", async () => {
  await withDesk(async (page) => {
    await page.goto(page.url() + "&legacy-host");
    await page.getByText("connected", { exact: true }).waitFor();
    const panel = await openProviders(page);
    await panel.getByText("local host cannot report providers").waitFor();
    expect(await panel.getByRole("button").count()).toBe(0);
    expect(await calls(page)).toEqual([]);
  });
}, 15000);
