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

async function holdCalls(page: Page) {
  await page.evaluate(() => {
    window.providers.manual = true;
  });
}

async function held(page: Page, count: number) {
  await page.waitForFunction((n) => window.providers.held.length === n, count);
}

async function settle(page: Page, index: number, error = "") {
  await page.evaluate(([at, reason]) => window.providers.held[at]!.settle(reason), [
    index,
    error,
  ] as const);
}

async function reconnect(page: Page, restart: () => Promise<void>) {
  const head = page.getByRole("region", { name: "providers" }).locator(".providers-head");
  await restart();
  await head.getByText("· reconnecting").waitFor();
  await head.getByText("· reconnecting").waitFor({ state: "hidden" });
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
    await holdCalls(page);
    const panel = await openProviders(page);
    await panel.getByText("loading…").waitFor();
    await panel.getByText("agent CLIs on local").waitFor();
    await held(page, 1);
    await settle(page, 0);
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
    await own.getByText("opus · fake-opus-1", { exact: true }).waitFor();
    expect(await own.getByRole("listitem").nth(1).innerText()).toBe("fake-haiku-1\nhaiku");
    const long = "claude-sonnet-5-5-20261222-extended-context-preview";
    expect(await own.getByRole("listitem").nth(2).innerText()).toBe(`sonnet\n${long}`);
    const gateway = claude.getByRole("list", { name: "gateway models" });
    expect(await gateway.getByRole("listitem").count()).toBe(8);
    await claude.getByRole("button", { name: "show all 120 gateway models" }).press("Enter");
    expect(await gateway.getByRole("listitem").count()).toBe(120);
    await claude.getByRole("button", { name: "show fewer gateway models" }).waitFor();
    await expectTabsFit(page);
    await page.setViewportSize({ width: 420, height: 520 });
    await expectTabsFit(page);
    expect(await overflows(panel)).toBe(false);
    for (const item of await own.getByRole("listitem").all()) {
      expect(await overflows(item)).toBe(false);
    }
    const filter = panel.getByRole("searchbox", { name: "filter models" });
    await filter.fill("fake-opus-1");
    expect(await own.getByRole("listitem").allInnerTexts()).toEqual([
      "Fake Opus\nopus · fake-opus-1",
    ]);
    await claude.getByText("1 / 3").waitFor();
    await filter.fill("model-12");
    expect(await gateway.getByRole("listitem").allInnerTexts()).toEqual([
      "gateway-model-12",
      "gateway-model-120",
    ]);
    await claude.getByText("2 / 120").waitFor();
    expect(await own.getByRole("listitem").count()).toBe(0);
    expect(await calls(page)).toEqual(["status"]);
  });
}, 15000);

async function startClaudeUpdateTwice(page: Page) {
  await page.getByRole("button", { name: "providers", exact: true }).focus();
  const stops = [
    "experimental",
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
}

test("update runs once per press and reports only the version change it observed", async () => {
  await withDesk(async (page) => {
    const panel = await openProviders(page);
    const claude = panel.getByRole("group", { name: "claude" });
    const update = claude.getByRole("button", { name: "update claude on local" });
    await update.waitFor();
    await holdCalls(page);
    await startClaudeUpdateTwice(page);
    await claude.getByText("updating…").waitFor();
    await update.evaluate((button: HTMLButtonElement) => button.click());
    expect(await update.isDisabled()).toBe(true);
    expect(await panel.getByRole("button", { name: "update codex on local" }).isDisabled()).toBe(
      true,
    );
    expect(await panel.getByRole("button", { name: "refresh" }).isDisabled()).toBe(true);
    await held(page, 1);
    await page.evaluate(() => {
      window.providers.manual = false;
    });
    await settle(page, 0);
    await claude.getByRole("status").getByText("2.1.0 → 2.2.0").waitFor();
    await claude.getByText("2.2.0", { exact: true }).waitFor();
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

test("an update keeps running and reports back across tab switches and closing settings", async () => {
  await withDesk(async (page) => {
    let panel = await openProviders(page);
    const dialog = page.getByRole("dialog", { name: "settings" });
    const update = panel.getByRole("button", { name: "update claude on local" });
    await update.waitFor();
    await holdCalls(page);
    await update.click();
    await held(page, 1);
    await dialog.getByRole("button", { name: "host", exact: true }).click();
    await dialog.getByRole("button", { name: "providers", exact: true }).click();
    await panel.getByRole("group", { name: "claude" }).getByText("updating…").waitFor();
    expect(await update.isDisabled()).toBe(true);
    expect(await panel.getByRole("button", { name: "update codex on local" }).isDisabled()).toBe(
      true,
    );
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    panel = await openProviders(page);
    await panel.getByText("updating…").waitFor();
    expect(await calls(page)).toEqual(["status", "update claude"]);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await settle(page, 0);
    await held(page, 2);
    panel = await openProviders(page);
    const claude = panel.getByRole("group", { name: "claude" });
    await claude.getByRole("status").getByText("2.1.0 → 2.2.0").waitFor();
    await claude.getByText("2.2.0", { exact: true }).waitFor();
    await held(page, 3);
    await settle(page, 1);
    await settle(page, 2);
    await panel.getByRole("button", { name: "refresh" }).and(page.locator(":enabled")).waitFor();
    await claude.getByRole("status").getByText("2.1.0 → 2.2.0").waitFor();
    expect((await calls(page)).filter((call) => call.startsWith("update"))).toEqual([
      "update claude",
    ]);

    await panel.getByRole("button", { name: "update codex on local" }).click();
    await held(page, 4);
    await page.keyboard.press("Escape");
    await settle(page, 3, "codex update failed (exit 1)");
    panel = await openProviders(page);
    const codex = panel.getByRole("group", { name: "codex" });
    await codex.getByRole("alert").getByText("codex update failed (exit 1)").waitFor();
    await held(page, 5);
    await settle(page, 4);
    await panel.getByRole("button", { name: "refresh" }).and(page.locator(":enabled")).waitFor();
    await codex.getByRole("alert").getByText("codex update failed (exit 1)").waitFor();
    await panel.getByRole("button", { name: "update codex on local" }).focus();
    expect(await focused(page)).toBe("update codex on local");
  });
}, 15000);

test("an update spanning a reconnect keeps its error, is not retried and blocks automatic reads", async () => {
  await withDesk(async (page, _pan, restart) => {
    const panel = await openProviders(page);
    const claude = panel.getByRole("group", { name: "claude" });
    const update = claude.getByRole("button", { name: "update claude on local" });
    await update.waitFor();
    await holdCalls(page);
    await update.click();
    await held(page, 1);
    await reconnect(page, restart);
    await claude.getByText("updating…").waitFor();
    expect(await panel.getByRole("button", { name: "refresh" }).isDisabled()).toBe(true);
    expect(await calls(page)).toEqual(["status", "update claude"]);
    await page.evaluate(() => {
      window.providers.statuses.find((status) => status.provider === "claude")!.version = "2.2.0";
    });
    await settle(page, 0, "delivery unknown: pan connection closed before reply");
    await claude
      .getByRole("alert")
      .getByText(/delivery unknown/u)
      .waitFor();
    await held(page, 2);
    expect(await calls(page)).toEqual(["status", "update claude", "status"]);
    await settle(page, 1);
    await claude.getByText("2.2.0", { exact: true }).waitFor();
    await claude
      .getByRole("alert")
      .getByText(/delivery unknown/u)
      .waitFor();
    expect(await update.isDisabled()).toBe(false);

    await reconnect(page, restart);
    await held(page, 3);
    await settle(page, 2, "connection lost");
    await panel.getByRole("alert").getByText("connection lost").waitFor();
    await claude
      .getByRole("alert")
      .getByText(/delivery unknown/u)
      .waitFor();
    expect((await calls(page)).filter((call) => call.startsWith("update"))).toEqual([
      "update claude",
    ]);
  });
}, 15000);

test("a read from before a reconnect never replaces a newer one", async () => {
  await withDesk(async (page, _pan, restart) => {
    await holdCalls(page);
    const panel = await openProviders(page);
    await held(page, 1);
    await page.evaluate(() => {
      window.providers.statuses.find((status) => status.provider === "claude")!.version = "2.3.0";
    });
    await reconnect(page, restart);
    await held(page, 2);
    const refresh = panel.getByRole("button", { name: "refresh" });
    expect(await refresh.isDisabled()).toBe(true);
    await settle(page, 1);
    const claude = panel.getByRole("group", { name: "claude" });
    await claude.getByText("2.3.0", { exact: true }).waitFor();
    expect(await refresh.isDisabled()).toBe(false);
    await settle(page, 0);
    await page.evaluate(async () => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(await claude.getByText("2.3.0", { exact: true }).isVisible()).toBe(true);
    expect(await panel.getByRole("alert").count()).toBe(0);
  });
}, 15000);

test("a read queued behind a failing update does not call providerStatus while disconnected", async () => {
  await withDesk(async (page, _pan, restart) => {
    const panel = await openProviders(page);
    const claude = panel.getByRole("group", { name: "claude" });
    await claude.getByRole("button", { name: "update claude on local" }).waitFor();
    await holdCalls(page);
    await claude.getByRole("button", { name: "update claude on local" }).click();
    await held(page, 1);

    await page.keyboard.press("Escape");
    await openProviders(page);
    await restart();
    const head = panel.locator(".providers-head");
    await head.getByText("· reconnecting").waitFor();
    await settle(page, 0, "delivery unknown");
    await claude
      .getByRole("alert")
      .getByText(/delivery unknown/u)
      .waitFor();
    expect(await calls(page)).toEqual(["status", "update claude"]);

    await head.getByText("· reconnecting").waitFor({ state: "hidden" });
    await held(page, 2);
    expect(await calls(page)).toEqual(["status", "update claude", "status"]);
    await settle(page, 1);
  });
}, 15000);
