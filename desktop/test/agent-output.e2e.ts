import { expect, test } from "bun:test";

import type { Page } from "playwright-core";

import { textItem, toolItem } from "../../src/core/items.ts";
import { agyDriver } from "../../src/providers/agy/index.ts";
import { codexDriver } from "../../src/providers/codex/index.ts";
import { fakeDrivers } from "../../test/fake-driver.ts";
import { fakeCli } from "../../test/fakes/harness.ts";
import { withDesk } from "./harness.ts";

test("task-list output replaces calls with a count, keeps multipart finals, persists and restores the log", async () => {
  await withDesk(async (page) => {
    const message = page.getByRole("textbox", { name: "message", exact: true });
    const log = page.locator(".thread-history");
    await message.fill("FAST STEPS");
    await message.press("Enter");
    await log.getByText("checking files...").waitFor();
    await message.fill("/agent-output task-list");
    await message.press("Enter");
    const list = page.getByRole("list", { name: "work items" });
    await list.getByText(/2 tool calls/).waitFor();
    expect(await list.getByRole("listitem").count()).toBe(1);
    expect(await log.innerText()).not.toMatch(/checking files|running tests|app.ts/u);
    await log.getByText("codex heard: FAST STEPS").waitFor();
    await log.getByText("part two").waitFor();
    await message.fill("PERMIT more");
    await message.press("Enter");
    await page.getByRole("button", { name: "allow", exact: true }).click();
    await log.getByText("codex heard: PERMIT more (allow)").waitFor();
    await log.getByText("part two").waitFor();
    await page.reload();
    await page.getByText("connected", { exact: true }).waitFor();
    await page
      .getByRole("navigation", { name: "sessions" })
      .getByText("title codex")
      .first()
      .click();
    await list.waitFor();
    await page.keyboard.press("Meta+,");
    const output = page.getByRole("combobox", { name: "agent output mode" });
    await output.waitFor();
    expect(await output.inputValue()).toBe("task-list");
    await output.selectOption("default");
    await page.keyboard.press("Escape");
    await log.getByText("checking files...").waitFor();
    expect(await list.count()).toBe(0);
  });
}, 15000);

test("task-list output keeps live workers in place across session updates and opens their prompts", async () => {
  await withDesk(async (page, pan) => {
    const message = page.getByRole("textbox", { name: "message", exact: true });
    await message.fill("FAST parent");
    await message.press("Enter");
    await page.getByText("codex heard: FAST parent", { exact: true }).waitFor();
    const [parent] = await pan.sessions();
    await page.keyboard.press("Meta+,");
    await page.getByRole("combobox", { name: "agent output mode" }).selectOption("task-list");
    await page.keyboard.press("Escape");
    const children = [];
    for (const name of ["Review", "Build"]) {
      const {
        sessions: [child],
      } = await pan.start({
        agents: [{ profile: name === "Build" ? "agy" : "claude" }],
        cwd: parent!.cwd,
        text: "FAST job",
        parentId: parent!.id,
      });
      await pan.rename({ id: child!.id, name });
      children.push(child!.id);
      await page.getByRole("list", { name: "work items" }).getByText(new RegExp(name)).waitFor();
    }
    const list = page.getByRole("list", { name: "work items" });
    const rows = list.getByRole("button");
    await rows.filter({ hasText: "Build" }).waitFor();
    const before = await rows.allInnerTexts();
    expect(before).toHaveLength(2);
    expect(before[0]).toContain("Review");
    await pan.send({ ids: [children[0]!], text: "PERMIT build" });
    const review = rows.filter({ hasText: "Review" });
    await review.getByText(/waiting: Bash/).waitFor();
    expect((await rows.allInnerTexts()).findIndex((t) => t.includes("Review"))).toBe(
      before.findIndex((t) => t.includes("Review")),
    );
    await review.click();
    await page.getByRole("button", { name: "deny", exact: true }).click();
    await page.locator(".thread-history").getByText("claude heard: PERMIT build (deny)").waitFor();
  });
}, 15000);

test.each(["agy", "codex"] as const)(
  "task-list output renders %s plan snapshots after reconnect",
  async (provider) => {
    const cli = fakeCli(provider);
    const driver = provider === "agy" ? agyDriver() : codexDriver();
    const { drivers } = fakeDrivers();
    drivers[provider].open = driver.open.bind(driver);
    try {
      await withDesk(async (page, _pan, restart) => {
        const message = page.getByRole("textbox", { name: "message", exact: true });
        await message.fill("/agent-output task-list");
        await message.press("Enter");
        await message.fill(`/new ${provider} PLAN`);
        await message.press("Enter");
        const log = page.locator(".thread-history");
        await log.getByText("heard: PLAN", { exact: true }).waitFor();
        const list = page.getByRole("list", { name: "work items" });
        await list.getByText("Verify", { exact: true }).waitFor();
        await restart();
        await page.getByText("connected", { exact: true }).waitFor();
        await list.getByText("Design", { exact: true }).waitFor();
        expect(await list.getByRole("listitem").allInnerTexts()).toEqual(
          [/done\s*Design/u, /done\s*Verify/u].map((r) => expect.stringMatching(r)),
        );
        expect(await log.innerText()).not.toContain("just commentary");
        await message.fill("PERMIT");
        await message.press("Enter");
        await page.getByRole("button", { name: "allow", exact: true }).waitFor();
        await list.getByText("running", { exact: true }).waitFor();
        expect(await list.getByRole("listitem").count()).toBe(1);
      }, drivers);
    } finally {
      await driver.dispose();
      cli.remove();
    }
  },
  15000,
);

async function pausedAgentLog(page: Page) {
  const message = page.getByRole("textbox", { name: "message", exact: true });
  const log = page.locator(".thread-history");
  await message.fill("/agent-output task-list");
  await message.press("Enter");
  await message.fill("FAST initial request\n\n" + "more detail\n\n".repeat(75));
  await message.press("Enter");
  await log
    .locator("article.assistant")
    .getByText(/codex heard/)
    .waitFor();
  await page.locator(".thread-scroll").evaluate((node) => {
    node.scrollTop = 0;
  });
  const jump = page.getByRole("button", { name: "jump to latest" });
  await jump.getByText("latest", { exact: true }).waitFor();
  return { log, message, jump };
}

test("task-list output replaces the last reply and alerts only for visible output", async () => {
  const { world, drivers } = fakeDrivers();
  await withDesk(async (page) => {
    const { log, message, jump } = await pausedAgentLog(page);
    const [sink] = world.sinks.values();
    sink!({ type: "item", item: textItem("user", "[pan] worker update:\n\nworking") });
    sink!({ type: "turn", phase: "started", error: null });
    const list = page.getByRole("list", { name: "work items" });
    await list.getByText("running", { exact: true }).waitFor();
    expect(await jump.innerText()).toContain("latest");
    for (const id of ["1", "2"]) {
      const item = toolItem({
        id,
        name: "grep",
        action: "search",
        input: "needle",
        status: "failed",
        output: "no matches",
      });
      sink!({ type: "item", item });
    }
    await list.getByText("2 tool calls · 2 failed").waitFor();
    expect(await log.innerText()).not.toContain("no matches");
    expect(await log.innerText()).toContain("codex heard");
    expect(await jump.innerText()).toContain("latest");
    sink!({ type: "item", item: textItem("assistant", "Replacement reply") });
    sink!({ type: "turn", phase: "ended", error: null });
    await jump.getByText("new output").waitFor();
    await log.getByText("Replacement reply").waitFor();
    expect(await log.locator("article.assistant").count()).toBe(1);
    expect(await log.innerText()).not.toMatch(/codex heard|worker update/u);
    await jump.click();
    await message.fill("/agent-output default");
    await message.press("Enter");
    await log.getByText(/codex heard/).waitFor();
    await log.getByText(/worker update/).waitFor();
  }, drivers);
}, 15000);

async function cycleOutput(page: Page, mode: string) {
  const message = page.getByRole("textbox", { name: "message", exact: true });
  await message.fill("/agent-output");
  await message.press("Enter");
  await page.getByText(`agent output mode · ${mode}`, { exact: true }).waitFor();
}

test("agent output cycles and compact requests concise replies with the full transcript", async () => {
  const { world, drivers } = fakeDrivers();
  await withDesk(async (page) => {
    const message = page.getByRole("textbox", { name: "message", exact: true });
    const log = page.locator(".thread-history");
    await message.fill("FAST start");
    await message.press("Enter");
    await log.getByText("codex heard: FAST start").waitFor();
    await cycleOutput(page, "compact");
    await message.fill("FAST STEPS please review the parser and its regression tests");
    await message.press("Enter");
    await log.getByText("part two").waitFor();
    expect(world.sent.at(-1)?.text).toContain("ISO 24495-1:2023");
    expect(await log.innerText()).not.toMatch(/24495|pan-bridge/u);
    await log.getByText("checking files...").waitFor();
    await page.keyboard.press("Meta+,");
    const mode = page.getByRole("combobox", { name: "agent output mode" });
    expect(await mode.inputValue()).toBe("compact");
    await page.keyboard.press("Escape");
    await cycleOutput(page, "task-list");
    const list = page.getByRole("list", { name: "work items" });
    await list.waitFor();
    expect(await log.innerText()).not.toContain("checking files...");
    await cycleOutput(page, "default");
    await log.getByText("checking files...").waitFor();
    expect(await list.count()).toBe(0);
    await message.fill("FAST explain the changes to the parser in more detail");
    await message.press("Enter");
    await log.getByText(/codex heard: FAST explain/).waitFor();
    expect(world.sent.at(-1)?.text).toContain("Stop applying");
    expect(await log.innerText()).not.toContain("Stop applying");
  }, drivers);
}, 15000);

test("task-list keeps new steps above workers and retains duplicate rows when an earlier step disappears", async () => {
  const { world, drivers } = fakeDrivers();
  await withDesk(async (page, pan) => {
    const message = page.getByRole("textbox", { name: "message", exact: true });
    await message.fill("FAST parent");
    await message.press("Enter");
    await page.getByText("codex heard: FAST parent", { exact: true }).waitFor();
    await cycleOutput(page, "compact");
    await cycleOutput(page, "task-list");
    const [parent] = await pan.sessions();
    const sink = world.sinks.get(parent!.id)!;
    const steps = ["Prepare", "Verify", "Verify"].map((title) => ({
      title,
      status: "pending" as const,
    }));
    sink({ type: "plan", steps });
    const rows = page.getByRole("list", { name: "work items" }).getByRole("listitem");
    await rows.nth(2).waitFor();
    const second = await rows.nth(2).elementHandle();
    await pan.start({
      agents: [{ profile: "claude" }],
      cwd: parent!.cwd,
      parentId: parent!.id,
      text: "FAST worker",
    });
    await rows.getByRole("button").waitFor();
    sink({ type: "plan", steps: [...steps, { title: "Release", status: "pending" }] });
    await rows.getByText("Release", { exact: true }).waitFor();
    expect(await rows.last().getByRole("button").count()).toBe(1);
    sink({ type: "plan", steps: steps.slice(1) });
    await rows.getByText("Prepare", { exact: true }).waitFor({ state: "detached" });
    expect(
      await second!.evaluate((el) => el.isConnected && el.parentElement?.children[1] === el),
    ).toBe(true);
  }, drivers);
}, 15000);

test("task-list does not publish an interim answer when the user steers a live turn", async () => {
  const { world, drivers } = fakeDrivers();
  await withDesk(async (page) => {
    const message = page.getByRole("textbox", { name: "message", exact: true });
    await message.fill("FAST initial");
    await message.press("Enter");
    const log = page.locator(".thread-history");
    await log.getByText("codex heard: FAST initial").waitFor();
    await cycleOutput(page, "compact");
    await cycleOutput(page, "task-list");
    const [sink] = world.sinks.values();
    sink!({ type: "item", item: textItem("user", "Find the cause") });
    sink!({ type: "turn", phase: "started", error: null });
    sink!({ type: "item", item: textItem("assistant", "Let me check first") });
    sink!({ type: "item", item: textItem("user", "Check the parser") });
    sink!({ type: "item", item: textItem("assistant", "Fixed parser") });
    sink!({ type: "turn", phase: "ended", error: null });
    await log.getByText("Fixed parser").waitFor();
    expect(await log.innerText()).toContain("Check the parser");
    expect(await log.innerText()).toContain("codex heard: FAST initial");
    expect(await log.innerText()).not.toContain("Let me check first");
  }, drivers);
}, 15000);
