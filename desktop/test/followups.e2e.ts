import { expect, test } from "bun:test";

import type { Locator } from "playwright-core";

import { CodexHost } from "../../src/providers/codex/host.ts";
import { codexDriver } from "../../src/providers/codex/index.ts";
import { fakeDrivers } from "../../test/fake-driver.ts";
import { fakeCli } from "../../test/fakes/harness.ts";
import { withDesk } from "./harness.ts";

test("the desktop edits and reorders queued messages while approval is pending", async () => {
  const { world, drivers } = fakeDrivers();
  await withDesk(async (page) => {
    const input = page.getByRole("textbox", { name: "message", exact: true });
    await input.fill("PERMIT");
    await input.press("Enter");
    await page.getByRole("button", { name: "interrupt", exact: true }).waitFor();
    const queue = page.getByRole("region", { name: "Follow-ups" });
    for (const text of ["first", "later", "remove me"]) {
      await input.fill(text);
      await input.press("Enter");
      await queue.getByText(text, { exact: true }).waitFor();
    }
    await queue.getByRole("button", { name: "Remove 3" }).click();
    await queue.getByRole("button", { name: "Move 2 up" }).click();
    await queue.locator(".queued-text").first().filter({ hasText: "later" }).waitFor();
    await queue.getByRole("button", { name: "Edit 1" }).click();
    const edit = queue.getByRole("textbox");
    expect(await edit.inputValue()).toBe("later");
    await edit.fill("FAST edited");
    await queue.getByRole("button", { name: "Save" }).click();
    await queue.getByText("FAST edited").waitFor();
    expect(world.sent.map((s) => s.text)).toEqual(["PERMIT"]);
    await page.getByRole("button", { name: "interrupt", exact: true }).click();
    await queue.getByRole("button", { name: "Resume" }).click();
    await page.getByText("codex heard: first", { exact: true }).waitFor();
    expect(world.sent.map((s) => s.text)).toEqual(["PERMIT", "FAST edited", "first"]);
    expect(await queue.count()).toBe(0);
  }, drivers);
}, 15000);

async function attachImage(box: Locator, text: string) {
  await box.fill(text);
  await box.evaluate((node, path) => {
    const data = new DataTransfer();
    data.setData("text/plain", path);
    node.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
    );
  }, `/tmp/${text}.png`);
  await box.page().getByRole("list", { name: "attachments" }).getByText(`${text}.png`).waitFor();
}

test("Steer sends images to the current Codex turn and Enter delivers images on the next", async () => {
  const cli = fakeCli("codex");
  const log = `${cli.root}/rpc`;
  const { drivers } = fakeDrivers();
  drivers.codex = codexDriver({
    codexHome: cli.root,
    host: (env) => new CodexHost({ ...env, FAKE_LOG: log }),
  });
  try {
    await withDesk(async (page) => {
      const box = page.getByRole("textbox", { name: "message", exact: true });
      await box.fill("ASK-ASYNC-ONE");
      await box.press("Enter");
      const steer = page.getByRole("button", { name: "Steer", exact: true });
      await steer.waitFor();
      await attachImage(box, "later");
      await box.press("Enter");
      await page
        .getByRole("region", { name: "Follow-ups" })
        .getByText("later", { exact: true })
        .waitFor();
      await attachImage(box, "blue");
      await steer.click();
      await page.getByText("heard: later", { exact: true }).waitFor();
      await page.getByText("steered: blue", { exact: true }).waitFor();
    }, drivers);
    const calls = (await Bun.file(log).text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter((call) => call.method === "turn/start" || call.method === "turn/steer");
    expect(calls.map((call) => call.method)).toEqual(["turn/start", "turn/steer", "turn/start"]);
    expect(calls[1].params.expectedTurnId).toBe("turn-1");
    expect(calls[1].params.input[1]).toEqual({ type: "localImage", path: "/tmp/blue.png" });
    expect(calls[2].params.input[1]).toEqual({ type: "localImage", path: "/tmp/later.png" });
  } finally {
    cli.remove();
  }
}, 15000);
