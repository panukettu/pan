import { expect, test } from "bun:test";

import type { Page } from "playwright-core";

import type { Pan } from "../../src/core/pan.ts";
import type { DriverSink } from "../../src/types.ts";
import { fakeDrivers } from "../../test/fake-driver.ts";
import { withDesk } from "./harness.ts";

test("jump to a waiting session, answer and return to the draft", async () => {
  await withDesk(async (page, pan) => {
    const message = page.getByRole("textbox", { name: "message" });
    await message.fill("still thinking");
    await pan.start({ agents: [{ profile: "claude" }], cwd: "/studio", text: "PERMIT" });
    await page.getByRole("button", { name: "1 waiting" }).waitFor();
    await page.setViewportSize({ width: 720, height: 640 });
    await page.keyboard.press("Control+g");
    await page.getByRole("navigation").waitFor({ state: "hidden" });
    await page.getByRole("button", { name: "deny", exact: true }).click();
    await page.getByText("claude heard: PERMIT (deny)").waitFor();
    await page.keyboard.press("Meta+[");
    await page.getByText("new session", { exact: true }).first().waitFor();
    expect(await message.inputValue()).toBe("still thinking");
    await page.keyboard.press("Meta+]");
    await page.getByText("claude heard: PERMIT (deny)").waitFor();
  });
}, 15000);

async function visitSession(page: Page, name: string) {
  await page.getByRole("navigation").getByText(name, { exact: true }).click();
  await page.getByRole("heading", { level: 1, name }).waitFor();
}

test("back and forward skip sessions deleted before a refresh", async () => {
  await withDesk(async (page, pan) => {
    const sidebar = page.getByRole("navigation");
    const title = page.getByRole("heading", { level: 1 });
    const visits = [
      "first",
      "middle",
      "deleted back",
      "middle",
      "deleted forward",
      "middle",
      "last",
    ];
    for (const name of new Set(visits)) {
      const { sessions } = await pan.start({
        agents: [{ profile: "codex" }],
        cwd: "/studio",
        text: "FAST " + name,
      });
      await pan.rename({ id: sessions[0]!.id, name });
    }
    for (const name of visits) {
      await visitSession(page, name);
    }
    for (const name of ["middle", "deleted forward", "middle"]) {
      await page.keyboard.press("Meta+[");
      await title.filter({ hasText: name }).waitFor();
    }
    const remaining = (await pan.sessions()).filter(
      (session) => !session.name?.startsWith("deleted"),
    );
    pan.sessions = async () => remaining;
    await page.getByRole("button", { name: "refresh sessions" }).click();
    await sidebar.getByText("deleted back").waitFor({ state: "hidden" });
    await page.keyboard.press("Meta+[");
    await title.filter({ hasText: "first" }).waitFor();
    await page.keyboard.press("Meta+]");
    await title.filter({ hasText: "middle" }).waitFor();
    await page.keyboard.press("Meta+]");
    await title.filter({ hasText: "last" }).waitFor();
  });
}, 15000);

async function removeCurrent(page: Page, pan: Pan, id: string) {
  const remaining = (await pan.sessions()).filter((session) => session.id !== id);
  pan.sessions = async () => remaining;
  await page.getByRole("button", { name: "refresh sessions" }).click();
  await page.getByRole("navigation").locator(`[data-id="${id}"]`).waitFor({ state: "hidden" });
  const reads: string[] = [];
  const detail = pan.detail.bind(pan);
  pan.detail = async (target) => {
    reads.push(target);
    return detail(target);
  };
  return reads;
}

test("Back from a deleted selection skips repeated visits and Forward never requests it", async () => {
  await withDesk(async (page, pan) => {
    const { sessions } = await pan.start({
      agents: [{ profile: "codex" }, { profile: "claude" }, { profile: "agy" }],
      cwd: "/studio",
      text: "FAST history",
    });
    for (const profile of ["codex", "agy", "codex", "claude", "agy"]) {
      await visitSession(page, "title " + profile);
    }
    const deleted = sessions.find((session) => session.profile === "agy")!.id;
    const reads = await removeCurrent(page, pan, deleted);
    const title = page.getByRole("heading", { level: 1 });
    await page.keyboard.press("Meta+[");
    await title.filter({ hasText: "title claude" }).waitFor();
    await page.keyboard.press("Meta+]");
    expect(await title.innerText()).toBe("title claude");
    for (const name of ["title codex", "new session"]) {
      await page.keyboard.press("Meta+[");
      await title.filter({ hasText: name }).waitFor();
    }
    for (const name of ["title codex", "title claude"]) {
      await page.keyboard.press("Meta+]");
      await title.filter({ hasText: name }).waitFor();
    }
    expect(reads).not.toContain(deleted);
  });
}, 15000);

test("selecting a row after the current session disappears skips it on Back", async () => {
  await withDesk(async (page, pan) => {
    const { sessions } = await pan.start({
      agents: [{ profile: "codex" }, { profile: "agy" }],
      cwd: "/studio",
      text: "FAST history",
    });
    await visitSession(page, "title codex");
    await visitSession(page, "title agy");
    const deleted = sessions.find((session) => session.profile === "agy")!.id;
    const reads = await removeCurrent(page, pan, deleted);
    await visitSession(page, "title codex");
    await page.keyboard.press("Meta+[");
    await page.getByRole("heading", { level: 1, name: "new session" }).waitFor();
    expect(reads).not.toContain(deleted);
  });
}, 15000);

test("the title bar shows and copies the selected session ID even when truncated", async () => {
  await withDesk(async (page, pan) => {
    await page.evaluate(() => {
      Object.defineProperty(navigator.clipboard, "writeText", {
        value: async (value: string) => {
          document.body.dataset["clipboard"] = value;
        },
      });
    });
    const { sessions } = await pan.start({
      agents: [{ profile: "codex" }, { profile: "agy" }],
      cwd: "/studio",
      text: "FAST mint",
    });
    const chip = page.getByRole("button", { name: /copy session id/i });
    await page.setViewportSize({ width: 785, height: 610 });
    for (const session of sessions) {
      await page
        .getByRole("navigation")
        .getByText("title " + session.profile)
        .click();
      await chip.getByText(session.id, { exact: true }).waitFor();
      expect(await chip.getAttribute("title")).toContain(session.id);
      expect((await chip.boundingBox())!.width).toBeLessThan(180);
      await chip.click();
      await page.waitForFunction((id) => document.body.dataset["clipboard"] === id, session.id);
      await chip.getByText("copied").waitFor();
    }
    await page.keyboard.press("Meta+n");
    await chip.waitFor({ state: "hidden" });
  });
}, 15000);

test("host settings change how the daemon starts worktrees", async () => {
  await withDesk(async (page, pan) => {
    await page.keyboard.press("Meta+,");
    await page.getByRole("button", { name: "host", exact: true }).click();
    await page.getByLabel("new worktrees").click();
    await page.getByLabel("delete clean worktrees on release").click();
    await page.getByLabel("delete clean worktrees on release").waitFor();
    await page.waitForFunction(() =>
      document.querySelector(
        "input[aria-label='delete clean worktrees on release']:enabled:checked",
      ),
    );
    await page.getByLabel("image aspect ratio").selectOption("16:9");
    await page.getByLabel("panchestrator permissions").selectOption("full");
    await page.waitForFunction(
      () =>
        document.querySelector<HTMLSelectElement>("select[aria-label='panchestrator permissions']")
          ?.value === "full" &&
        !document.querySelector<HTMLSelectElement>("select[aria-label='panchestrator permissions']")
          ?.disabled,
    );
    expect(await pan.settings()).toMatchObject({
      worktree: "worktree",
      "worktreeCleanup.release": true,
      "img.aspectRatio": "16:9",
      "panchestrator.permissions": "full",
    });
    await page.reload();
    await page.getByText("connected", { exact: true }).waitFor();
    await page.keyboard.press("Meta+,");
    await page.getByRole("button", { name: "host", exact: true }).click();
    expect(await page.getByLabel("new worktrees").isChecked()).toBe(true);
    expect(await page.getByLabel("delete clean worktrees on release").isChecked()).toBe(true);
    expect(await page.getByLabel("image aspect ratio").inputValue()).toBe("16:9");
    expect(await page.getByLabel("panchestrator permissions").inputValue()).toBe("full");
    const agents = page.getByLabel("panchestrator max agents");
    await page.getByRole("button", { name: "+", exact: true }).click();
    await agents.getByText("5").waitFor();
    expect((await pan.settings())["panchestrator.maxAgents"]).toBe(5);
    await page.getByRole("button", { name: "-", exact: true }).click();
    await agents.getByText("4").waitFor();
    expect((await pan.settings())["panchestrator.maxAgents"]).toBe(4);

    await page.getByRole("button", { name: "mcp", exact: true }).click();
    await page.getByRole("button", { name: "+ add server" }).click();
    await page.getByLabel("name").fill("context7");
    await page.getByLabel("url").fill("https://mcp.context7.com/mcp");
    await page.getByLabel(/headers/i).fill("CONTEXT7_API_KEY: $CONTEXT7_MISSING_KEY");
    await page.getByRole("button", { name: "save", exact: true }).click();
    await page.getByText("context7", { exact: true }).waitFor();
    await page.getByText("missing CONTEXT7_MISSING_KEY").waitFor();
    expect((await pan.mcpServers()).map((s) => s.name)).toContain("context7");
    await page.getByRole("button", { name: "remove", exact: true }).click();
    await page.getByText("context7", { exact: true }).waitFor({ state: "hidden" });
    expect((await pan.mcpServers()).map((s) => s.name)).not.toContain("context7");
  });
}, 15000);

async function omitExperimentalSettings(pan: Pan) {
  const info = await pan.hostInfo();
  const settings = await pan.settings();
  Reflect.deleteProperty(info, "experimental");
  for (const key of Object.keys(settings).filter((key) => key.startsWith("experimental."))) {
    Reflect.deleteProperty(settings, key);
  }
  pan.hostInfo = async () => info;
  pan.settings = async () => settings;
}

test("remote settings are read only, usage is available without leaving the draft", async () => {
  await withDesk(async (page, pan) => {
    await omitExperimentalSettings(pan);
    await page.goto(page.url() + "&remote=studio-box");
    await page.getByText("⇄ studio-box").waitFor();
    await page.getByText("connected", { exact: true }).waitFor();
    const message = page.getByRole("textbox", { name: "message" });
    await message.fill("across the wire");
    await page.keyboard.press("Meta+,");
    await page.getByRole("button", { name: "experimental" }).click();
    const arena = page.getByRole("checkbox", { name: "Blind Agent Arena" });
    expect(await arena.isDisabled()).toBe(true);
    expect(await arena.isChecked()).toBe(false);
    await page.getByRole("button", { name: "host", exact: true }).click();
    expect(await page.getByLabel("new worktrees").isDisabled()).toBe(true);
    expect(await page.getByLabel("consult characters").isDisabled()).toBe(true);
    expect(await page.getByLabel("panchestrator profile").isDisabled()).toBe(true);
    expect(await page.getByLabel("handyman profile").isDisabled()).toBe(true);
    await page.keyboard.press("Alt+u");
    expect(await page.getByRole("dialog", { name: "settings" }).isVisible()).toBe(true);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Alt+u");
    const modal = page.getByRole("dialog", { name: "usage" });
    await modal.getByText("42%").first().waitFor();
    await modal.getByRole("button", { name: "refresh usage" }).click();
    await page.keyboard.press("Alt+u");
    await modal.waitFor({ state: "hidden" });
    await page.keyboard.press("Alt+u");
    await modal.waitFor();
    await page.keyboard.press("Escape");
    await modal.waitFor({ state: "hidden" });
    await page.keyboard.press("Alt+u");
    await modal.waitFor();
    await page.mouse.click(10, 10);
    await modal.waitFor({ state: "hidden" });
    expect(await message.inputValue()).toBe("across the wire");
  });
}, 15000);

test("launch from the current thread, mark both sessions and send one follow-up to each", async () => {
  await withDesk(async (page, pan) => {
    const input = page.getByRole("textbox", { name: "message", exact: true });
    await input.fill("FAST original");
    await input.press("Enter");
    await page.getByText("codex heard: FAST original").waitFor();
    await input.fill("/new claude/fake-opus@high FAST parallel");
    await input.press("Enter");
    await page.getByText("claude heard: FAST parallel").waitFor();
    await page.keyboard.press("Alt+Space");
    await page.keyboard.press("Meta+[");
    await page.getByText("codex heard: FAST original").waitFor();
    await page.keyboard.press("Alt+Space");
    await input.fill("FAST both");
    await input.press("Enter");
    await page.getByText("codex heard: FAST both").waitFor();
    const sessions = await pan.sessions();
    expect(sessions).toHaveLength(2);
    for (const session of sessions) {
      const detail = await pan.detail(session.id);
      expect(
        detail.items.filter((item) => item.kind === "user" && item.text === "FAST both"),
      ).toHaveLength(1);
    }
  });
}, 15000);

test("a shell command is never stored in persistent browser history", async () => {
  await withDesk(async (page, pan) => {
    const input = page.getByRole("textbox", { name: "message", exact: true });
    pan.shell = async (request) => ({
      ...request,
      stdout: "done",
      stderr: "",
      exitCode: 0,
      signal: null,
      truncated: false,
      cancelled: false,
    });
    await input.fill("!echo private-ingredient");
    await input.press("Enter");
    await page.getByText("done", { exact: true }).first().waitFor();
    expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain(
      "private-ingredient",
    );
  });
}, 15000);

test("a dropped acknowledgement preserves the warning and draft across resync without resending", async () => {
  await withDesk(async (page, pan, restart) => {
    const input = page.getByRole("textbox", { name: "message", exact: true });
    await input.fill("FAST initial");
    await input.press("Enter");
    await page.getByText("codex heard: FAST initial").waitFor();
    const send = pan.send.bind(pan);
    let deliveries = 0;
    pan.send = async (request) => {
      deliveries++;
      await send(request);
      await restart();
    };
    await input.fill("FAST uncertain");
    await input.press("Enter");
    await page.getByText("reconnecting", { exact: true }).waitFor();
    await page.getByText("connected", { exact: true }).waitFor();
    await page.getByText("codex heard: FAST uncertain").waitFor();
    expect(await input.inputValue()).toBe("FAST uncertain");
    expect(await page.getByText(/delivery unknown/iu).count()).toBe(1);
    expect(deliveries).toBe(1);
  });
}, 15000);

test("waiting requests change the window title and mascot until answered", async () => {
  await withDesk(async (page, pan) => {
    await page.keyboard.press("Meta+,");
    await page.getByLabel("notify when waiting").check();
    await page.keyboard.press("Escape");
    const {
      sessions: [session],
    } = await pan.start({ agents: [{ profile: "claude" }], cwd: "/studio", text: "PERMIT" });
    await page.waitForFunction(() => document.title === "pan · 1 waiting");
    await page.locator(".lake .confused").waitFor();
    const [prompt] = await pan.pending();
    await pan.answer({ sessionId: session!.id, promptId: prompt!.id, optionId: "deny" });
    await page.waitForFunction(() => document.title === "pan");
    await page.locator(".lake .happy").waitFor();
  });
}, 15000);

test("an answer from another client beats a slow transcript snapshot", async () => {
  await withDesk(async (page, pan) => {
    const {
      sessions: [session],
    } = await pan.start({ agents: [{ profile: "claude" }], cwd: "/studio", text: "PERMIT" });
    await page.getByRole("button", { name: "1 waiting" }).waitFor();
    const detail = pan.detail.bind(pan);
    pan.detail = async (id) => {
      const snapshot = await detail(id);
      const prompt = snapshot.prompts[0];
      if (prompt) {
        await pan.answer({ sessionId: session!.id, promptId: prompt.id, optionId: "deny" });
        await Bun.sleep(100);
      }
      return snapshot;
    };
    await page.getByRole("button", { name: "1 waiting" }).click();
    await page.getByText("claude heard: PERMIT (deny)").waitFor();
    expect(await page.getByRole("button", { name: "deny", exact: true }).count()).toBe(0);
  });
}, 15000);

test("a host restart replaces the launch choices without losing the new session draft", async () => {
  await withDesk(async (page, pan, restart) => {
    const input = page.getByRole("textbox", { name: "message", exact: true });
    await page.getByRole("button", { name: "claude", exact: true }).click();
    await input.fill("after restart");
    const profiles = await pan.profiles();
    pan.profiles = async () => profiles.filter((profile) => profile.id === "agy");
    await restart();
    await page.getByText("reconnecting", { exact: true }).waitFor();
    await page.getByText("connected", { exact: true }).waitFor();
    expect(await page.getByRole("button", { name: "claude", exact: true }).count()).toBe(0);
    expect(await input.inputValue()).toBe("after restart");
    await input.press("Enter");
    await page.getByText("agy heard: after restart").waitFor();
    expect((await pan.sessions()).map((s) => s.profile)).toEqual(["agy"]);
  });
}, 15000);

test("a dropped shell reply restores the command without running it twice", async () => {
  await withDesk(async (page, pan, restart) => {
    const input = page.getByRole("textbox", { name: "message", exact: true });
    let count = 0;
    pan.shell = async () => {
      count++;
      await restart();
      throw new Error("offline");
    };
    await input.fill("!echo mint");
    await input.press("Enter");
    await page.getByText(/delivery unknown/iu).waitFor();
    await page.getByText("connected", { exact: true }).waitFor();
    expect(await input.inputValue()).toBe("!echo mint");
    expect(count).toBe(1);
  });
}, 15000);

test("opening a streaming reply shows the host snapshot and subsequent text exactly once", async () => {
  const { drivers } = fakeDrivers();
  const open = drivers.codex.open;
  let emit: DriverSink;
  drivers.codex.open = async (opts, sink) => {
    emit = sink;
    return open(opts, sink);
  };
  await withDesk(async (page, pan) => {
    await pan.start({ agents: [{ profile: "codex" }], cwd: "/studio", text: "FAST mint" });
    const itemId = "stream";
    emit({ type: "item", item: { kind: "assistant", text: "one", id: itemId, at: Date.now() } });
    const detail = pan.detail.bind(pan);
    pan.detail = async (id) => {
      emit({ type: "delta", itemId, text: " two" });
      return detail(id);
    };
    await page.getByRole("navigation").getByText("title codex").click();
    const line = page.getByText(/^one two/);
    await line.waitFor();
    expect(await line.innerText()).toBe("one two");
    emit({ type: "delta", itemId, text: " three" });
    await page.getByText("one two three", { exact: true }).waitFor();
  }, drivers);
}, 15000);

test("Mac option-space marks and a Finnish command-bracket returns to the new draft", async () => {
  await withDesk(async (page) => {
    const input = page.getByRole("textbox", { name: "message", exact: true });
    await input.fill("FAST mint");
    await input.press("Enter");
    await page.getByText("codex heard: FAST mint").waitFor();
    await page.evaluate(() =>
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "\u00a0", code: "Space", altKey: true }),
      ),
    );
    await page.getByRole("toolbar", { name: "marked sessions" }).waitFor();
    await page.evaluate(() =>
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "[", code: "Digit8", altKey: true, metaKey: true }),
      ),
    );
    await page.getByRole("heading", { name: "new session" }).waitFor();
    expect(await page.getByRole("toolbar", { name: "marked sessions" }).count()).toBe(0);
  });
}, 15000);

test("pruning reports the outcome as a status and leaves the draft available", async () => {
  await withDesk(async (page, pan) => {
    pan.pruneWorktrees = async () => ({ removed: ["garden"], kept: 2 });
    const input = page.getByRole("textbox", { name: "message", exact: true });
    await input.fill("/prune");
    await input.press("Enter");
    await page.getByRole("status").filter({ hasText: "removed 1 · kept 2" }).waitFor();
    expect(await input.inputValue()).toBe("");
  });
}, 15000);

test("experimental settings persist a toggle across desktop reloads", async () => {
  await withDesk(async (page, pan) => {
    const tab = page.getByRole("button", { name: "experimental" });
    const dialog = page.getByRole("dialog");
    const swarm = dialog.getByRole("checkbox", { name: "Swarm map" });
    await page.keyboard.press("Meta+,");
    await tab.click();
    expect(await dialog.getByRole("checkbox", { name: "Blind Agent Arena" }).isChecked()).toBe(
      false,
    );
    expect(await dialog.getByRole("checkbox", { name: "Mascot reactions" }).isChecked()).toBe(
      false,
    );
    expect(await swarm.isChecked()).toBe(false);
    await swarm.click();
    await dialog.locator("input:checked:enabled").waitFor();
    expect((await pan.settings())["experimental.swarmMap"]).toBe(true);
    await page.reload();
    await page.getByText("connected", { exact: true }).waitFor();
    await page.keyboard.press("Meta+,");
    await tab.click();
    expect(await swarm.isChecked()).toBe(true);
    await pan.settings({ "experimental.swarmMap": false });
    await dialog.locator("input:checked").waitFor({ state: "hidden" });
  });
}, 15000);

test("host defaults update the composer and reset dependent panchestrator choices", async () => {
  await withDesk(async (page, pan) => {
    await page.getByLabel("permissions", { exact: true }).selectOption("full");
    pan.catalog = async () => ({
      claude: [{ name: "opal", id: "opal-1", label: "opal", efforts: ["high"] }],
    });
    await page.keyboard.press("Meta+,");
    await page.getByRole("button", { name: "host", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await page.locator("select[aria-label='default permissions']:enabled").waitFor();
    pan.hostInfo = async () => {
      throw new Error("host info unavailable");
    };
    await dialog.getByLabel("default permissions").selectOption("auto");
    await dialog.getByLabel("consult characters").selectOption("48000");
    await dialog.getByLabel("categorization level").selectOption({ label: "fewer" });
    await dialog.getByLabel("panchestrator profile").selectOption("claude");
    await dialog.getByLabel("panchestrator model").selectOption("opal");
    await dialog.getByLabel("panchestrator effort").selectOption("high");
    await page.waitForFunction(
      () =>
        document.querySelector("select[aria-label='panchestrator effort']")?.matches(":enabled") &&
        document.querySelector("option[value='high']:checked"),
    );
    expect(await pan.settings()).toMatchObject({
      "panchestrator.model": "opal",
      "panchestrator.effort": "high",
    });
    await dialog.getByLabel("panchestrator profile").selectOption("codex");
    await page.waitForFunction(
      () =>
        document.querySelector("option[value='codex']:checked") &&
        !document.querySelector("select[aria-label='panchestrator model'] option[value='opal']"),
    );
    expect(await pan.settings()).toMatchObject({
      consultChars: 48000,
      categorizationLevel: 0,
      "panchestrator.model": null,
      "panchestrator.effort": null,
    });
    await page.keyboard.press("Escape");
    expect(await page.getByLabel("permissions", { exact: true }).inputValue()).toBe("auto");
  });
}, 15000);

test("handyman host controls use their own model catalog and reset on profile change", async () => {
  await withDesk(async (page, pan) => {
    pan.catalog = async () => ({
      claude: [{ name: "opal", id: "opal-1", label: "opal", efforts: ["high"] }],
    });
    await page.keyboard.press("Meta+,");
    await page.getByRole("button", { name: "host", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("heading", { name: "handyman" }).waitFor();
    await dialog.getByLabel("handyman model").selectOption("opal");
    await dialog.getByLabel("handyman effort").selectOption("high");
    await dialog
      .locator("select[aria-label='handyman effort']:enabled option[value='high']:checked")
      .waitFor({ state: "attached" });
    expect(await pan.settings()).toMatchObject({
      "handyman.model": "opal",
      "handyman.effort": "high",
      "panchestrator.model": null,
    });
    await dialog.getByLabel("handyman profile").selectOption("codex");
    await dialog
      .locator("select[aria-label='handyman profile']:enabled option[value='codex']:checked")
      .waitFor({ state: "attached" });
    expect(await dialog.getByLabel("handyman model").inputValue()).toBe("");
    expect(await dialog.getByLabel("handyman effort").isDisabled()).toBe(true);
    expect(await pan.settings()).toMatchObject({
      "handyman.profile": "codex",
      "handyman.model": null,
      "handyman.effort": null,
    });
  });
}, 15000);

test("opening host settings picks up changes made by another client", async () => {
  await withDesk(async (page, pan) => {
    await pan.settings({ permissions: "auto", consultChars: 96000 });
    await page.keyboard.press("Meta+,");
    await page.getByLabel("session refresh").selectOption("0");
    await page.getByRole("button", { name: "host", exact: true }).click();
    await page
      .locator("select[aria-label='consult characters'] option[value='96000']:checked")
      .waitFor({ state: "attached" });
    expect(await page.getByLabel("default permissions").inputValue()).toBe("auto");
    await page.keyboard.press("Escape");
    expect(await page.getByLabel("permissions", { exact: true }).inputValue()).toBe("auto");
    await page.reload();
    await page.getByText("connected", { exact: true }).waitFor();
    await page.keyboard.press("Meta+,");
    expect(await page.getByLabel("session refresh").inputValue()).toBe("0");
  });
}, 15000);

test("slow session refreshes still reach the sidebar when a poll is due", async () => {
  await withDesk(async (page, pan) => {
    await page.clock.install();
    const start = await pan.start({
      agents: [{ profile: "codex" }],
      cwd: "/studio",
      text: "FAST mint",
    });
    await pan.rename({ id: start.sessions[0]!.id, name: "initial snapshot" });
    await page.getByRole("navigation").getByText("initial snapshot").waitFor();
    await page.keyboard.press("Meta+,");
    await page.getByLabel("session refresh").selectOption("5000");
    await page.keyboard.press("Escape");
    const sessions = await pan.sessions();
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let reads = 0;
    pan.sessions = async () => {
      reads += 1;
      const name = reads === 1 ? "first snapshot" : "later snapshot";
      await pending;
      return sessions.map((s) => ({ ...s, name }));
    };
    await page.clock.fastForward(5100);
    await page.clock.fastForward(5100);
    finish();
    await page.getByRole("navigation").getByText("first snapshot").waitFor();
  });
}, 15000);

async function checkTypeSettings(page: Page) {
  for (const [selector, px] of [
    ["aside .row", "11px"],
    [".entry textarea", "18px"],
    [".thread-md", "20px"],
    ["h1", "14px"],
  ] as const) {
    expect(
      await page
        .locator(selector)
        .first()
        .evaluate((n) => getComputedStyle(n).fontSize),
    ).toBe(px);
  }
  expect(
    await page
      .locator(".thread-md")
      .first()
      .evaluate((n) => getComputedStyle(n).lineHeight),
  ).toBe("36px");
  expect(
    await page.locator(".entry textarea").evaluate((n) => getComputedStyle(n).fontWeight),
  ).toBe("400");
  expect(
    await page
      .locator(".thread-md")
      .first()
      .evaluate((n) => getComputedStyle(n).fontWeight),
  ).toBe("450");
  expect(
    await page
      .locator(".thread-md")
      .first()
      .evaluate((n) => getComputedStyle(n).fontFamily),
  ).toContain("term-semi-extended");
}

test("appearance persists independent type scales and composer layouts without losing drafts", async () => {
  await withDesk(async (page) => {
    const message = page.getByRole("textbox", { name: "message" });
    await message.fill("FAST testing");
    await message.press("Enter");
    await page.getByText("codex heard: FAST testing").waitFor();
    await message.fill("mint draft");
    await page.keyboard.press("Meta+,");
    const dialog = page.getByRole("dialog");
    for (const [area, size] of [
      ["sidebar", "11"],
      ["composer", "18"],
      ["transcript", "20"],
      ["others", "14"],
    ] as const) {
      await dialog.getByLabel(area + " font size").selectOption(size);
    }
    await dialog.getByLabel("transcript font", { exact: true }).selectOption("term-semi-extended");
    await dialog.getByLabel("composer weight").selectOption("400");
    await dialog.getByLabel("transcript weight").selectOption("450");
    await dialog.getByLabel("transcript line height").selectOption("1.8");
    await dialog.getByRole("button", { name: "panel", exact: true }).click();
    await page.keyboard.press("Escape");
    expect(await message.inputValue()).toBe("mint draft");
    await page.reload();
    await page.locator("aside .row").first().click();
    await page.getByText("codex heard: FAST testing").waitFor();
    await checkTypeSettings(page);
    await page.keyboard.press("Meta+,");
    expect(
      await dialog.getByRole("button", { name: "panel", exact: true }).getAttribute("aria-pressed"),
    ).toBe("true");
    await dialog.getByRole("button", { name: "compact", exact: true }).click();
    await page.keyboard.press("Escape");
    await message.fill("FAST changed");
    await message.press("Enter");
    await page.getByText("codex heard: FAST changed").waitFor();
  });
}, 20000);

test("the command palette takes typing after its > when focus leaves the cursor before it", async () => {
  await withDesk(async (page) => {
    await page.keyboard.press("Meta+Shift+p");
    const query = page.getByRole("dialog").getByRole("combobox");
    await query.evaluate((node: HTMLInputElement) => {
      node.blur();
      node.setSelectionRange(0, 0);
      node.focus();
    });
    await page.keyboard.type("key");
    expect(await query.inputValue()).toBe(">key");
  });
}, 15000);

test("large host labels wrap without colliding in a narrow window", async () => {
  await withDesk(async (page) => {
    await page.setViewportSize({ width: 450, height: 760 });
    await page.keyboard.press("Meta+,");
    await page.getByLabel("others font size").selectOption("24");
    await page.getByLabel("others line height").selectOption("2");
    await page.getByRole("button", { name: "host", exact: true }).click();
    await page.getByLabel("delete clean worktrees on release").waitFor();
    const clipped = await page
      .locator(".host-defaults label")
      .evaluateAll((labels) =>
        labels
          .filter((label) => label.scrollHeight > label.clientHeight + 1)
          .map((label) => label.firstChild?.textContent),
      );
    expect(clipped).toEqual([]);
  });
}, 15000);

test("large transcript rows and composer prompt fit their line height", async () => {
  await withDesk(async (page) => {
    const message = page.getByRole("textbox", { name: "message" });
    await message.fill("FAST testing");
    await message.press("Enter");
    await page.getByText("codex heard: FAST testing").waitFor();
    await page.keyboard.press("Meta+,");
    for (const area of ["transcript", "composer"]) {
      await page.getByLabel(area + " font size").selectOption("24");
      await page.getByLabel(area + " line height").selectOption("2");
    }
    await page.keyboard.press("Escape");
    await message.press("Alt+t");
    const rows = page.locator(".thread-steps > div > button");
    await rows.first().waitFor();
    expect(await rows.evaluateAll((items) => items.every((row) => row.clientHeight >= 48))).toBe(
      true,
    );
    await page.keyboard.press("Escape");
    const prompt = await page.locator(".chevron").boundingBox();
    const input = await message.boundingBox();
    expect(prompt!.y + prompt!.height / 2).toBeCloseTo(input!.y + input!.height / 2, 0);
  });
}, 15000);

test("the session title stays readable beside waiting controls at large type", async () => {
  await withDesk(async (page) => {
    await page.setViewportSize({ width: 765, height: 610 });
    await page.keyboard.press("Meta+,");
    for (const area of ["sidebar", "composer", "others"]) {
      await page.getByLabel(area + " font size").selectOption("24");
    }
    await page.keyboard.press("Escape");
    const message = page.getByRole("textbox", { name: "message", exact: true });
    await message.fill("PERMIT");
    await message.press("Enter");
    await page.getByRole("button", { name: "1 waiting" }).waitFor();
    const title = page.getByRole("heading", { level: 1 });
    expect((await title.boundingBox())!.width).toBeGreaterThan(80);
    const stop = await page.getByRole("button", { name: "interrupt" }).boundingBox();
    const send = await page.getByRole("button", { name: "send", exact: true }).boundingBox();
    expect(stop!.y + stop!.height / 2).toBeCloseTo(send!.y + send!.height / 2, 0);
  });
}, 15000);

function delayLaunch(pan: Pan, failure = "") {
  const start = pan.start.bind(pan);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  pan.start = async (request) => {
    await gate;
    if (failure) throw new Error(failure);
    return start(request);
  };
  return release;
}

test("a slow launch preserves focus and unsaved keybindings in settings", async () => {
  await withDesk(async (page, pan) => {
    const release = delayLaunch(pan);
    const input = page.getByRole("textbox", { name: "message", exact: true });
    const dialog = page.getByRole("dialog", { name: "settings" });
    const editor = dialog.getByRole("textbox", { name: "keybindings.json" });
    const edits = '{"session.new":"Cmd+J"}';
    try {
      await input.fill("FAST background");
      await input.press("Enter");
      await page.keyboard.press("Meta+,");
      await dialog.getByRole("button", { name: "keybindings", exact: true }).click();
      await editor.fill(edits);
    } finally {
      release();
    }
    await page.getByText("codex heard: FAST background").waitFor();
    expect(await dialog.isVisible()).toBe(true);
    expect(await editor.inputValue()).toBe(edits);
    expect(await editor.evaluate((field) => field.matches(":focus"))).toBe(true);
  });
}, 15000);

test("a slow launch leaves other sessions editable and never steals the selection", async () => {
  await withDesk(async (page, pan) => {
    await pan.start({ agents: [{ profile: "claude" }], cwd: "/studio", text: "FAST original" });
    const release = delayLaunch(pan);
    const input = page.getByRole("textbox", { name: "message", exact: true });
    await input.fill("FAST background");
    await input.press("Enter");
    try {
      await page.getByText("title claude").click();
      await page.getByText("claude heard: FAST original").waitFor();
      expect(await input.isEditable()).toBe(true);
      await input.fill("FAST next");
      await input.press("Enter");
      await page.getByText("claude heard: FAST next").waitFor();
    } finally {
      release();
    }
    await page.locator("aside").getByText("title codex").waitFor();
    await page.getByText("claude heard: FAST next").waitFor();
  });
}, 15000);

test("a pending broadcast protects every recipient when switching sessions", async () => {
  await withDesk(async (page, pan) => {
    await pan.start({
      agents: [{ profile: "claude" }, { profile: "codex" }],
      cwd: "/studio",
      text: "FAST pair",
    });
    const send = pan.send.bind(pan);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    pan.send = async (request) => {
      await gate;
      return send(request);
    };
    const input = page.getByRole("textbox", { name: "message", exact: true });
    const sidebar = page.locator("aside");
    await sidebar.getByText("title claude").click();
    await page.keyboard.press("Alt+Space");
    await sidebar.getByText("title codex").click();
    await page.keyboard.press("Alt+Space");
    await sidebar.getByText("2 marked").waitFor();
    await input.fill("FAST team");
    await input.press("Enter");
    try {
      await sidebar.getByText("title claude").click();
      await page.getByText("claude heard: FAST pair").waitFor();
      await input.fill("another draft");
      expect(await page.getByRole("button", { name: "send", exact: true }).isDisabled()).toBe(true);
    } finally {
      release();
    }
    await page.getByText("claude heard: FAST team").waitFor();
    expect(await input.inputValue()).toBe("another draft");
  });
}, 15000);

test("text typed while a send fails stays, and the failed message is kept with its image", async () => {
  await withDesk(async (page, pan) => {
    const input = page.getByRole("textbox", { name: "message", exact: true });
    await input.fill("FAST first");
    await input.press("Enter");
    await page.getByText("codex heard: FAST first").waitFor();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let sends = 0;
    pan.send = async () => {
      sends += 1;
      await gate;
      throw new Error("send failed");
    };
    await page
      .getByLabel("attach image")
      .setInputFiles({ name: "mint.png", mimeType: "image/png", buffer: Buffer.from("PNG") });
    const images = page.getByRole("list", { name: "attachments" });
    await images.getByText("mint.png").waitFor();
    await input.press("End");
    await input.pressSequentially(" look");
    await input.press("Enter");
    await input.and(page.locator(":placeholder-shown")).waitFor();
    await input.pressSequentially("next");
    await input.press("Enter");
    release();
    await page.getByText("send failed").waitFor();
    expect(await input.inputValue()).toBe("next");
    expect(sends).toBe(1);
    const kept = page.getByRole("region", { name: "kept drafts" });
    await kept.getByText("[Image #1: mint.png] look").waitFor();
    await input.fill("");
    await kept.getByRole("button", { name: "restore" }).click();
    expect(await input.inputValue()).toBe("[Image #1: mint.png] look");
    await images.getByText("mint.png").waitFor();
    await kept.waitFor({ state: "hidden" });
  });
}, 15000);

test("text typed during a launch follows into the created session unless I leave the view", async () => {
  await withDesk(async (page, pan) => {
    await pan.start({ agents: [{ profile: "claude" }], cwd: "/studio", text: "FAST original" });
    const input = page.getByRole("textbox", { name: "message", exact: true });
    const start = pan.start.bind(pan);
    let release = delayLaunch(pan);
    await input.fill("FAST stay");
    await input.press("Enter");
    await input.and(page.locator(":placeholder-shown")).waitFor();
    await input.pressSequentially("follow-up");
    release();
    await page.getByText("codex heard: FAST stay").waitFor();
    expect(await input.inputValue()).toBe("follow-up");
    await page.keyboard.press("Meta+n");
    expect(await input.inputValue()).toBe("");

    pan.start = start;
    release = delayLaunch(pan);
    await input.fill("FAST leave");
    await input.press("Enter");
    await input.pressSequentially("mine");
    await page.locator("aside").getByText("title claude").click();
    await page.getByText("claude heard: FAST original").waitFor();
    release();
    await page.locator("aside").getByText("title codex").nth(1).waitFor();
    expect(await input.inputValue()).toBe("");
    await page.keyboard.press("Meta+n");
    expect(await input.inputValue()).toBe("mine");
  });
}, 15000);

test("several failed messages survive a reload beside a newer draft, with their images", async () => {
  await withDesk(async (page, pan) => {
    const input = page.getByRole("textbox", { name: "message", exact: true });
    await input.fill("FAST first");
    await input.press("Enter");
    await page.getByText("codex heard: FAST first").waitFor();
    const kept = page.getByRole("region", { name: "kept drafts" });
    await page
      .getByLabel("attach image")
      .setInputFiles({ name: "mint.png", mimeType: "image/png", buffer: Buffer.from("PNG") });
    await page.getByRole("list", { name: "attachments" }).getByText("mint.png").waitFor();
    for (const next of ["second", "newest"]) {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      pan.send = async () => {
        await gate;
        throw new Error("send failed");
      };
      await input.press("Enter");
      await input.and(page.locator(":placeholder-shown")).waitFor();
      await input.fill(next);
      release();
      await kept
        .locator(".queued-line")
        .nth(next === "second" ? 0 : 1)
        .waitFor();
    }
    await page.reload();
    await page.getByText("connected", { exact: true }).waitFor();
    await page.getByRole("navigation").getByText("title codex").click();
    await page.getByText("codex heard: FAST first").waitFor();
    expect(await input.inputValue()).toBe("newest");
    expect(await kept.locator(".queued-text").allInnerTexts()).toEqual([
      "[Image #1: mint.png]",
      "second",
    ]);
    await input.fill("  ");
    await kept.getByRole("button", { name: "restore" }).first().click();
    await page.getByRole("list", { name: "attachments" }).getByText("mint.png").waitFor();
  });
}, 15000);

test("a failed message outlasts older drafts of other sessions when storage is full", async () => {
  await withDesk(async (page, pan) => {
    await page.evaluate(() => {
      const old = Array.from({ length: 49 }, (_, n) => [
        `old:${n}`,
        { text: `old ${n}`, attachments: [] },
      ]);
      localStorage.setItem("pan.drafts.local", JSON.stringify(Object.fromEntries(old)));
    });
    await page.reload();
    await page.getByText("connected", { exact: true }).waitFor();
    const input = page.getByRole("textbox", { name: "message", exact: true });
    const release = delayLaunch(pan, "launch failed");
    await input.fill("FAST lost");
    await input.press("Enter");
    await input.and(page.locator(":placeholder-shown")).waitFor();
    await input.fill("newer");
    release();
    const kept = page.getByRole("region", { name: "kept drafts" });
    await kept.getByText("FAST lost").waitFor();
    await page.reload();
    await page.getByText("connected", { exact: true }).waitFor();
    await kept.getByText("FAST lost").waitFor();
    expect(await input.inputValue()).toBe("newer");
    const saved = await page.evaluate(() => localStorage.getItem("pan.drafts.local"));
    expect(saved).not.toContain('"old:0"');
    expect(saved).toContain('"old:1"');
  });
}, 15000);

test("what I type now is stored even when held drafts fill the limits", async () => {
  await withDesk(async (page) => {
    await page.evaluate(() => {
      const ids = Array.from({ length: 25 }, (_, n) => `old:${n}`);
      const draft = (text: string) => ({ text, attachments: [] });
      const saved = [
        ...ids.map((id, n) => [`held:${n}:${id}`, draft(`held ${n}`)]),
        ...ids.map((id, n) => [id, draft(`composer ${n}`)]),
      ];
      localStorage.setItem("pan.drafts.local", JSON.stringify(Object.fromEntries(saved)));
    });
    await page.reload();
    await page.getByText("connected", { exact: true }).waitFor();
    const input = page.getByRole("textbox", { name: "message", exact: true });
    await input.fill("typed now");
    await page.reload();
    await page.getByText("connected", { exact: true }).waitFor();
    expect(await input.inputValue()).toBe("typed now");
    const saved = await page.evaluate(() => localStorage.getItem("pan.drafts.local"));
    expect(saved).toContain('"held 24"');
    expect(saved).not.toContain('"held 0"');
  });
}, 15000);

test("restoring a kept draft over blank space leaves no blank row", async () => {
  await withDesk(async (page, pan) => {
    const input = page.getByRole("textbox", { name: "message", exact: true });
    const release = delayLaunch(pan, "launch failed");
    await input.fill("FAST lost");
    await input.press("Enter");
    await input.and(page.locator(":placeholder-shown")).waitFor();
    await input.fill("newer");
    release();
    const kept = page.getByRole("region", { name: "kept drafts" });
    await kept.getByText("FAST lost").waitFor();
    await input.fill("   ");
    await kept.getByRole("button", { name: "restore" }).click();
    expect(await input.inputValue()).toBe("FAST lost");
    expect(await kept.count()).toBe(0);
  });
}, 15000);

test("text typed after changing the launch folder or agent stays in the new-session view", async () => {
  await withDesk(async (page, pan) => {
    const input = page.getByRole("textbox", { name: "message", exact: true });
    const start = pan.start.bind(pan);
    const change = {
      folder: async () => {
        await page.getByRole("button", { name: "choose folder" }).click();
        await page.evaluate(() => dispatchEvent(new Event("folder-picked")));
        await page.locator(".compose .path").getByText("/garden").waitFor();
      },
      agent: async () => page.getByRole("button", { name: "claude", exact: true }).click(),
    };
    for (const kind of ["folder", "agent"] as const) {
      pan.start = start;
      const release = delayLaunch(pan);
      await input.fill(`FAST ${kind}`);
      await input.press("Enter");
      await input.and(page.locator(":placeholder-shown")).waitFor();
      await change[kind]();
      await input.fill(`after ${kind}`);
      release();
      await page.getByText(`codex heard: FAST ${kind}`).waitFor();
      expect(await input.inputValue()).toBe("");
      await page.keyboard.press("Meta+n");
      expect(await input.inputValue()).toBe(`after ${kind}`);
    }
  });
}, 15000);

test("switching back shows the draft and background output without waiting for another read", async () => {
  await withDesk(async (page, pan) => {
    const {
      sessions: [first],
    } = await pan.start({ agents: [{ profile: "codex" }], cwd: "/studio", text: "FAST original" });
    await pan.start({ agents: [{ profile: "claude" }], cwd: "/studio", text: "FAST second" });
    const sidebar = page.getByRole("navigation");
    await sidebar.getByText("title codex").click();
    const message = page.getByRole("textbox", { name: "message", exact: true });
    await message.fill("codex draft");
    const detail = pan.detail.bind(pan);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let available = true;
    pan.detail = async (id) => {
      if (!available) throw new Error("host detail unavailable");
      available = false;
      await gate;
      return detail(id);
    };
    try {
      await sidebar.getByText("title claude").click();
      await page.keyboard.press("Meta+[");
      await page.getByText("codex heard: FAST original").waitFor();
      await page.keyboard.press("Meta+]");
    } finally {
      release();
    }
    await page.getByText("claude heard: FAST second").waitFor();
    await message.fill("claude draft");
    await pan.send({ ids: [first!.id], text: "FAST updated" });
    await page.keyboard.press("Meta+[");
    await page.getByText("codex heard: FAST updated").waitFor();
    expect(await message.inputValue()).toBe("codex draft");
    await page.keyboard.press("Meta+]");
    await page.getByText("claude heard: FAST second").waitFor();
    expect(await message.inputValue()).toBe("claude draft");
  });
}, 15000);

test("returning to a saved thread picks up external replies even with polling off", async () => {
  await withDesk(async (page, pan) => {
    await page.evaluate(() => localStorage.setItem("refreshMs", "0"));
    await page.reload();
    await page.getByText("connected", { exact: true }).waitFor();
    await pan.start({ agents: [{ profile: "codex" }], cwd: "/studio", text: "FAST mint" });
    const detail = pan.detail.bind(pan);
    let text = "original saved reply";
    pan.detail = async (id) => {
      const current = await detail(id);
      return {
        ...current,
        session: { ...current.session, attached: false },
        items: [{ kind: "assistant", id: "saved", text, at: Date.now() }],
      };
    };
    await page.getByRole("navigation").getByText("title codex").click();
    await page.getByText(text).waitFor();
    await page.keyboard.press("Meta+n");
    text = "new external reply";
    await page.keyboard.press("Meta+[");
    await page.getByText(text).waitFor();
  });
}, 15000);

test("host settings update local components, remote hosts hide updates", async () => {
  await withDesk(async (page) => {
    await page.keyboard.press("Meta+,");
    await page.getByRole("button", { name: "host", exact: true }).click();
    await page.getByRole("button", { name: "check for updates" }).click();
    const updates = page.getByRole("group", { name: "updates" });
    await updates.getByText("desktop 0.23.0 → 0.24.0").waitFor();
    await updates.getByText("core 0.23.0 → 0.24.0").waitFor();
    await updates.getByRole("button", { name: "restart to update" }).waitFor();
    await updates.getByRole("button", { name: "update core" }).click();
    await updates.getByText("core updated · restart daemon").waitFor();
    await updates.getByText("core 0.23.0 → 0.24.0").waitFor({ state: "hidden" });
    await updates.getByRole("button", { name: "restart to update" }).click();
    await updates.getByText("up to date", { exact: true }).waitFor();
    expect(await page.evaluate(() => window.updates.log)).toEqual([
      "update core",
      "download",
      "apply",
    ]);
    await page.goto(page.url() + "&remote=studio-box");
    await page.getByText("connected", { exact: true }).waitFor();
    await page.keyboard.press("Meta+,");
    await page.getByRole("button", { name: "host", exact: true }).click();
    await page.getByLabel("new worktrees").waitFor();
    expect(await page.getByRole("button", { name: "check for updates" }).count()).toBe(0);
  });
}, 15000);

test("version opens host settings without changing the default settings tab", async () => {
  await withDesk(async (page) => {
    const input = page.getByRole("textbox", { name: "message", exact: true });
    await input.fill("/version");
    await input.press("Enter");
    const dialog = page.getByRole("dialog", { name: "settings" });
    await dialog.getByRole("button", { name: "host", pressed: true }).waitFor();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Meta+,");
    await dialog.getByRole("button", { name: "appearance", pressed: true }).waitFor();
  });
}, 15000);
