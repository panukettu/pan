import { expect, test } from "bun:test";

import type { Page } from "playwright-core";

import type { Pan } from "../../src/core/pan.ts";
import { COMMANDS as TUI_COMMANDS } from "../../src/tui/slash.ts";
import { withDesk } from "./harness.ts";

function input(page: Page) {
  return page.getByRole("textbox", { name: "message", exact: true });
}

async function enter(page: Page, text: string) {
  await input(page).fill(text);
  await input(page).press("Enter");
}

async function until(check: () => Promise<boolean>) {
  for (let tries = 0; tries < 80; tries += 1) {
    if (await check()) return;
    await Bun.sleep(50);
  }
  throw new Error("condition never held");
}

async function only(pan: Pan) {
  const [session] = await pan.sessions();
  return session!;
}

async function discoverAgy(page: Page, pan: Pan) {
  await pan.ask({ profile: "agy", cwd: "/studio", text: "FAST discover" });
  await page.getByRole("button", { name: "codex", exact: true }).click();
  await page.getByRole("button", { name: "agy", exact: true }).click();
}

function manualModel(page: Page, profile: string) {
  return page
    .getByRole("group", { name: `${profile} launch` })
    .locator('input[aria-label="model"]');
}

function suggestionRows(page: Page) {
  return page
    .getByRole("listbox", { name: "suggestions" })
    .getByRole("option")
    .evaluateAll((rows) =>
      rows.map((row) => ({
        name: row.querySelector(".name")?.textContent,
        usage: row.querySelector(".usage")?.textContent ?? "",
        about: row.querySelector(".about")?.textContent,
      })),
    );
}

test("slash suggestions complete commands and arguments, configure and route session commands", async () => {
  await withDesk(async (page, pan) => {
    await enter(page, "FAST hello");
    await page.getByText("codex heard: FAST hello").waitFor();
    await page.locator(".location").getByRole("meter", { name: "context" }).waitFor();
    expect(await page.locator(".identity").getByRole("meter", { name: "context" }).count()).toBe(0);
    const box = input(page);
    const list = page.getByRole("listbox", { name: "suggestions" });
    await box.fill("/mo");
    await list.getByRole("option", { name: /\/model/ }).waitFor();
    await box.press("Tab");
    expect(await box.inputValue()).toBe("/model ");
    await list.getByRole("option", { name: /fake-haiku/ }).waitFor();
    await box.pressSequentially("fake-h");
    await box.press("Tab");
    expect(await box.inputValue()).toBe("/model fake-haiku ");
    await box.press("Enter");
    await until(async () => (await only(pan)).model === "fake-haiku");
    await until(async () => (await box.inputValue()) === "");
    const model = page.getByRole("combobox", { name: "model", exact: true });
    await until(async () => (await model.inputValue()) === "fake-haiku");
    await model.selectOption("fake-opus");
    await until(async () => (await only(pan)).model === "fake-opus");
    await page.getByRole("combobox", { name: "effort", exact: true }).selectOption("high");
    await until(async () => (await only(pan)).effort === "high");
    await enter(page, "/perm full");
    await until(async () => (await only(pan)).permissions === "full");
    await until(async () => (await box.inputValue()) === "");
    await box.fill("/rev");
    await list.getByRole("option", { name: /\/review/ }).waitFor();
    await box.press("Enter");
    expect(await box.inputValue()).toBe("/review ");
    await box.press("Enter");
    await page.getByText("codex heard: /review", { exact: true }).waitFor();
    await enter(page, "//compact now");
    await page.getByText("codex heard: /compact now").waitFor();
    await enter(page, "/nonsense");
    await page
      .getByText(/unknown command \/nonsense/)
      .first()
      .waitFor();
    expect(await box.inputValue()).toBe("/nonsense");
    await box.fill("/mo");
    await list.waitFor();
    await box.press("Escape");
    await list.waitFor({ state: "hidden" });
  });
}, 20_000);

test("launch from the remote profile's catalog with only the chosen model's efforts", async () => {
  await withDesk(async (page, pan) => {
    pan.config.profiles.find((profile) => profile.id === "agy")!.model = "fake-haiku-1";
    await pan.ask({ profile: "agy", cwd: "/studio", text: "FAST discover" });
    expect(await pan.sessions()).toHaveLength(0);
    await page.goto(page.url() + "&remote=studio-box");
    await page.getByText("connected", { exact: true }).waitFor();
    await page.getByRole("button", { name: "codex", exact: true }).click();
    await page.getByRole("button", { name: "agy", exact: true }).click();
    await page.getByRole("button", { name: "tune agy" }).click();
    const tune = page.getByRole("group", { name: "agy launch" });
    const model = tune.getByRole("combobox", { name: "model" });
    const effort = tune.getByRole("combobox", { name: "effort" });
    await model
      .getByRole("option", { name: "Fake Opus", exact: true })
      .waitFor({ state: "attached" });
    expect(await model.locator("option").count()).toBe(3);
    expect(await effort.isDisabled()).toBe(true);
    await model.selectOption({ label: "Fake Opus" });
    expect(await effort.locator("option").allTextContents()).toEqual([
      "default",
      "low",
      "high",
      "max",
    ]);
    await effort.selectOption("high");
    await model.selectOption({ label: "Fake Haiku" });
    expect(await effort.isDisabled()).toBe(true);
    expect(await effort.inputValue()).toBe("");
    await model.selectOption("fake-opus");
    expect(await effort.inputValue()).toBe("");
    await effort.selectOption("max");
    await effort.press("Escape");
    await enter(page, "FAST plant");
    await page.getByText("agy heard: FAST plant").waitFor();
    expect(await only(pan)).toMatchObject({ profile: "agy", model: "fake-opus", effort: "max" });
  });
}, 15000);

test("launch several profiles with their own model, change folder with /cd", async () => {
  await withDesk(async (page, pan) => {
    pan.catalog = async () => {
      throw new Error("catalog unavailable");
    };
    await page.getByRole("button", { name: "claude", exact: true }).click();
    await page.getByRole("button", { name: "tune codex" }).click();
    const tune = page.getByRole("group", { name: "codex launch" });
    await manualModel(page, "codex").fill("fake-opus");
    await tune.getByLabel("effort").fill("high");
    await tune.getByLabel("effort").press("Enter");
    await page.getByRole("button", { name: "tune codex" }).getByText("fake-opus@high").waitFor();
    await enter(page, "/cd /tmp");
    await page.locator(".compose .path").getByText("/tmp").waitFor();
    await page.getByRole("combobox", { name: "permissions" }).selectOption("auto");
    await enter(page, "FAST plant");
    await page
      .getByText(/heard: FAST plant/)
      .first()
      .waitFor();
    await until(async () => (await pan.sessions()).length === 2);
    const sessions = await pan.sessions();
    expect(sessions.map((s) => s.profile).toSorted()).toEqual(["claude", "codex"]);
    expect(sessions.every((s) => s.cwd === "/tmp" && s.permissions === "auto")).toBe(true);
    expect(sessions.find((s) => s.profile === "codex")?.model).toBe("fake-opus");
  });
}, 20_000);

test("recall and search history, attach images and review an enhanced prompt", async () => {
  await withDesk(async (page) => {
    const box = input(page);
    await enter(page, "FAST one");
    await page.getByText("codex heard: FAST one").waitFor();
    await enter(page, "FAST two");
    await page.getByText("codex heard: FAST two").waitFor();
    await box.fill("");
    await box.pressSequentially("draft");
    await box.press("ArrowUp");
    expect(await box.inputValue()).toBe("FAST two");
    await box.press("ArrowUp");
    expect(await box.inputValue()).toBe("FAST one");
    await box.press("ArrowDown");
    await box.press("ArrowDown");
    expect(await box.inputValue()).toBe("draft");
    await page.getByRole("button", { name: "prompt history" }).click();
    const search = page.getByRole("searchbox", { name: "search prompts" });
    await search.press("ArrowDown");
    expect(
      await page
        .getByRole("listbox", { name: "sent prompts" })
        .getByRole("option", { selected: true })
        .innerText(),
    ).toBe("FAST one");
    await search.fill("one");
    await search.press("Enter");
    expect(await box.inputValue()).toBe("FAST one");

    await box.fill("");
    await box.evaluate((node) => {
      const data = new DataTransfer();
      data.items.add(
        new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" }),
      );
      node.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
      );
    });
    const images = page.getByRole("list", { name: "attachments" });
    await images.getByText("shot.png").waitFor();
    const saved = await page.evaluate(() => localStorage.getItem("pan.drafts.local"));
    expect(saved).toContain("shot.png");
    expect(saved).not.toContain("base64");
    await box.evaluate((node) => {
      const data = new DataTransfer();
      data.setData("text/plain", "/Users/me/Desktop/board.jpg");
      node.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
      );
    });
    await images.getByText("board.jpg").waitFor();
    expect(await box.inputValue()).toBe("[Image #1: shot.png] [Image #2: board.jpg]");
    await images.getByRole("button", { name: "remove shot.png" }).click();
    expect(await box.inputValue()).toBe("[Image #2: board.jpg]");
    await page.getByLabel("attach image").setInputFiles({
      name: "pick.webp",
      mimeType: "image/webp",
      buffer: Buffer.from("RIFF"),
    });
    await images.getByText("pick.webp").waitFor();
    await box.press("Backspace");
    await images.getByText("pick.webp").waitFor({ state: "hidden" });
    await enter(page, "FAST look");
    await page.getByText("codex heard: FAST look").waitFor();
    await images.waitFor({ state: "hidden" });

    await box.fill("make it better");
    await page.getByRole("button", { name: "enhance prompt" }).click();
    const review = page.getByRole("region", { name: "enhanced prompt" });
    await review.waitFor();
    await until(async () => (await box.inputValue()) !== "make it better");
    await box.press("Escape");
    await review.waitFor({ state: "hidden" });
    expect(await box.inputValue()).toBe("make it better");
  });
}, 25_000);

test("editing during enhancement retires the old suggestion", async () => {
  await withDesk(async (page, pan) => {
    const box = input(page);
    pan.enhance = async () => {
      await page.waitForFunction(() => document.querySelector("textarea")?.value === "new draft");
      return "obsolete suggestion";
    };
    await box.fill("initial draft");
    await page.getByRole("button", { name: "enhance prompt" }).click();
    const panel = page.getByRole("region", { name: "enhanced prompt" });
    await panel.waitFor();
    await box.fill("new draft");
    await panel.waitFor({ state: "hidden" });
    await box.press("Escape");
    expect(await box.inputValue()).toBe("new draft");
  });
}, 15000);

test("a running session accepts a steering message while interrupt stays available", async () => {
  await withDesk(async (page, pan) => {
    const detail = pan.detail.bind(pan);
    pan.detail = async (id) => {
      const d = await detail(id);
      return { ...d, session: { ...d.session, state: "running" } };
    };
    await pan.start({ agents: [{ profile: "codex" }], cwd: "/studio", text: "FAST first" });
    await page.getByRole("navigation").getByText("title codex").click();
    await input(page).fill("FAST steer");
    await page.getByRole("button", { name: "interrupt", exact: true }).waitFor();
    await input(page).press("Enter");
    await page.getByText("codex heard: FAST steer").waitFor();
  });
}, 15000);

test("read-only transcripts allow commands and leave plain replies unsent", async () => {
  await withDesk(async (page, pan) => {
    const detail = pan.detail.bind(pan);
    pan.detail = async (id) => {
      const d = await detail(id);
      return { ...d, session: { ...d.session, transcriptOnly: true } };
    };
    await pan.start({ agents: [{ profile: "codex" }], cwd: "/studio", text: "FAST first" });
    await page.getByRole("navigation").getByText("title codex").click();
    await page.getByText("read only", { exact: true }).waitFor();
    await enter(page, "plain text");
    expect(await input(page).inputValue()).toBe("plain text");
    await enter(page, "/rename garden");
    await page.getByRole("heading", { name: "garden" }).waitFor();
  });
}, 15000);

test("exact agent names win over longer suggestions on Enter", async () => {
  await withDesk(async (page, pan) => {
    const profiles = await pan.profiles();
    pan.profiles = async () => [{ ...profiles[0]!, id: "claude-max" }, ...profiles];
    await page.reload();
    await page.getByText("connected", { exact: true }).waitFor();
    await enter(page, "FAST hello");
    await page.getByText("codex heard: FAST hello").waitFor();
    await enter(page, "/handoff claude");
    await page.getByRole("heading", { name: "title claude" }).waitFor();
  });
}, 15000);

test("launch controls stay visible together when tuning the last profile", async () => {
  await withDesk(async (page) => {
    await page.setViewportSize({ width: 785, height: 610 });
    await page.getByRole("button", { name: "work", exact: true }).click();
    const trigger = page.getByRole("button", { name: "tune work" });
    await trigger.click();
    const tune = page.getByRole("group", { name: "work launch" });
    await manualModel(page, "work").waitFor();
    const panel = (await tune.boundingBox())!;
    expect(panel.width).toBeLessThan(280);
    expect(panel.height).toBeLessThan(90);
    for (const control of [trigger, tune.getByLabel("model"), tune.getByLabel("effort")]) {
      expect(
        await control.evaluate((element) => {
          const { left, top, width, height } = element.getBoundingClientRect();
          return element.contains(document.elementFromPoint(left + width / 2, top + height / 2));
        }),
      ).toBe(true);
    }
    await tune.getByLabel("model").fill("a-very-long-model-name-for-a-small-window");
    await page.setViewportSize({ width: 765, height: 610 });
    await tune.getByLabel("effort").click();
    await page.keyboard.press("Escape");
    await tune.waitFor({ state: "hidden" });
    expect(await trigger.evaluate((button) => button === document.activeElement)).toBe(true);
    await trigger.click();
    await trigger.click();
    await tune.waitFor({ state: "hidden" });
  });
}, 15000);

test("remote image paths paste as text", async () => {
  await withDesk(async (page) => {
    await page.goto(page.url() + "&remote=box");
    await page.getByText("connected", { exact: true }).waitFor();
    const allowed = await input(page).evaluate((box) => {
      const data = new DataTransfer();
      data.setData("text/plain", "/home/user/diagram.png");
      return box.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
      );
    });
    expect(allowed).toBe(true);
  });
}, 15000);

test("terminal keeps send and interrupt aligned with the first line of a long draft", async () => {
  await withDesk(async (page) => {
    await enter(page, "PERMIT");
    const stop = page.getByRole("button", { name: "interrupt", exact: true });
    await stop.waitFor();
    await input(page).fill("a long message\n".repeat(12));
    const prompt = (await page.locator(".chevron").boundingBox())!;
    expect((await input(page).boundingBox())!.height).toBeGreaterThan(prompt.height * 2);
    for (const control of [stop, page.getByRole("button", { name: "send", exact: true })]) {
      const box = (await control.boundingBox())!;
      expect(box.y + box.height / 2).toBeCloseTo(prompt.y + prompt.height / 2, 0);
    }
  });
}, 15000);

test("compact keeps the workspace, worktree branch and draft readable together", async () => {
  await withDesk(async (page, pan) => {
    const cwd = "/Users/pk/.pan/worktrees/pan/main-codex-12-12-02-23";
    await pan.start({ agents: [{ profile: "codex" }], cwd, text: "FAST mint" });
    await page.locator("aside .row").first().click();
    const folder = page.locator(".compose .path");
    const branch = page.locator(".compose .branch");
    await branch.waitFor();
    expect(await folder.innerText()).toContain("main-codex-12-12-02-23");
    await page.keyboard.press("Meta+,");
    await page.getByRole("button", { name: "compact", exact: true }).click();
    await page.keyboard.press("Escape");
    await enter(page, "PERMIT");
    await page.getByRole("button", { name: "interrupt", exact: true }).waitFor();
    await input(page).fill("check the branch");
    expect(await folder.innerText()).toBe("pan");
    expect(await folder.getAttribute("title")).toBe(cwd);
    expect(await branch.innerText()).toContain("codex/12-12/02-23");
    expect(await branch.getAttribute("title")).toContain("pan/main/codex/12-12/02-23");
    for (const width of [1440, 1152, 900, 810]) {
      await page.setViewportSize({ width, height: 680 });
      const footer = (await page.locator(".compose").boundingBox())!;
      const chevron = (await page.locator(".chevron").boundingBox())!;
      const draft = (await input(page).boundingBox())!;
      const send = (await page.locator(".compose .send").boundingBox())!;
      expect(send).toMatchObject({ width: 32, height: 32 });
      expect(send.y + send.height).toBeLessThanOrEqual(draft.y);
      expect(send.x + send.width).toBeCloseTo(footer.x + footer.width, 0);
      expect(chevron.x).toBeCloseTo(footer.x, 0);
      expect(chevron.y).toBeCloseTo(draft.y, 0);
      expect(draft.x - chevron.x - chevron.width).toBeWithin(0, 12);
      expect(draft.x + draft.width).toBeCloseTo(footer.x + footer.width, 0);
      for (const selector of [".tools", ".mode", ".command > .tool"]) {
        const box = (await page.locator(`.compose ${selector}`).boundingBox())!;
        expect(box.y + box.height).toBeLessThanOrEqual(draft.y);
        expect(box.x + box.width).toBeLessThanOrEqual(send.x);
        expect(box.y + box.height / 2).toBeCloseTo(send.y + 16, 0);
      }
      const metadata = page.locator(".location .trim, .location .telemetry");
      const overflow = await metadata.evaluateAll((items) =>
        items.map((el) => el.scrollWidth - el.clientWidth),
      );
      expect(Math.max(...overflow)).toBeLessThanOrEqual(1);
    }
    expect((await branch.boundingBox())!.y).toBeCloseTo((await folder.boundingBox())!.y, 0);
  });
}, 15000);

test("slash suggestions describe shared commands as the TUI does", async () => {
  await withDesk(async (page, pan) => {
    await input(page).fill("/");
    const list = page.getByRole("listbox", { name: "suggestions" });
    await list.waitFor();
    const disabled = (await suggestionRows(page)).map((row) => row.name);
    expect(disabled).not.toContain("/arena");
    expect(disabled).not.toContain("/swarm");
    await pan.settings({ "experimental.swarmMap": true, "experimental.arena": true });
    await list.getByRole("option", { name: /\/swarm/ }).waitFor();
    const shown = await suggestionRows(page);
    const own = new Set(["arena", "rename", "color", "settings", "help"]);
    const shared = Object.entries(TUI_COMMANDS).filter(([name]) => !own.has(name));
    const expected = shared.map(([name, spec]) => ({ name: `/${name}`, ...spec }));
    expect(shown).toEqual(expect.arrayContaining(expected));
  });
}, 15000);

test("a slow catalog keeps the launch picker open and reconciles the stored choice", async () => {
  await withDesk(async (page, pan) => {
    const catalog = pan.catalog.bind(pan);
    pan.catalog = async () => {
      throw new Error("catalog unavailable");
    };
    await discoverAgy(page, pan);
    const trigger = page.getByRole("button", { name: "tune agy" });
    await trigger.click();
    await manualModel(page, "agy").fill("fake-opus-1");
    const tune = page.getByRole("group", { name: "agy launch" });
    await tune.getByLabel("effort").fill("medium");
    await tune.getByLabel("effort").press("Enter");
    let ready = false;
    pan.catalog = async () => {
      while (!ready) await Bun.sleep(20);
      return catalog();
    };
    await trigger.click();
    const model = tune.getByRole("combobox", { name: "model" });
    expect(await model.evaluate((node) => node.tagName)).toBe("SELECT");
    expect(await model.inputValue()).toBe("fake-opus-1");
    await tune.evaluate((node) => {
      node.addEventListener("beforetoggle", (event) => {
        if (event instanceof ToggleEvent && event.newState === "closed") {
          node.setAttribute("data-closed", "");
        }
      });
    });
    ready = true;
    await until(async () => (await model.inputValue()) === "fake-opus");
    expect(await tune.getByLabel("effort").inputValue()).toBe("");
    expect(await tune.evaluate((node) => node.matches(":popover-open"))).toBe(true);
    expect(await tune.getAttribute("data-closed")).toBeNull();
    await trigger.getByText("fake-opus", { exact: true }).waitFor();
  });
}, 15000);

async function completeMentions(page: Page) {
  const box = input(page);
  await box.fill("read @des next");
  for (let i = 0; i < 5; i += 1) {
    await box.press("ArrowLeft");
  }
  await page.getByRole("option", { name: /desk.ts/ }).click();
  expect(await box.inputValue()).toBe("read @src/desk.ts next");
  await box.press("X");
  expect(await box.inputValue()).toBe("read @src/desk.ts Xnext");
  await box.fill("read @des");
  await page.getByRole("option", { name: /desk.ts/ }).waitFor();
  await box.press("Enter");
  expect(await box.inputValue()).toBe("read @src/desk.ts ");
  await box.fill("read @des");
  await page.getByRole("option", { name: /desk.ts/ }).waitFor();
  await box.press("Tab");
  expect(await box.inputValue()).toBe("read @src/desk.ts ");
}

test("mentions use the selected folder and draft tokens survive a reload", async () => {
  await withDesk(async (page, pan) => {
    const cwd = `${pan.config.home}/project`;
    await Bun.write(`${cwd}/src/desk.ts`, "");
    expect(Bun.spawnSync(["git", "init", "-q"], { cwd }).exitCode).toBe(0);
    await enter(page, `/cd ${cwd}`);
    await page
      .locator(".compose .path")
      .getByText(/project$/u)
      .first()
      .waitFor();
    await enter(page, "FAST first");
    await page.getByText("codex heard: FAST first").waitFor();
    const box = input(page);
    await completeMentions(page);
    await box.evaluate((node) => {
      const data = new DataTransfer();
      data.setData("text/plain", "/tmp/script.ts");
      node.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
      );
    });
    await page.getByText("script.ts", { exact: true }).waitFor();
    await page.reload();
    await page.locator("aside .row").first().click();
    await page.getByText("script.ts", { exact: true }).waitFor();
    expect(await box.inputValue()).toBe("read @src/desk.ts [File #1: script.ts]");
    expect(await page.locator(".entry mark").isVisible()).toBe(true);
    await box.press("Enter");
    await page.getByText("codex heard: read @src/desk.ts /tmp/script.ts").waitFor();
    await page
      .locator(".location")
      .getByText(/ctx .*900/)
      .waitFor();
    await page
      .locator(".location")
      .getByText(/^\d+ms$/)
      .waitFor();
  });
}, 15000);

async function pasteText(page: Page, text: string) {
  await input(page).evaluate((node, value) => {
    const data = new DataTransfer();
    data.setData("text/plain", value);
    node.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
    );
  }, text);
}

test("vector images attach as files and quoted pasted paths attach whole", async () => {
  await withDesk(async (page) => {
    const box = input(page);
    await page.getByLabel("attach image").setInputFiles({
      name: "logo.svg",
      mimeType: "image/svg+xml",
      buffer: Buffer.from("<svg/>"),
    });
    await page.getByRole("list", { name: "attachments" }).getByText("logo.svg").waitFor();
    await pasteText(page, "'/Users/me/My Shots/board one.png'");
    await page.getByText("board one.png", { exact: true }).waitFor();
    expect(await box.inputValue()).toBe("[File #1: logo.svg] [Image #1: board one.png]");
    const tags = page.locator(".entry mark");
    const colors = await tags.evaluateAll((elements) =>
      elements.map((tag) => getComputedStyle(tag).color),
    );
    expect(await tags.allTextContents()).toEqual([
      "[File #1: logo.svg]",
      "[Image #1: board one.png]",
    ]);
    expect(colors[0]).not.toBe(colors[1]);
    await box.press("End");
    await box.press("Backspace");
    expect(await tags.allTextContents()).toEqual(["[File #1: logo.svg]"]);
    expect(await box.inputValue()).toBe("[File #1: logo.svg]");
  });
}, 15000);

test("wrapped attachment labels stay aligned with the editable draft when scrolled", async () => {
  await withDesk(async (page) => {
    const box = input(page);
    await box.fill("Long draft with some text that wraps. ".repeat(65));
    await pasteText(page, "/tmp/a.png");
    await pasteText(page, "'/tmp/notes [Image #1: a.png].txt'");
    const tags = page.locator(".entry mark");
    await tags.nth(1).waitFor();
    expect(await tags.allTextContents()).toEqual([
      "[Image #1: a.png]",
      "[File #1: notes [Image #1: a.png].txt]",
    ]);
    await box.press("End");
    await box.pressSequentially(" done");
    const draft = await box.inputValue();
    expect(draft).toEndWith(".txt] done");
    await page.waitForFunction(() => {
      const input = document.querySelector(".entry textarea")!;
      const mirror = document.querySelector(".draft-mirror")!;
      const bottom = input.scrollHeight - input.clientHeight;
      return bottom > 0 && input.scrollTop === bottom && mirror.scrollTop === input.scrollTop;
    });
    expect(await page.locator(".draft-mirror").innerText()).toBe(draft);
  });
}, 15000);

test("deleting a token mid-draft leaves the caret where the token was", async () => {
  await withDesk(async (page, pan) => {
    const cwd = `${pan.config.home}/project`;
    await Bun.write(`${cwd}/src/desk.ts`, "");
    expect(Bun.spawnSync(["git", "init", "-q"], { cwd }).exitCode).toBe(0);
    await enter(page, `/cd ${cwd}`);
    const box = input(page);
    await box.fill("see");
    await pasteText(page, "/tmp/a.ts");
    await page.getByText("a.ts", { exact: true }).waitFor();
    await box.press("End");
    await box.pressSequentially(" @des");
    const suggestions = page.getByRole("listbox", { name: "suggestions" });
    await suggestions.getByRole("option", { name: /desk.ts/ }).waitFor();
    for (let i = 0; i < 5; i += 1) {
      await box.press("ArrowLeft");
    }
    await box.press("Backspace");
    expect(await box.inputValue()).toBe("see @des");
    expect(await box.evaluate((node: HTMLTextAreaElement) => node.selectionStart)).toBe(3);
    await Bun.sleep(200);
    expect(await suggestions.count()).toBe(0);
    await box.press("End");
    await suggestions.getByRole("option", { name: /desk.ts/ }).waitFor();
  });
}, 15000);

test("the footer shows the session's cache hit rate, cost and host round trip", async () => {
  await withDesk(async (page, pan) => {
    const detail = pan.detail.bind(pan);
    pan.detail = async (id) => {
      const data = await detail(id);
      const context = {
        usedTokens: 72_000,
        windowTokens: 200_000,
        inputTokens: 72_000,
        cacheReadTokens: 63_360,
        costUsd: 0.14,
      };
      return { ...data, session: { ...data.session, context } };
    };
    await enter(page, "FAST hello");
    await page.getByText("codex heard: FAST hello").waitFor();
    const footer = page.locator(".location .telemetry");
    await footer.getByText("88% cache").waitFor();
    await footer.getByText("$0.14").waitFor();
    await footer.getByText(/^\d+ms$/u).waitFor();
  });
}, 15000);
