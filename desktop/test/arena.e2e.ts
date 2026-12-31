import { expect, test } from "bun:test";

import type { Page } from "playwright-core";

import { arenaRepo, git } from "../../test/arena-fixture.ts";
import { fakeDrivers } from "../../test/fake-driver.ts";
import { until } from "../../test/fakes/harness.ts";
import { withDesk } from "./harness.ts";

test("arena toolbar follows the switch and reopens blind results before a pick", async () => {
  await withDesk(async (page, pan) => {
    const button = page.getByRole("button", { name: "arena", exact: true });
    expect(await button.count()).toBe(0);
    await pan.settings({ "experimental.arena": true });
    const cwd = await arenaRepo();
    await button.click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("folder").fill(cwd);
    await dialog.getByLabel("prompt").fill("FAST compare");
    await dialog.getByLabel("model 1").fill("fake-opus");
    await dialog.getByLabel("model 2").fill("fake-haiku");
    await dialog.getByRole("button", { name: "start arena" }).click();
    await dialog.getByText("FAST compare", { exact: true }).first().waitFor();
    expect(await dialog.innerText()).not.toContain("fake-");
    await page.keyboard.press("Escape");
    await page.reload();
    await button.click();
    expect(await page.locator("aside [data-id]").count()).toBe(0);
    await dialog.getByRole("button", { name: "pick A" }).click();
    await dialog
      .getByText(/fake-opus/)
      .first()
      .waitFor();
    await dialog
      .getByText(/fake-haiku/)
      .first()
      .waitFor();
    const winning = await dialog.locator("section").first().innerText();
    const id = winning.match(/(?:claude|codex):[a-f0-9-]+/u)?.[0];
    expect(id).toBeDefined();
    await dialog.getByRole("button", { name: "open winner" }).click();
    await page.getByLabel("copy session ID " + id).waitFor();
    await pan.settings({ "experimental.arena": false });
    await button.waitFor({ state: "detached" });
  });
}, 15000);

async function enter(page: Page, command: string) {
  const box = page.getByRole("textbox", { name: "message", exact: true });
  await box.fill(command);
  await box.press("Enter");
}

test("arena slash commands open, start, list, target a run by ID, pick and stop", async () => {
  await withDesk(async (page, pan) => {
    await pan.settings({ "experimental.arena": true });
    const cwd = await arenaRepo();
    await enter(page, "/cd " + cwd);
    await page.getByText("folder " + cwd, { exact: true }).waitFor();
    const dialog = page.getByRole("dialog", { name: "blind agent arena" });
    await enter(page, "/arena");
    await dialog.getByRole("button", { name: "start arena" }).waitFor();
    await page.keyboard.press("Escape");
    await enter(page, "/arena claude/fake-opus@high,codex FAST first");
    await dialog.getByText("FAST first", { exact: true }).waitFor();
    expect(await dialog.innerText()).not.toContain("fake-opus");
    const [first] = await pan.arenas();
    await page.keyboard.press("Escape");
    const second = await pan.arena({
      action: "start",
      cwd,
      agents: [{ profile: "claude" }, { profile: "codex" }],
      prompt: "FAST second",
    });
    await enter(page, "/arena list");
    await dialog.getByTitle("FAST second").waitFor();
    await page.keyboard.press("Escape");
    await enter(page, "/arena " + first!.id);
    await dialog.getByText("FAST first", { exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await enter(page, "/arena pick B");
    await dialog.getByRole("button", { name: "open winner" }).waitFor();
    expect(await dialog.innerText()).toContain("fake-opus · high");
    expect((await pan.arena({ action: "read", id: first!.id })).winner).toBe("B");
    await page.keyboard.press("Escape");
    await enter(page, "/arena");
    await dialog.getByText("FAST second", { exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await enter(page, "/arena stop");
    await dialog.getByText("no winner", { exact: true }).waitFor();
    expect((await pan.arena({ action: "read", id: second.id })).revealed).toBe(true);
  });
}, 15000);

test("arena polling keeps Stop usable, retries after a disconnect and preserves the patch", async () => {
  const { world, drivers } = fakeDrivers();
  await withDesk(async (page, pan) => {
    const cwd = await arenaRepo();
    await pan.settings({ "experimental.arena": true });
    pan.config.worktreeCleanup.release = true;
    const arena = pan.arena.bind(pan);
    let reads = 0;
    let hold = true;
    pan.arena = async (req) => {
      if (req.action === "read" && ++reads === 1) {
        while (hold) await Bun.sleep(5);
        throw new Error("temporary disconnect");
      }
      return arena(req);
    };
    await page.getByRole("button", { name: "arena", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("folder").fill(cwd);
    await dialog.getByLabel("prompt").fill("SLOW compare");
    await dialog.getByRole("button", { name: "start arena" }).click();
    const stop = dialog.getByRole("button", { name: "stop and reveal" });
    try {
      await until(() => reads === 1);
      expect(await stop.isEnabled()).toBe(true);
    } finally {
      hold = false;
    }
    const [dirty, locked] = world.opened;
    await Bun.write(dirty!.cwd + "/review-me", "preserved patch");
    git(cwd, "worktree", "lock", locked!.cwd);
    await dialog.getByText("A · idle").waitFor();
    await dialog.getByText("+preserved patch", { exact: true }).waitFor();
    const [send] = world.sinks.values();
    send!({ type: "turn", phase: "started", error: null });
    await dialog.getByText(/· running/).waitFor();
    expect(await dialog.innerText()).toContain("+preserved patch");
    await stop.click();
    await dialog.getByText("no winner", { exact: true }).waitFor();
    expect(await dialog.getByRole("alert").innerText()).toContain(locked!.cwd);
  }, drivers);
}, 15000);
