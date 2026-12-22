import { expect, test } from "bun:test";

import type { Page } from "playwright-core";

import type { OrchestrateRequest } from "../../src/types.ts";
import { tempHome } from "../../test/fake-driver.ts";
import { withDesk } from "./harness.ts";

async function enter(page: Page, command: string) {
  const input = page.getByRole("textbox", { name: "message", exact: true });
  await input.fill(command);
  await input.press("Enter");
}

test("ask several agents, discard one reply, keep another and open a default answer", async () => {
  await withDesk(async (page, pan) => {
    await enter(page, "/ask claude,codex **mint**");
    const results = page.getByRole("region", { name: "workflow results" });
    await results.getByText("claude heard:", { exact: false }).waitFor();
    await results.getByText("codex heard:", { exact: false }).waitFor();
    expect(await pan.sessions()).toHaveLength(0);
    await results.getByRole("group", { name: "ask · claude" }).getByText("discard").click();
    await results.getByRole("group", { name: "ask · codex" }).getByText("keep").click();
    await results.waitFor({ state: "hidden" });
    expect((await pan.sessions()).map((s) => s.profile)).toEqual(["codex"]);
    await page.getByRole("heading", { name: "new session" }).waitFor();
    const ask = pan.ask.bind(pan);
    pan.ask = async (input) => ask({ ...input, text: `${input.text} ${input.images?.join(",")}` });
    await page.getByRole("textbox", { name: "message", exact: true }).fill("/ask winter greens");
    await page.getByLabel("attach image").setInputFiles({
      name: "mint.png",
      mimeType: "image/png",
      buffer: Buffer.from([137, 80, 78, 71]),
    });
    await page.getByRole("list", { name: "attachments" }).waitFor();
    await page.getByRole("textbox", { name: "message", exact: true }).press("Enter");
    await page.getByRole("list", { name: "attachments" }).waitFor({ state: "hidden" });
    await results.getByText("open", { exact: true }).click();
    await results.waitFor({ state: "hidden" });
    await page
      .getByText("codex heard: winter greens /tmp/mint.png", { exact: true })
      .first()
      .waitFor();
  });
}, 15000);

test("consult delivers replies to the source, then handoff selects the sibling", async () => {
  await withDesk(async (page, pan) => {
    await enter(page, "garden plan");
    await page.getByText("codex heard: garden plan").waitFor();
    await enter(page, "/consult agy,claude frost?");
    await page.getByText(/2\/2 peers answered/).waitFor();
    await page
      .getByText(/Opinions from other agents on: frost/)
      .first()
      .waitFor();
    await enter(page, "/handoff claude build the beds");
    await page.getByRole("heading", { name: "title claude" }).waitFor();
    const sessions = await pan.sessions();
    expect(sessions.find((s) => s.profile === "claude")?.parentId).toBeNull();
    await page
      .getByText(/Your task now: build the beds/)
      .first()
      .waitFor();
  });
}, 15000);

test("launch a coordinator from workflows and inspect mixed image results", async () => {
  await withDesk(async (page, pan) => {
    pan.img = async ({ prompt }) => [
      { model: "fake", path: `/studio/${prompt}.png`, error: null },
      { model: "other", path: null, error: "out of credits" },
    ];
    await page.getByRole("button", { name: "workflows", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "panchestrator" }).click();
    await dialog.getByLabel("max agents").fill("2");
    await dialog.getByLabel("permissions").selectOption("auto");
    await dialog.getByRole("textbox", { name: "task" }).fill("plan the orchard");
    await dialog.getByRole("button", { name: "launch" }).click();
    await page.getByRole("heading", { level: 1, name: "plan the orchard" }).waitFor();
    const [parent] = await pan.sessions();
    expect(parent).toMatchObject({ cwd: "/studio", permissions: "auto", orchestrator: true });
    await pan.start({
      agents: [{ profile: "codex" }],
      parentId: parent!.id,
      text: "FAST seed",
      cwd: "/studio",
      worktree: "none",
    });
    const sidebar = page.getByRole("navigation");
    await sidebar.getByRole("button", { name: "show 1 sub-session" }).waitFor();
    expect(await sidebar.getByText("title codex").count()).toBe(0);
    await page.keyboard.press("Alt+Minus");
    await sidebar.getByText("title codex").waitFor();
    await enter(page, "/img apples");
    const results = page.getByRole("region", { name: "workflow results" });
    await results.getByText("/studio/apples.png").waitFor();
    await results.getByText(/out of credits/).waitFor();
    expect(await results.getByRole("button", { name: "reveal" }).isVisible()).toBe(true);
  });
}, 15000);

test("panchestrator picks its coordinator, allowed profiles and agent count", async () => {
  await withDesk(async (page, pan) => {
    const requests: OrchestrateRequest[] = [];
    const orchestrate = pan.orchestrate.bind(pan);
    pan.orchestrate = async (request, onOpening) => {
      requests.push(request);
      return orchestrate(request, onOpening);
    };
    await page.getByRole("button", { name: "workflows", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "panchestrator" }).click();
    const coordinator = dialog.getByRole("group", { name: "panchestrator" });
    const allowed = dialog.getByRole("group", { name: "allowed profiles" });
    expect(await coordinator.getByLabel("claude").isChecked()).toBe(true);
    for (const id of ["claude", "codex", "agy", "work"]) {
      expect(await allowed.getByLabel(id).isChecked()).toBe(true);
    }
    await coordinator.getByLabel("codex").check();
    await allowed.getByLabel("agy").uncheck();
    const count = dialog.getByLabel("max agents");
    const more = dialog.getByRole("button", { name: "+", exact: true });
    const fewer = dialog.getByRole("button", { name: "-", exact: true });
    await more.click();
    expect(await count.inputValue()).toBe("5");
    await fewer.click();
    expect(await count.inputValue()).toBe("4");
    await count.fill("1");
    await fewer.click();
    expect(await count.inputValue()).toBe("1");
    await more.click();
    await dialog.getByLabel("permissions").selectOption("auto");
    for (const id of ["claude", "codex", "work"]) {
      await allowed.getByLabel(id).uncheck();
    }
    await dialog.getByRole("textbox", { name: "task" }).fill("prune the hedges");
    await dialog.getByRole("button", { name: "launch" }).click();
    await dialog.getByText("select an allowed profile").waitFor();
    expect(requests).toHaveLength(0);
    await allowed.getByLabel("claude").check();
    await allowed.getByLabel("work").check();
    await dialog.getByRole("button", { name: "launch" }).click();
    await page.getByRole("heading", { level: 1, name: "prune the hedges" }).waitFor();
    expect(requests).toMatchObject([
      { profile: "codex", allowedProfiles: ["claude", "work"], maxAgents: 2, permissions: "auto" },
    ]);
  });
}, 15000);

test("panchestrator pre-checks the configured allowed profiles", async () => {
  await withDesk(async (page, pan) => {
    pan.config.panchestrator.allowedProfiles = ["codex", "work"];
    await page.reload();
    await page.getByText("connected", { exact: true }).waitFor();
    await page.getByRole("button", { name: "workflows", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "panchestrator" }).click();
    const allowed = dialog.getByRole("group", { name: "allowed profiles" });
    const checked = await Promise.all(
      ["claude", "codex", "agy", "work"].map(async (id) => allowed.getByLabel(id).isChecked()),
    );
    expect(checked).toEqual([false, true, false, true]);
  });
}, 15000);

test("shell streams from the selected folder, cancels and shows failed output", async () => {
  await withDesk(async (page, pan) => {
    const cwd = tempHome();
    await pan.start({ agents: [{ profile: "claude" }], cwd, text: "FAST" });
    await page.getByRole("navigation").getByText("title claude").click();
    await page.getByText("claude heard: FAST").first().waitFor();
    await enter(page, "!pwd; sleep 8");
    const results = page.getByRole("region", { name: "workflow results" });
    await results.locator("pre").filter({ hasText: cwd }).waitFor();
    await page.keyboard.press("Meta+f");
    const search = page.getByRole("searchbox", { name: "find in transcript" });
    await search.waitFor();
    await search.press("Escape");
    await search.waitFor({ state: "hidden" });
    await page.getByLabel("more actions").click();
    await page.keyboard.press("Escape");
    await enter(page, "!echo second");
    await page.getByText(/shell already running/).waitFor();
    expect(await page.getByRole("textbox", { name: "message" }).inputValue()).toBe("!echo second");
    await results.getByRole("button", { name: "cancel" }).click();
    await results.getByText("cancelled", { exact: true }).waitFor();
    await results.getByRole("button", { name: "dismiss" }).click();
    await enter(page, "!printf broken >&2; exit 7");
    await results.getByText("exit 7", { exact: true }).waitFor();
    await results.getByText("broken", { exact: true }).waitFor();
    await results.getByRole("button", { name: "expand output" }).click();
    const expanded = page.getByRole("dialog", { name: "shell output" });
    await expanded.getByText("broken", { exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await expanded.waitFor({ state: "hidden" });
  });
}, 15000);

test("a late handoff can be opened without replacing a newer selection", async () => {
  await withDesk(async (page, pan) => {
    await enter(page, "FAST trees");
    await page.getByText("codex heard: FAST trees").first().waitFor();
    const handoff = pan.handoff.bind(pan);
    const home = page.getByRole("heading", { name: "new session" });
    pan.handoff = async (request) => {
      await home.waitFor();
      return handoff(request);
    };
    await enter(page, "/handoff claude");
    const results = page.getByRole("region", { name: "workflow results" });
    await results.getByText("running…").waitFor();
    await page.keyboard.press("Meta+n");
    await results.getByText("open", { exact: true }).waitFor();
    expect(await home.isVisible()).toBe(true);
    await results.getByText("open", { exact: true }).click();
    await page.getByRole("heading", { name: "title claude" }).waitFor();
  });
}, 15000);

test("opening a kept answer from the archived view reveals it in the session list", async () => {
  await withDesk(async (page) => {
    await page.getByRole("button", { name: "archived", exact: true }).click();
    await enter(page, "/ask codex mint");
    const results = page.getByRole("region", { name: "workflow results" });
    await results.getByText("open", { exact: true }).click();
    await page.getByText("codex heard: mint", { exact: true }).waitFor();
    await page.locator('aside .row[aria-current="true"]').waitFor();
  });
}, 15000);

test("keyboard chooser preserves the draft and keeps a failed discard available", async () => {
  await withDesk(async (page, pan) => {
    const input = page.getByRole("textbox", { name: "message", exact: true });
    await input.fill("a draft");
    await page.keyboard.press("Meta+k");
    const dialog = page.getByRole("dialog");
    expect(await dialog.getByRole("button", { name: "handoff" }).isDisabled()).toBe(true);
    await dialog.getByRole("button", { name: "ask agents" }).click();
    await dialog.getByLabel("claude").check();
    await dialog.getByLabel("question").fill("**mint**");
    await dialog.getByLabel("question").press("Enter");
    const results = page.getByRole("region", { name: "workflow results" });
    await results.getByText("claude heard:", { exact: false }).waitFor();
    const discard = pan.discard.bind(pan);
    pan.discard = async () => {
      throw new Error("session busy");
    };
    await results.getByText("discard").click();
    await page.getByText("session busy", { exact: false }).first().waitFor();
    pan.discard = discard;
    await results.getByText("discard").click();
    await results.waitFor({ state: "hidden" });
    expect(await input.inputValue()).toBe("a draft");
  });
}, 15000);

test("workflow replies use the transcript line height and weight", async () => {
  await withDesk(async (page) => {
    await page.keyboard.press("Meta+,");
    await page.getByLabel("transcript font size").selectOption("20");
    await page.getByLabel("transcript line height").selectOption("1.8");
    await page.getByLabel("transcript weight").selectOption("600");
    await page.keyboard.press("Escape");
    await enter(page, "/ask spring");
    const reply = page
      .getByRole("region", { name: "workflow results" })
      .getByText("codex heard: spring");
    expect(
      await reply.evaluate((node) => {
        const style = getComputedStyle(node);
        return [style.lineHeight, style.fontWeight];
      }),
    ).toEqual(["36px", "600"]);
  });
}, 15000);

test("orchestrator handoff dialog offers worker transfer mode and passes workers to host", async () => {
  await withDesk(async (page, pan) => {
    const orch = await pan.orchestrate({ cwd: "/studio", text: "FAST coordinate garden" });
    await page.getByRole("navigation").getByText("FAST coordinate garden").click();
    await page.getByRole("heading", { level: 1, name: "FAST coordinate garden" }).waitFor();

    const requests: Parameters<typeof pan.handoff>[0][] = [];
    const handoff = pan.handoff.bind(pan);
    pan.handoff = async (request) => {
      requests.push(request);
      return handoff(request);
    };

    await page.getByRole("button", { name: "workflows", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "handoff" }).click();
    const workers = dialog.getByLabel("workers");
    expect(await workers.inputValue()).toBe("same-profile");
    await workers.selectOption("all");
    await dialog.getByLabel("agy").check();
    await dialog.getByRole("textbox", { name: "instruction" }).fill("FAST continue");
    await dialog.getByRole("button", { name: "handoff" }).click();
    await page
      .getByText(/Your task now: FAST continue/)
      .first()
      .waitFor();
    expect(requests).toEqual([
      expect.objectContaining({
        from: orch.id,
        to: "agy",
        instruction: "FAST continue",
        workers: "all",
      }),
    ]);
  });
}, 15000);
