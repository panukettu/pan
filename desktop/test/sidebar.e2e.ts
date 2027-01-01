import { expect, test } from "bun:test";

import type { Page } from "playwright-core";

import type { Pan } from "../../src/core/pan.ts";
import { tuiPersistence } from "../../src/tui/persist.ts";
import { delayTranscript, withDesk } from "./harness.ts";

async function seed(pan: Pan) {
  const {
    sessions: [parent],
  } = await pan.start({ agents: [{ profile: "codex" }], cwd: "/studio", text: "parent task" });
  const {
    sessions: [child],
  } = await pan.start({
    agents: [{ profile: "claude" }],
    cwd: "/studio",
    text: "child task",
    parentId: parent!.id,
  });
  await pan.rename({ id: parent!.id, name: "root work" });
  await pan.rename({ id: child!.id, name: "sub work" });
  const {
    sessions: [solo],
  } = await pan.start({ agents: [{ profile: "agy" }], cwd: "/garden", text: "solo task" });
  await pan.rename({ id: solo!.id, name: "solo work" });
  return { parent: parent!, child: child!, solo: solo! };
}

function list(page: Page) {
  return page.getByRole("navigation", { name: "sessions" });
}

function row(page: Page, name: string) {
  return list(page).getByRole("button", { name: new RegExp(`^${name}`) });
}

function marks(page: Page) {
  return page.getByRole("toolbar", { name: "marked sessions" });
}

async function heading(page: Page, text: string) {
  await page.getByRole("heading", { level: 1, name: text }).waitFor();
}

test("children collapse, navigation, marks and archive with descendants", async () => {
  await withDesk(async (page, pan) => {
    const { parent, child } = await seed(pan);
    await row(page, "root work").waitFor();
    expect(await row(page, "sub work").count()).toBe(0);
    await list(page).getByRole("button", { name: "show 1 sub-session" }).click();
    await row(page, "sub work").waitFor();
    await page.waitForFunction(
      () =>
        document.querySelector("aside nav .row > .name")?.textContent?.trim() === "root work" &&
        !document.querySelector("aside .row.working"),
    );
    const names = (await list(page).locator(".row > .name").allInnerTexts()).map((n) => n.trim());
    expect(names.toSorted()).toEqual(["root work", "solo work", "sub work"]);
    await row(page, names[0]!).click();
    await heading(page, names[0]!);
    await page.keyboard.press("Alt+j");
    await heading(page, names[1]!);
    await page.keyboard.press("Alt+j");
    await heading(page, names[2]!);
    await page.keyboard.press("Alt+k");
    await heading(page, names[1]!);
    await row(page, "root work").click();
    await heading(page, "root work");
    await page.keyboard.press("Alt+Space");
    await marks(page).getByText("1 marked").waitFor();
    await page.keyboard.press("Alt+d");
    await page.getByRole("status").getByText("archived 2").waitFor();
    expect(await row(page, "root work").count()).toBe(0);
    expect(await marks(page).count()).toBe(0);
    const archived = await pan.sessions();
    expect(
      archived
        .filter((s) => s.archived)
        .map((s) => s.id)
        .toSorted(),
    ).toEqual([parent.id, child.id].toSorted());
    await page.getByRole("button", { name: "archived", exact: true }).click();
    await row(page, "root work").click({ button: "right" });
    await page.getByRole("menuitem", { name: "restore" }).click();
    await page.getByRole("status").getByText("restored 2").waitFor();
    await page.getByRole("button", { name: "sessions", exact: true }).click();
    await row(page, "root work").waitFor();
  });
}, 20_000);

test("ArrowUp in a context menu with nothing focused lands on the last item", async () => {
  await withDesk(async (page, pan) => {
    await seed(pan);
    await row(page, "solo work").click({ button: "right" });
    const menu = page.getByRole("menu");
    await menu.focus();
    await menu.press("ArrowUp");
    const items = menu.getByRole("menuitem");
    expect(await items.last().evaluate((item) => item === document.activeElement)).toBe(true);
  });
}, 15000);

test("bare /rename edits the session inline, Escape restores row focus and F2 edits a category", async () => {
  await withDesk(async (page, pan) => {
    await seed(pan);
    const solo = row(page, "solo work");
    await solo.click();
    await heading(page, "solo work");
    await command(page, "/rename");
    const input = list(page).getByRole("textbox", { name: "rename session" });
    expect(await input.inputValue()).toBe("solo work");
    expect(await input.evaluate((el) => el === document.activeElement)).toBe(true);
    await input.fill("cancelled");
    await input.press("Escape");
    expect(await solo.evaluate((el) => el === document.activeElement)).toBe(true);
    await command(page, "/category garden");
    const garden = row(page, "garden · 1");
    await garden.press("F2");
    const category = list(page).getByRole("textbox", { name: "rename category" });
    await category.fill("plants");
    await category.press("Enter");
    await row(page, "plants · 1").waitFor();
    expect(await focusedFolder(page).getAttribute("data-category")).toBe("plants");
    await solo.press("F2");
    await input.fill("new task");
    const box = await input.boundingBox();
    const rowBox = await solo.boundingBox();
    expect(box!.y).toBeGreaterThanOrEqual(rowBox!.y);
    expect(box!.y + box!.height).toBeLessThanOrEqual(rowBox!.y + rowBox!.height);
    expect(box!.x + box!.width).toBeLessThanOrEqual(rowBox!.x + rowBox!.width);
    await page.getByRole("searchbox").click();
    await row(page, "new task").waitFor();
    expect(await page.getByRole("searchbox").evaluate((el) => el === document.activeElement)).toBe(
      true,
    );
  });
}, 15000);

test("desktop and TUI share assignments and colors without overwriting each other's edits", async () => {
  await withDesk(async (page, pan) => {
    const { parent, solo } = await seed(pan);
    const tui = await tuiPersistence(pan.config.home);
    await row(page, "solo work").click();
    await command(page, "/category garden");
    await row(page, "garden · 1").waitFor();
    await command(page, "/color cyan");
    await page.reload();
    await row(page, "garden · 1").waitFor();
    await tui.saveStore({
      ...tui.store,
      categories: { [parent.id]: "studio" },
      categoryColors: { studio: "red" },
      drafts: { [solo.id]: { text: "private draft", attachments: [] } },
    });
    await page.getByLabel("refresh sessions", { exact: true }).click();
    expect(await row(page, "studio · 1").getAttribute("data-tint")).toBe("red");
    expect(tui.refreshCategories()).toMatchObject({
      categories: { [solo.id]: "garden", [parent.id]: "studio" },
      categoryColors: { garden: "cyan", studio: "red" },
    });
    await row(page, "studio · 1").click({ button: "right" });
    await page.getByRole("menuitem", { name: "uncategorize" }).click();
    await row(page, "root work").waitFor();
    await page.reload();
    await row(page, "garden · 1").waitFor();
    const restarted = await tuiPersistence(pan.config.home);
    expect(restarted.store).toEqual({
      categorized: false,
      categories: { [solo.id]: "garden" },
      categoryColors: { garden: "cyan" },
      drafts: { [solo.id]: { text: "private draft", attachments: [] } },
    });
  });
}, 15000);

test("desktop imports its existing categories once and keeps shared assignments on conflict", async () => {
  await withDesk(async (page, pan) => {
    const { parent, solo } = await seed(pan);
    const tui = await tuiPersistence(pan.config.home);
    await tui.saveStore({ ...tui.store, categories: { [parent.id]: "studio" } });
    await page.evaluate(
      (shelf) => localStorage.setItem("pan.sidebar.local", JSON.stringify(shelf)),
      {
        categorized: true,
        categories: { [parent.id]: "old", [solo.id]: "garden" },
        colors: { garden: "green" },
      },
    );
    await page.reload();
    await row(page, "studio · 1").waitFor();
    expect(await row(page, "garden · 1").getAttribute("data-tint")).toBe("green");
    const shared = tui.refreshCategories();
    await tui.saveStore({ ...tui.store, ...shared, categories: {}, categoryColors: {} });
    await page.reload();
    await row(page, "solo work").waitFor();
    expect(await row(page, "garden · 1").count()).toBe(0);
  });
}, 15000);

test("rename, categories per host and curate filing", async () => {
  await withDesk(async (page, pan) => {
    const { solo } = await seed(pan);
    await row(page, "solo work").click({ button: "right" });
    await page.getByRole("menuitem", { name: "rename" }).click();
    const rename = list(page).getByRole("textbox", { name: "rename session" });
    await rename.fill("garden notes");
    await rename.press("Enter");
    await row(page, "garden notes").waitFor();
    expect((await pan.sessions()).find((s) => s.id === solo.id)?.name).toBe("garden notes");

    await row(page, "garden notes").click({ button: "right" });
    await page.getByRole("menuitem", { name: "category" }).click();
    const category = page.getByRole("dialog", { name: "move to category" });
    await category.getByRole("textbox").fill("garden");
    await category.getByRole("button", { name: "cyan", exact: true }).click();
    await category.getByRole("textbox").press("Enter");
    const folder = list(page).getByRole("button", { name: /^garden · 1/ });
    await folder.waitFor();
    expect(await folder.getAttribute("aria-expanded")).toBe("true");
    expect(await folder.getAttribute("data-tint")).toBe("cyan");
    await row(page, "garden notes").waitFor();
    await folder.click();
    expect(await row(page, "garden notes").count()).toBe(0);
    await folder.click();
    await row(page, "garden notes").waitFor();

    await page.reload();
    await page.getByText("connected", { exact: true }).waitFor();
    await list(page)
      .getByRole("button", { name: /^garden · 1/ })
      .waitFor();
    expect(
      await page.evaluate(() =>
        Object.keys(localStorage).some((key) => key.startsWith("pan.sidebar.")),
      ),
    ).toBe(true);

    await page.getByRole("button", { name: "categories", exact: true }).click();
    await row(page, "root work").click({ button: "right" });
    await page.getByRole("menuitem", { name: "curate" }).click();
    await row(page, "claude heard").waitFor({ timeout: 8000 });
  });
}, 25_000);

test("filter syntax, saved default, groups and group marks", async () => {
  await withDesk(async (page, pan) => {
    await page.setViewportSize({ width: 840, height: 610 });
    await seed(pan);
    await pan.start({
      agents: [{ profile: "codex" }, { profile: "agy" }],
      cwd: "/studio",
      text: "pair task",
      title: "pair",
    });
    const search = page.getByRole("searchbox");
    await row(page, "solo work").waitFor();
    await search.fill("agy");
    await row(page, "solo work").waitFor();
    expect(await row(page, "root work").count()).toBe(0);
    await page.getByText(/^2\/4 /).waitFor();
    await page.getByRole("button", { name: "save as default" }).click();
    await search.fill("");
    expect(await row(page, "root work").count()).toBe(0);
    await search.fill("codex");
    await row(page, "root work").waitFor();
    await search.press("Escape");
    expect(await search.inputValue()).toBe("");
    await row(page, "solo work").waitFor();
    expect(await row(page, "root work").count()).toBe(0);
    await page.getByText(/^2\/4 · agy/).waitFor();
    await page.getByRole("button", { name: "groups", exact: true }).click();
    expect(await page.locator("aside .shown").isVisible()).toBe(true);
    expect(await page.locator("aside .shown").innerText()).toContain("agy");
    await page.reload();
    await page.getByText("connected", { exact: true }).waitFor();
    expect(await page.getByRole("searchbox").inputValue()).toBe("agy");
    await page.getByRole("button", { name: "clear default" }).click();
    expect(await search.inputValue()).toBe("");
    await row(page, "root work").waitFor();

    await page.getByRole("button", { name: "groups", exact: true }).click();
    const group = list(page).getByRole("button", { name: /^pair · 2/ });
    await group.click();
    await marks(page).getByText("2 marked").waitFor();
    const category = await marks(page).getByRole("button", { name: "category" }).boundingBox();
    const archive = await marks(page).getByRole("button", { name: "archive" }).boundingBox();
    expect(category!.y).toBe(archive!.y);
    await group.click();
    expect(await marks(page).count()).toBe(0);
  });
}, 20_000);

test("expanding another category leaves session actions on the active thread", async () => {
  await withDesk(async (page, pan) => {
    const { solo } = await seed(pan);
    await row(page, "solo work").click({ button: "right" });
    await page.getByRole("menuitem", { name: "category" }).click();
    const field = page.getByRole("dialog", { name: "move to category" }).getByRole("textbox");
    await field.fill("garden");
    await field.press("Enter");
    await row(page, "garden · 1").click();
    await row(page, "root work").click();
    await heading(page, "root work");
    await list(page)
      .getByRole("button", { name: /^garden · 1/ })
      .click();
    const message = page.getByRole("textbox", { name: "message", exact: true });
    await message.fill("/rename mint");
    await message.press("Enter");
    await heading(page, "mint");
    await page.getByLabel("more actions").click();
    await page.getByRole("button", { name: "archive or restore" }).click();
    await row(page, "mint").waitFor({ state: "hidden" });
    expect((await pan.detail(solo.id)).session.archived).toBe(false);
  });
}, 15000);

test("curation files a single proposal, skips children and filed roots, and keeps category colors", async () => {
  await withDesk(async (page, pan) => {
    const { parent, child, solo } = await seed(pan);
    let skipped: string[] = [];
    pan.curate = async (request) => {
      skipped = request.skipCategoryIds ?? [];
      return { entries: [{ id: solo.id, name: "mint", category: "garden", error: null }] };
    };
    await row(page, "root work").click();
    const message = page.getByRole("textbox", { name: "message", exact: true });
    await message.fill("/category studio");
    await message.press("Enter");
    await message.fill("/curate all");
    await message.press("Enter");
    const garden = row(page, "garden · 1");
    await garden.waitFor();
    expect(skipped.sort()).toEqual([parent.id, child.id].sort());
    await garden.click({ button: "right" });
    await page.getByRole("menuitem", { name: "purple" }).click();
    await message.fill("/color green");
    await message.press("Enter");
    await page.reload();
    await garden.waitFor();
    expect(await garden.getAttribute("data-tint")).toBe("purple");
    expect(await row(page, "studio · 1").getAttribute("data-tint")).toBe("green");
    await garden.click({ button: "right" });
    await page.getByRole("menuitem", { name: "rename" }).click();
    const rename = list(page).getByRole("textbox", { name: "rename category" });
    await rename.fill("studio");
    await rename.press("Enter");
    expect(await row(page, "studio · 2").getAttribute("data-tint")).toBe("green");
  });
}, 15000);

test("parent selection leaves sub-sessions folded and option-minus toggles them from the composer", async () => {
  await withDesk(async (page, pan) => {
    await seed(pan);
    const parent = row(page, "root work");
    const child = row(page, "sub work");
    await parent.click();
    await heading(page, "root work");
    expect(await parent.getAttribute("aria-expanded")).toBe("false");
    const message = page.getByRole("textbox", { name: "message", exact: true });
    await message.fill("a draft");
    await message.press("Alt+Minus");
    await child.waitFor();
    await message.dispatchEvent("keydown", { key: "–", code: "Slash", altKey: true });
    await child.waitFor({ state: "hidden" });
    expect(await message.inputValue()).toBe("a draft");
    await row(page, "solo work").click();
    await parent.click();
    expect(await parent.getAttribute("aria-expanded")).toBe("false");
    await list(page).getByRole("button", { name: "show 1 sub-session" }).click();
    await child.waitFor();
    const borders = await list(page)
      .locator(".row")
      .evaluateAll((rows) => rows.map((r) => getComputedStyle(r).borderLeftColor));
    expect(new Set(borders).size).toBe(3);
    await child.click();
    await heading(page, "sub work");
    await page.keyboard.press("Alt+Minus");
    await heading(page, "root work");
    expect(await parent.getAttribute("aria-expanded")).toBe("false");
  });
}, 15000);

test("the pan logo and both launch buttons fit on one sidebar row", async () => {
  await withDesk(async (page) => {
    await page.setViewportSize({ width: 1000, height: 720 });
    await page.waitForFunction(
      () => document.querySelector<HTMLImageElement>(".brand img")?.naturalWidth,
    );
    const sidebar = page.getByRole("complementary");
    for (const size of ["15", "24"]) {
      await page.keyboard.press("Meta+,");
      await page.getByLabel("sidebar font size").selectOption(size);
      await page.keyboard.press("Escape");
      const logo = (await sidebar.locator(".brand img").boundingBox())!;
      const start = (await sidebar.getByRole("button", { name: "new session" }).boundingBox())!;
      const plan = (await sidebar.getByRole("button", { name: "panchestrate" }).boundingBox())!;
      expect(Math.abs(logo.y + logo.height / 2 - start.y - start.height / 2)).toBeLessThan(1);
      expect(start.y).toBe(plan.y);
      expect(logo.x + logo.width).toBeLessThan(start.x);
      expect(start.x + start.width).toBeLessThan(plan.x);
      expect(plan.x + plan.width).toBeLessThan((await sidebar.boundingBox())!.width);
    }
  });
}, 15000);

test("category commands reveal the results and a neutral category keeps its tree guides", async () => {
  await withDesk(async (page, pan) => {
    const { solo } = await seed(pan);
    await row(page, "root work").click();
    await list(page).getByRole("button", { name: "show 1 sub-session" }).click();
    const neutral = await list(page)
      .locator(".guide")
      .evaluate((line) => getComputedStyle(line).borderLeftColor);
    const message = page.getByRole("textbox", { name: "message", exact: true });
    await message.fill("/category studio");
    await message.press("Enter");
    const folder = row(page, "studio · 1");
    await folder.waitFor();
    await page.getByRole("button", { name: "groups", exact: true }).click();
    await message.fill("/color none");
    await message.press("Enter");
    await folder.waitFor({ timeout: 1500 });
    expect(await folder.getAttribute("data-tint")).toBe("none");
    await row(page, "sub work").waitFor();
    const guides = await list(page)
      .locator(".guide")
      .evaluateAll((lines) => lines.map((line) => getComputedStyle(line).borderLeftColor));
    expect(guides).toEqual([neutral, neutral]);
    pan.curate = async () => ({
      entries: [{ id: solo.id, name: "mint", category: "garden", error: null }],
    });
    await page.getByRole("button", { name: "archived", exact: true }).click();
    await message.fill("/curate all");
    await message.press("Enter");
    await row(page, "garden · 1").waitFor({ timeout: 1500 });
    await row(page, "solo work").waitFor();
  });
}, 15000);

test("hovering a session replaces its age with actions without moving the title", async () => {
  await withDesk(async (page, pan) => {
    await pan.start({ agents: [{ profile: "codex" }], cwd: "/studio", text: "FAST mint" });
    const session = row(page, "title codex");
    await session.locator("time").waitFor();
    const title = session.getByText("title codex", { exact: true });
    const initial = (await title.boundingBox())!;
    expect(initial.width).toBeGreaterThan(0);
    await session.hover();
    expect(await session.locator("time").isVisible()).toBe(false);
    expect(await title.boundingBox()).toMatchObject({ x: initial.x, width: initial.width });
    await list(page).getByRole("button", { name: "actions · title codex" }).click();
    await page.getByRole("menuitem", { name: "rename" }).waitFor();
  });
}, 15000);

test("recoloring an archived session keeps it visible with its category", async () => {
  await withDesk(async (page, pan) => {
    await seed(pan);
    const solo = row(page, "solo work");
    await solo.click();
    const message = page.getByRole("textbox", { name: "message", exact: true });
    await message.fill("/category garden");
    await message.press("Enter");
    await row(page, "garden · 1").waitFor();
    await message.press("Alt+d");
    await solo.waitFor({ state: "hidden" });
    await page.getByRole("button", { name: "archived", exact: true }).click();
    await solo.click();
    await message.fill("/color purple");
    await message.press("Enter");
    await page.getByText("garden · purple", { exact: true }).waitFor();
    expect(await solo.isVisible()).toBe(true);
    expect(await solo.innerText()).toContain("garden");
  });
}, 15000);

test("archive follows the selected session even when browsing the other tab", async () => {
  await withDesk(async (page, pan) => {
    await seed(pan);
    await row(page, "solo work").click();
    await heading(page, "solo work");
    await page.getByRole("button", { name: "archived", exact: true }).click();
    await page.keyboard.press("Alt+Space");
    expect(await marks(page).count()).toBe(0);
    await page.keyboard.press("Alt+d");
    await row(page, "solo work").waitFor();
  });
}, 15000);

test("leaving the archive clears recipients before sending to an active session", async () => {
  await withDesk(async (page, pan) => {
    const { solo } = await seed(pan);
    await pan.archive({ ids: [solo.id], archived: true });
    await page.getByRole("button", { name: "archived", exact: true }).click();
    await row(page, "solo work").click();
    await page.keyboard.press("Alt+Space");
    await marks(page).waitFor();
    await page.getByRole("button", { name: "sessions", exact: true }).click();
    await row(page, "root work").click();
    await heading(page, "root work");
    expect(await marks(page).count()).toBe(0);
    const input = page.getByRole("textbox", { name: "message", exact: true });
    await input.fill("FAST routing check");
    await input.press("Enter");
    await page.getByText("codex heard: FAST routing check").waitFor();
  });
}, 15000);

test("archiving a folded parent clears its hidden child from the composer", async () => {
  await withDesk(async (page, pan) => {
    await seed(pan);
    await list(page).getByRole("button", { name: "show 1 sub-session" }).click();
    await row(page, "sub work").click();
    await heading(page, "sub work");
    await list(page).getByRole("button", { name: "hide 1 sub-session" }).click();
    await row(page, "root work").click({ button: "right" });
    await page.getByRole("menuitem", { name: /archive/ }).click();
    await page.getByRole("status").getByText("archived 2").waitFor();
    await heading(page, "new session");
  });
}, 15000);

test("refresh sits beside categories and reloads the list with polling off", async () => {
  await withDesk(async (page, pan) => {
    await page.setViewportSize({ width: 1000, height: 720 });
    await page.keyboard.press("Meta+,");
    await page.getByLabel("session refresh").selectOption("0");
    await page.getByLabel("sidebar font size").selectOption("16");
    await page.keyboard.press("Escape");
    const { solo } = await seed(pan);
    await row(page, "solo work").waitFor();
    const refresh = page.getByRole("button", { name: "refresh sessions" });
    const categories = page.getByRole("button", { name: "categories", exact: true });
    const folder = (await categories.boundingBox())!;
    const reload = (await refresh.boundingBox())!;
    expect(reload.y).toBe(folder.y);
    expect(reload.x).toBeGreaterThanOrEqual(folder.x + folder.width);
    const tabs = page.locator("aside .views > button");
    expect(
      await tabs.evaluateAll((items) =>
        items.every((tab) => tab.scrollWidth <= tab.clientWidth + 1),
      ),
    ).toBe(true);
    const sessions = await pan.sessions();
    pan.sessions = async () =>
      sessions.map((s) => (s.id === solo.id ? { ...s, name: "refreshed work" } : s));
    await refresh.click();
    await row(page, "refreshed work").waitFor();
  });
}, 15000);

test("typing in the sidebar filter continues when a slow transcript arrives", async () => {
  await withDesk(async (page, pan) => {
    await seed(pan);
    const filter = page.getByRole("searchbox", { name: "search sessions" });
    const release = delayTranscript(pan);
    try {
      await row(page, "solo work").click();
      await heading(page, "loading…");
      await filter.fill("sol");
    } finally {
      release();
    }
    await heading(page, "solo work");
    await page.keyboard.type("o");
    expect(await filter.inputValue()).toBe("solo");
  });
}, 15000);

test("Escape and Tab return focus to the row that opened the session menu", async () => {
  await withDesk(async (page, pan) => {
    await pan.start({ agents: [{ profile: "codex" }], cwd: "/studio", text: "FAST mint" });
    await page.setViewportSize({ width: 720, height: 640 });
    const session = row(page, "title codex");
    await session.focus();
    for (const key of ["Escape", "Tab"]) {
      await session.click({ button: "right" });
      const menu = page.getByRole("menu");
      await menu.waitFor();
      await page.keyboard.press(key);
      await menu.waitFor({ state: "hidden" });
      expect(await session.evaluate((button) => button.matches(":focus"))).toBe(true);
    }
    await page.keyboard.press("Escape");
    await list(page).waitFor({ state: "hidden" });
    await page.keyboard.type("next");
    await page.keyboard.press("Meta+b");
    await page.getByRole("button", { name: "close sidebar" }).click();
    await page.keyboard.type(" draft");
    expect(await page.getByRole("textbox", { name: "message" }).inputValue()).toBe("next draft");
  });
}, 15000);

test("the session menu moves and removes sessions directly in the category submenu", async () => {
  await withDesk(async (page, pan) => {
    await seed(pan);
    await row(page, "solo work").click();
    const message = page.getByRole("textbox", { name: "message", exact: true });
    await message.fill("/category garden");
    await message.press("Enter");
    await row(page, "garden · 1").waitFor();
    await message.fill("/color green");
    await message.press("Enter");

    const category = page.getByRole("menuitem", { name: "category", exact: true });
    const choices = page.getByRole("menu", { name: "category", exact: true });
    const garden = choices.getByRole("menuitem", { name: "garden", exact: true });
    await row(page, "root work").click({ button: "right" });
    await category.hover();
    await garden.click();
    await row(page, "garden · 2").waitFor();
    expect(await page.getByRole("dialog").count()).toBe(0);

    await row(page, "root work").click({ button: "right" });
    await category.press("ArrowRight");
    expect(await garden.getAttribute("aria-current")).toBe("true");
    await page.keyboard.press("ArrowLeft");
    expect(await choices.count()).toBe(0);
    await category.click();
    await choices.getByRole("menuitem", { name: "uncategorize" }).click();
    expect(await row(page, "garden · 1").getAttribute("data-tint")).toBe("green");

    await row(page, "root work").click({ button: "right" });
    await category.click();
    await choices.getByRole("menuitem", { name: "new category" }).click();
    const input = page.getByRole("dialog", { name: "new category" }).getByRole("textbox");
    await input.fill("studio");
    await input.press("Enter");
    await row(page, "studio · 1").waitFor();
  });
}, 20_000);

async function dispatchOptK(page: Page, repeats: boolean[]) {
  await page.evaluate((keys) => {
    for (const repeat of keys) {
      (document.activeElement ?? window).dispatchEvent(
        new KeyboardEvent("keydown", {
          altKey: true,
          code: "KeyK",
          key: "k",
          repeat,
          bubbles: true,
        }),
      );
    }
  }, repeats);
}

test("option j and k visit folded categories, their visible members and loose sessions", async () => {
  await withDesk(async (page, pan) => {
    for (const [profile, folder] of [
      ["codex", "studio"],
      ["agy", "garden"],
    ] as const) {
      await pan.start({ agents: [{ profile }], cwd: "/studio", text: "FAST mint" });
      await row(page, "title " + profile).click();
      await command(page, "/category " + folder);
      await row(page, folder + " · 1").click();
    }
    await pan.start({ agents: [{ profile: "claude" }], cwd: "/studio", text: "FAST loose" });
    await row(page, "title claude").click();
    await heading(page, "title claude");
    const folders = list(page).locator("[data-category]");
    await page.keyboard.press("Alt+k");
    expect(await folders.nth(1).evaluate((b) => b === document.activeElement)).toBe(true);
    await page.keyboard.press("Alt+k");
    expect(await folders.first().evaluate((b) => b === document.activeElement)).toBe(true);
    expect(await folders.first().getAttribute("aria-expanded")).toBe("false");
    await page.keyboard.press("Alt+Minus");
    expect(await folders.first().getAttribute("aria-expanded")).toBe("true");
    await page.keyboard.press("Alt+j");
    await heading(page, "title agy");
    await page.keyboard.press("Alt+Minus");
    expect(await folders.first().getAttribute("aria-expanded")).toBe("false");
    await page.keyboard.down("Alt");
    await page.keyboard.down("j");
    await page.keyboard.down("j");
    await page.keyboard.up("j");
    await page.keyboard.up("Alt");
    await heading(page, "title claude");
    await page.keyboard.press("Meta+b");
    await dispatchOptK(page, [false, true]);
    await focusedFolder(page).waitFor();
    expect(await folders.first().evaluate((b) => b === document.activeElement)).toBe(true);
    await page.keyboard.press("Meta+[");
    await heading(page, "title agy");
    await page.locator(".entry textarea:focus").waitFor();
  });
}, 15000);

async function command(page: Page, text: string) {
  const input = page.getByRole("textbox", { name: "message", exact: true });
  await input.fill(text);
  await input.press("Enter");
}

async function foldedCategories(page: Page, pan: Pan) {
  for (const [profile, folder] of [
    ["codex", "alpha"],
    ["agy", "pan"],
    ["claude", "studio"],
  ] as const) {
    await pan.start({ agents: [{ profile }], cwd: "/studio", text: "FAST " + folder });
    await row(page, "title " + profile).click();
    await command(page, "/category " + folder);
    await row(page, folder + " · 1").click();
  }
  await pan.start({ agents: [{ profile: "codex" }], cwd: "/studio", text: "FAST loose one" });
  await row(page, "title codex").waitFor();
  await pan.start({ agents: [{ profile: "agy" }], cwd: "/studio", text: "FAST loose two" });
  await row(page, "title agy").waitFor();
}

function focusedFolder(page: Page) {
  return list(page).locator("[data-category]:focus");
}

test("rapid option k keeps category focus after the intermediate session loads", async () => {
  await withDesk(async (page, pan) => {
    await foldedCategories(page, pan);
    await row(page, "title codex").click();
    await heading(page, "title codex");
    await dispatchOptK(page, [false, true, true]);
    await heading(page, "title agy");
    expect(await focusedFolder(page).getAttribute("data-category")).toBe("pan");
  });
}, 15000);

test("option k outlines a category after a click outside the composer", async () => {
  await withDesk(async (page, pan) => {
    await foldedCategories(page, pan);
    await row(page, "title agy").click();
    await page.getByRole("heading", { level: 1 }).click();
    await page.keyboard.press("Alt+k");
    const folder = row(page, "alpha · 1");
    const style = await folder.evaluate((el) => ({
      focused: el === document.activeElement,
      outlineStyle: getComputedStyle(el).outlineStyle,
    }));
    expect(style).toEqual({ focused: true, outlineStyle: "solid" });
    await folder.click();
    expect(await folder.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe("none");
  });
}, 15000);

test("option j and k start from the folded category containing the selection", async () => {
  await withDesk(async (page, pan) => {
    await foldedCategories(page, pan);
    const folder = row(page, "pan · 1");
    await folder.click();
    await list(page).locator(".category .row").click();
    await heading(page, "title agy");
    await folder.click();
    const message = page.getByRole("textbox", { name: "message", exact: true });
    await message.press("Alt+j");
    expect(await focusedFolder(page).getAttribute("data-category")).toBe("alpha");
    await message.press("Alt+k");
    expect(await focusedFolder(page).getAttribute("data-category")).toBe("studio");
  });
}, 15000);

test("a restored timeline leaves focus on the category reached while loading", async () => {
  await withDesk(async (page, pan) => {
    await foldedCategories(page, pan);
    await row(page, "title codex").click();
    await heading(page, "title codex");
    await page.keyboard.press("Alt+t");
    const timeline = page.getByRole("region", { name: "timeline" });
    await timeline.waitFor();
    const release = delayTranscript(pan);
    try {
      await dispatchOptK(page, [true]);
      await heading(page, "loading…");
      await dispatchOptK(page, [true]);
      await focusedFolder(page).waitFor();
    } finally {
      release();
    }
    await timeline.getByText("agy heard: FAST loose two").waitFor();
    expect(await focusedFolder(page).getAttribute("data-category")).toBe("alpha");
  });
}, 15000);

test("new session clears category focus and starts navigation at either end", async () => {
  await withDesk(async (page, pan) => {
    await foldedCategories(page, pan);
    await page.keyboard.press("Meta+n");
    await heading(page, "new session");
    await page.keyboard.press("Alt+k");
    await heading(page, "title codex");
    await page.keyboard.press("Meta+n");
    await heading(page, "new session");
    await page.keyboard.press("Alt+j");
    expect(await focusedFolder(page).getAttribute("data-category")).toBe("studio");
    await page.keyboard.press("Meta+n");
    await page.locator(".entry textarea:focus").waitFor();
  });
}, 15000);

test("option t focuses the active timeline step from a category or the sidebar filter", async () => {
  await withDesk(async (page, pan) => {
    await seed(pan);
    await row(page, "solo work").click();
    await command(page, "/category garden");
    const current = page.getByRole("region", { name: "timeline" }).locator('[aria-current="true"]');
    await row(page, "garden · 1").press("Alt+t");
    await current.waitFor();
    expect(await current.evaluate((step) => step.matches(":focus"))).toBe(true);
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 720, height: 640 });
    await page.getByRole("searchbox").press("Alt+t");
    await current.waitFor();
    expect(await current.evaluate((step) => step.matches(":focus"))).toBe(true);
  });
}, 15000);

test("option j dismisses a session menu and leaves focus in the new composer", async () => {
  await withDesk(async (page, pan) => {
    await pan.start({ agents: [{ profile: "codex" }], cwd: "/studio", text: "FAST mint" });
    const session = row(page, "title codex");
    await session.focus();
    await session.click({ button: "right" });
    const menu = page.getByRole("menu");
    await menu.waitFor();
    await page.keyboard.press("Alt+j");
    await heading(page, "title codex");
    await page.locator(".entry textarea:focus").waitFor();
    expect(await menu.isVisible()).toBe(false);
  });
}, 15000);

test("message all closes the narrow sidebar and keeps group and category recipients", async () => {
  await withDesk(async (page, pan) => {
    await pan.start({
      agents: [{ profile: "codex" }, { profile: "agy" }],
      cwd: "/studio",
      text: "FAST pair",
      title: "pair",
    });
    await page.setViewportSize({ width: 720, height: 640 });
    await page.getByRole("button", { name: "groups", exact: true }).click();
    await row(page, "pair · 2").dblclick();
    const recipients = page.getByRole("main").getByRole("button", { name: /2 marked/ });
    await recipients.waitFor();
    expect(await list(page).isVisible()).toBe(false);
    await page.keyboard.type("/category team");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Meta+b");
    await row(page, "team · 2").click({ button: "right" });
    await page.getByRole("menuitem", { name: "message all" }).click();
    await recipients.waitFor();
    expect(await list(page).isVisible()).toBe(false);
    await page.keyboard.type("team draft");
    expect(await page.getByRole("textbox", { name: "message" }).inputValue()).toBe("team draft");
  });
}, 15000);

test("/filter flags save, override and clear the sidebar default", async () => {
  await withDesk(async (page, pan) => {
    await seed(pan);
    const search = page.getByRole("searchbox");
    await command(page, "/filter --set-default agy 12h");
    await page.getByRole("button", { name: "clear default" }).waitFor();
    await row(page, "solo work").waitFor();
    expect(await row(page, "root work").count()).toBe(0);
    await command(page, "/filter 2d");
    await row(page, "root work").waitFor();
    await page.reload();
    await row(page, "solo work").waitFor();
    expect(await search.inputValue()).toBe("agy 12h");
    await command(page, "/filter --clear-default");
    await page.getByRole("button", { name: "save as default" }).waitFor();
    expect(await search.inputValue()).toBe("agy 12h");
    await command(page, "/filter --set-default codex");
    await command(page, "/filter --clear");
    await row(page, "solo work").waitFor();
    expect(await search.inputValue()).toBe("");
    for (const flag of ["--set-default", "--nope"]) {
      await command(page, "/filter " + flag);
      await page.getByRole("button", { name: /usage: \/filter/ }).click();
    }
  });
}, 15000);

test("rename reveals a filtered selection in a hidden sidebar and restores the filter", async () => {
  await withDesk(async (page, pan) => {
    await seed(pan);
    await row(page, "solo work").click();
    await heading(page, "solo work");
    await command(page, "/filter codex");
    await row(page, "solo work").waitFor({ state: "hidden" });
    await page.keyboard.press("Meta+b");
    await command(page, "/rename");
    const edit = list(page).getByRole("textbox", { name: "rename session" });
    await edit.fill("garden work");
    await edit.press("Enter");
    await heading(page, "garden work");
    await row(page, "garden work").waitFor({ state: "hidden" });
    expect(await page.getByRole("searchbox").inputValue()).toBe("codex");
  });
}, 15000);

test("left arrow returns from a sub-session to its parent without selecting it", async () => {
  await withDesk(async (page, pan) => {
    await seed(pan);
    const parent = row(page, "root work");
    await parent.press("ArrowRight");
    await row(page, "sub work").press("ArrowLeft");
    expect(await parent.evaluate((el) => el.matches(":focus"))).toBe(true);
    expect(await parent.getAttribute("aria-current")).toBe("false");
    await page.keyboard.press("ArrowLeft");
    expect(await parent.getAttribute("aria-expanded")).toBe("false");
  });
}, 15000);

test("option j and k cross group headers with the sidebar hidden", async () => {
  await withDesk(async (page, pan) => {
    for (const title of ["first", "second"]) {
      await pan.start({
        agents: [{ profile: "codex" }, { profile: "agy" }],
        cwd: "/studio",
        text: "FAST pair",
        title,
      });
    }
    await page.getByRole("button", { name: "groups", exact: true }).click();
    const groups = list(page).locator(".group");
    const before = groups.first().locator(".row").last();
    const after = groups.nth(1).locator(".row").first();
    const previous = await before.getAttribute("data-id");
    const next = await after.getAttribute("data-id");
    await before.press("ArrowDown");
    expect(await groups.nth(1).locator(".folder:focus").count()).toBe(1);
    await before.click();
    await page.getByLabel("copy session ID " + previous).waitFor();
    await page.keyboard.press("Meta+b");
    await list(page).waitFor({ state: "hidden" });
    await page.keyboard.press("Alt+j");
    await page.getByLabel("copy session ID " + next).waitFor();
    await page.keyboard.press("Alt+k");
    await page.getByLabel("copy session ID " + previous).waitFor();
    expect(await list(page).isVisible()).toBe(false);
  });
}, 15000);
