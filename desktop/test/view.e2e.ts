import { afterAll, expect, test } from "bun:test";

import { chromium, type Page } from "playwright-core";

import { Pan } from "../../src/core/pan.ts";
import { serve } from "../../src/server/server.ts";
import { fakeDrivers, tempHome, testConfig } from "../../test/fake-driver.ts";
import { keyStore } from "../keyfile.ts";

const pan = new Pan({ config: testConfig(tempHome()), drivers: fakeDrivers().drivers });
const keys = keyStore(tempHome());
let daemon = serve(pan, 0, { token: "desktop-test" });
afterAll(async () => {
  await daemon.stop(true);
  await pan.dispose();
});

async function serveView() {
  const bundle = await Bun.build({
    entrypoints: [import.meta.dir + "/view.tsx"],
    target: "browser",
  });
  if (!bundle.success) throw new AggregateError(bundle.logs);
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    routes: {
      "/keys": {
        GET: async () => Response.json(await keys.read()),
        POST: async (request) => {
          try {
            return Response.json(await keys.save(await request.json()));
          } catch (error) {
            return new Response(String(error), { status: 400 });
          }
        },
      },
      "/": new Response(
        '<link rel="stylesheet" href="/style.css"><body><script type="module" src="/view.js"></script>',
        { headers: { "content-type": "text/html" } },
      ),
      "/style.css": new Response(Bun.file(import.meta.dir + "/../style.css")),
      "/view.js": new Response(bundle.outputs[0], {
        headers: { "content-type": "text/javascript" },
      }),
    },
  });
}

test("launch, resume after a disconnect and answer a prompt", async () => {
  const server = await serveView();
  const browser = await chromium.launch({ channel: "chrome" });
  try {
    const page = await browser.newPage({ viewport: { width: 1152, height: 768 } });
    page.setDefaultTimeout(4000);
    const errors: Error[] = [];
    page.on("pageerror", (error) => errors.push(error));
    const older = await pan.start({
      agents: [{ profile: "claude" }],
      text: "different folder",
      cwd: "/studio",
    });
    await launch(page, server.url);
    await controls(page);
    await restart(page);
    await page.keyboard.press("Meta+n");
    await history(page, older.sessions[0]!.id);
    await page.getByRole("complementary").getByText("title codex").click();
    await page.getByText("codex heard: plant some mint").waitFor();
    expect(await page.getByRole("textbox", { name: "message" }).inputValue()).toBe("a draft");
    await permission(page);
    expect(await page.getByText("codex heard: plant some mint").count()).toBe(1);
    await links(page);
    await longDraft(page);
    await failedSend(page);
    await checkTheme(page);
    await externalShortcuts(page);
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
    await server.stop(true);
  }
}, 25_000);

test("startup and focus can read the shortcuts file together on first launch", async () => {
  const store = keyStore(tempHome());
  const files = await Promise.all([store.read(), store.read()]);
  for (const file of files) {
    expect(JSON.parse(file.text)["settings.open"]).toBe("Cmd+,");
  }
});

async function launch(page: Page, url: URL) {
  await page.goto(url + "?offline&url=ws://127.0.0.1:" + daemon.port + "/ws");
  await page.getByText("offline", { exact: true }).waitFor();
  expect(await page.getByRole("button", { name: /pan is offline/ }).innerText()).toContain(
    "pan changed ports",
  );
  await page.getByRole("button", { name: "new session" }).click();
  await page.getByRole("button", { name: /pan is offline/ }).click();
  await page.getByText("connected", { exact: true }).waitFor();
  const create = page.getByRole("button", { name: "new session" });
  const logo = page.getByText("pan", { exact: true });
  expect((await create.boundingBox())!.width).toBeLessThan(110);
  expect(Math.abs((await create.boundingBox())!.y - (await logo.boundingBox())!.y)).toBeLessThan(
    10,
  );
  await checkLayout(page);
  await pickFolder(page);
  await page.getByText("feature/mint").waitFor({ state: "hidden" });
  await page.getByRole("textbox", { name: "message" }).fill("plant some mint");
  await page.keyboard.press("Enter");
  await page.getByText("codex heard: plant some mint").waitFor();
  await page.getByRole("textbox", { name: "message" }).fill("a draft");
  await page.keyboard.press("Control+n");
  expect(await page.getByRole("textbox", { name: "message" }).inputValue()).toBe("a draft");
}

async function controls(page: Page) {
  const modal = page.getByRole("dialog");
  await page.keyboard.press("Meta+,");
  await modal.getByRole("checkbox", { name: "prompt clock" }).uncheck();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Meta+Shift+p");
  const query = modal.getByRole("combobox");
  expect(await query.inputValue()).toBe(">");
  await query.pressSequentially("keybind");
  await query.press("Enter");
  const editor = modal.getByRole("textbox", { name: "keybindings.json" });
  await editor.fill('{"session.new":"Cmd+B"}');
  await editor.press("Meta+s");
  await modal.getByRole("alert").waitFor();
  await editor.fill('{"session.new":"Cmd+J","view.toggleSidebar":""}');
  await editor.press("Meta+s");
  await modal.waitFor({ state: "hidden" });
  await page.keyboard.press("Meta+n");
  expect(await page.getByRole("textbox", { name: "message" }).inputValue()).toBe("a draft");
  await page.keyboard.press("Meta+j");
  await page.getByRole("heading", { name: "new session" }).waitFor();
  await page.keyboard.press("Meta+p");
  await query.fill("garden");
  await query.press("Enter");
  await page.getByText("codex heard: plant some mint").waitFor();
  await page.keyboard.press("Meta+Shift+p");
  await query.press("ArrowDown");
  await query.press("Enter");
  expect(await query.inputValue()).toBe("");
  await query.press("Escape");
  await restoreShortcuts(page);
}

async function restoreShortcuts(page: Page) {
  const modal = page.getByRole("dialog");
  await page.keyboard.press("Meta+b");
  expect(await page.getByRole("complementary").isVisible()).toBe(true);
  await page.getByRole("button", { name: "settings", exact: true }).click();
  await modal.getByRole("button", { name: "keybindings", exact: true }).click();
  const editor = modal.getByRole("textbox", { name: "keybindings.json" });
  expect(JSON.parse(await editor.inputValue())["session.new"]).toBe("Cmd+J");
  await modal.getByRole("button", { name: "restore defaults" }).click();
  await modal.getByRole("button", { name: "save" }).click();
  await modal.waitFor({ state: "hidden" });
}

async function externalShortcuts(page: Page) {
  const { path } = await keys.read();
  await Bun.write(path, '{"settings.open":"Cmd+I"}');
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  const settings = page.getByRole("dialog", { name: "settings" });
  await page.waitForFunction(() =>
    document.querySelector('[aria-label="settings"]')?.getAttribute("title")?.endsWith("⌘i"),
  );
  await Bun.write(path, "{");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.getByText(/keybindings.json ·/).waitFor();
  await page.keyboard.press("Meta+i");
  await settings.getByRole("button", { name: "keybindings", exact: true }).click();
  expect(await settings.getByRole("textbox").inputValue()).toBe("{");
  await settings.getByRole("button", { name: "restore defaults" }).click();
  await settings.getByRole("button", { name: "save" }).click();
  await settings.waitFor({ state: "hidden" });
  expect(await page.getByText(/keybindings.json ·/).isVisible()).toBe(false);
}

async function pickFolder(page: Page) {
  const picker = page.getByRole("button", { name: "choose folder" });
  await picker.click();
  expect(await picker.isDisabled()).toBe(true);
  await page.evaluate(() => dispatchEvent(new Event("folder-picked")));
}

async function history(page: Page, id: string) {
  const search = page.getByRole("searchbox");
  await search.fill("garden");
  await page.keyboard.press("Meta+b");
  await page.keyboard.press("Meta+b");
  expect(await search.inputValue()).toBe("garden");
  await search.clear();
  await pan.rename({ id, name: "older session" });
  const nav = page.getByRole("navigation");
  await nav.getByText("older session").waitFor();
  expect(await nav.getByRole("button").first().innerText()).toContain("title codex");
}

async function permission(page: Page) {
  const input = page.getByRole("textbox", { name: "message" });
  await input.fill("PERMIT");
  await input.press("Enter");
  const deny = page.getByRole("button", { name: "deny", exact: true });
  await deny.waitFor();
  await input.fill("next");
  await input.press("Enter");
  expect(await input.inputValue()).toBe("next");
  await input.press("Shift+Enter");
  expect(await input.inputValue()).toBe("next\n");
  await deny.click();
  await page.getByText("codex heard: PERMIT (deny)").waitFor();
}

async function restart(page: Page) {
  const port = daemon.port!;
  await daemon.stop(true);
  await page.getByText("reconnecting").waitFor();
  daemon = serve(pan, port, { token: "desktop-test" });
  await page.getByText("connected", { exact: true }).waitFor();
  await page.getByText("codex heard: plant some mint").waitFor();
  expect(await page.getByRole("textbox", { name: "message" }).inputValue()).toBe("a draft");
}

async function checkLayout(page: Page) {
  const agent = page.getByRole("button", { name: "codex", exact: true });
  const input = page.getByRole("textbox", { name: "message" });
  const art = page.locator("canvas");
  expect((await agent.boundingBox())!.y).toBeLessThan((await art.boundingBox())!.y);
  await page.getByText("feature/mint").waitFor();
  const before = (await input.boundingBox())!;
  expect(before.y).toBeGreaterThan(page.viewportSize()!.height - 70);
  await input.fill("a long first line\nmore\nlast");
  const after = (await input.boundingBox())!;
  expect(after.y).toBeLessThan(before.y);
  expect(after.height).toBeGreaterThan(before.height);
  await page.setViewportSize({ width: 1152, height: 320 });
  const scene = (await art.boundingBox())!;
  const mascot = (await page.locator(".lake .pan").boundingBox())!;
  expect(mascot.y + mascot.height).toBeGreaterThan(scene.y + 0.75 * scene.height);
  await page.setViewportSize({ width: 1152, height: 768 });
  await input.clear();
}

async function links(page: Page) {
  const input = page.getByRole("textbox", { name: "message" });
  await input.fill("[help](https://example.org) [x](file:/a)");
  await input.press("Enter");
  await page.getByRole("button", { name: "help", exact: true }).waitFor();
  expect(await page.getByRole("button", { name: "x", exact: true }).count()).toBe(0);
}

async function longDraft(page: Page) {
  const input = page.getByRole("textbox", { name: "message" });
  await input.fill("a long message\n".repeat(36) + "last line");
  await input.press("Enter");
  await page.getByText(/codex heard: a long message/).waitFor();
  await page.getByText("idle", { exact: true }).waitFor();
  await input.fill("a long draft\n".repeat(10));
  await page.waitForFunction(() => {
    const status = document.querySelector(".messages footer")!;
    const pane = document.querySelector(".scroll")!;
    return status.getBoundingClientRect().bottom <= pane.getBoundingClientRect().bottom;
  });
}

async function failedSend(page: Page) {
  const input = page.getByRole("textbox", { name: "message" });
  await input.fill("BADSEND");
  await input.press("Enter");
  await page.getByText("send failed", { exact: false }).first().waitFor();
  expect(await input.inputValue()).toBe("BADSEND");
}

async function checkTheme(page: Page) {
  await page.getByRole("button", { name: "choose theme" }).click();
  await page.getByRole("button", { name: "moss" }).click();
  await page.setViewportSize({ width: 540, height: 620 });
  await page.reload();
  await page.getByText("feature/mint").waitFor();
  await page.keyboard.press("Meta+,");
  expect(await page.getByRole("checkbox", { name: "prompt clock" }).isChecked()).toBe(false);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "toggle sidebar" }).click();
  expect(await page.getByRole("button", { name: "choose theme" }).innerText()).toBe("moss");
  await page.keyboard.press("Escape");
  expect(await page.getByRole("complementary").isVisible()).toBe(false);
}
