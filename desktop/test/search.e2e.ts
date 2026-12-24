import { expect, test } from "bun:test";

import type { Page } from "playwright-core";

import type { Item, NativeSession } from "../../src/types.ts";
import { fakeDrivers, type FakeWorld } from "../../test/fake-driver.ts";
import { withDesk } from "./harness.ts";

function message(id: string, kind: "user" | "assistant", text: string, at: number): Item {
  return { id, kind, text, at };
}

function save(world: FakeWorld, key: string, session: Partial<NativeSession>, items: Item[]) {
  world.saved.set(key, {
    session: {
      nativeId: key.slice(key.indexOf(":") + 1),
      title: "saved",
      lastMessage: "",
      cwd: "/studio",
      updatedAt: Date.now(),
      model: null,
      effort: null,
      context: null,
      busyElsewhere: false,
      ...session,
    },
    items,
  });
}

/** A long Claude session with the phrase in its oldest messages, and a short Codex one. */
function seeded() {
  const { world, drivers } = fakeDrivers();
  const at = Date.now() - 600_000;
  const filler = Array.from({ length: 60 }, (_, index) =>
    message(
      `f${index}`,
      index % 2 ? "assistant" : "user",
      `chapter ${index}\n\n${"x ".repeat(300)}`,
      at + index + 2,
    ),
  );
  save(world, "claude:c1", { title: "Login fix", updatedAt: at + 100 }, [
    message("u", "user", "Why does the **Kettle Flag** break login?", at),
    message(
      "a",
      "assistant",
      "It is read too early.\n\nThe kettle flag loads before config.",
      at + 1,
    ),
    ...filler,
  ]);
  save(world, "codex:x1", { title: "Flag audit", updatedAt: at }, [
    message("q", "user", "Audit every KETTLE FLAG read", at),
    message("r", "assistant", "No other reads.", at + 1),
  ]);
  return drivers;
}

test("search every provider's transcripts and open a hit at its message", async () => {
  await withDesk(async (page) => {
    await page.keyboard.press("Alt+Meta+KeyF");
    const search = page.getByRole("combobox", { name: "search transcripts" });
    await search.fill("kettle flag");
    const hits = page.getByRole("listbox", { name: "matching messages" }).getByRole("option");
    await hits.nth(2).waitFor();
    expect(await hits.locator("b").allInnerTexts()).toEqual([
      "Login fix",
      "Login fix",
      "Flag audit",
    ]);
    expect(await hits.locator("mark").allInnerTexts()).toEqual([
      "Kettle Flag",
      "kettle flag",
      "KETTLE FLAG",
    ]);
    expect(await hits.nth(1).innerText()).toContain("It is read too early. The kettle flag loads");
    await search.press("Enter");
    await page.getByRole("heading", { name: "Login fix" }).waitFor();
    const find = page.getByRole("searchbox", { name: "find in transcript" });
    expect(await find.inputValue()).toBe("Kettle Flag");
    await page.getByText("2/2", { exact: true }).waitFor();
    await inView(page, "Why does the");
    await find.press("Escape");
    await page.getByRole("textbox", { name: "message" }).press("Meta+f");
    expect(await find.inputValue()).toBe("");
    await find.press("Escape");

    await page.keyboard.press("Alt+Meta+KeyF");
    await search.fill("kettle flag");
    await hits.nth(2).click();
    await page.getByRole("heading", { name: "Flag audit" }).waitFor();
    expect(await find.inputValue()).toBe("KETTLE FLAG");
    await page.getByText("1/1", { exact: true }).waitFor();
  }, seeded());
}, 20000);

/**
 * 300 sessions newer than two old ones whose replies hold the phrase only in their Markdown source; "Cache notes"
 * also ends with a reply that shows it as code.
 */
function seededMarkdown() {
  const { world, drivers } = fakeDrivers();
  const at = Date.now() - 600_000;
  for (let index = 0; index < 300; index++) {
    save(world, `codex:n${index}`, { title: `newer ${index}`, updatedAt: at + 1000 + index }, []);
  }
  const filler = Array.from({ length: 60 }, (_, index) =>
    message(`f${index}`, "assistant", `chapter ${index}\n\n${"x ".repeat(300)}`, at + index + 2),
  );
  save(world, "claude:c1", { title: "Cache notes", updatedAt: at + 100 }, [
    message("b", "assistant", "The **kettle** flag reads a stale cache.", at),
    ...filler,
    message("c", "assistant", "Type `kettle** flag` to find it.", at + 90),
  ]);
  save(world, "claude:c2", { title: "Bold only", updatedAt: at }, [
    message("o", "assistant", "Only the **kettle** flag is bold here.", at),
  ]);
  return drivers;
}

test("a hit only the Markdown source holds, in a session older than 300 others, opens at its message", async () => {
  await withDesk(async (page) => {
    await page.keyboard.press("Alt+Meta+KeyF");
    const search = page.getByRole("combobox", { name: "search transcripts" });
    await search.fill("kettle** flag");
    const hits = page.getByRole("listbox", { name: "matching messages" }).getByRole("option");
    await hits.nth(2).waitFor();
    expect(await hits.locator("b").allInnerTexts()).toEqual([
      "Cache notes",
      "Cache notes",
      "Bold only",
    ]);
    await search.press("Enter");
    await page.getByRole("heading", { name: "Cache notes" }).waitFor();
    const find = page.getByRole("searchbox", { name: "find in transcript" });
    expect(await find.inputValue()).toBe("kettle** flag");
    await page.getByText("2/2", { exact: true }).waitFor();
    await inView(page, "reads a stale cache");
    await find.press("Enter");
    await page.getByText("1/2", { exact: true }).waitFor();
    await inView(page, "to find it");
    await find.press("Escape");

    await page.keyboard.press("Alt+Meta+KeyF");
    await search.fill("kettle** flag");
    await hits.nth(2).click();
    await page.getByRole("heading", { name: "Bold only" }).waitFor();
    await page.getByText("1/1", { exact: true }).waitFor();
    await inView(page, "is bold here");
  }, seededMarkdown());
}, 30000);

function chapters(count: number, at: number) {
  return Array.from({ length: count }, (_, index) =>
    message(`f${index}`, "assistant", `chapter ${index}\n\n${"x ".repeat(300)}`, at + index + 2),
  );
}

async function openHit(page: Page, query: string, nth: number) {
  await page.keyboard.press("Alt+Meta+KeyF");
  await page.getByRole("combobox", { name: "search transcripts" }).fill(query);
  const hits = page.getByRole("listbox", { name: "matching messages" }).getByRole("option");
  await hits.nth(nth).waitFor();
  await hits.nth(nth).click();
}

async function frames(page: Page) {
  await page.evaluate(async () => {
    for (let index = 0; index < 4; index++) {
      await new Promise(requestAnimationFrame);
    }
  });
}

test("a hit in the shown session holds its message through new output; picking it again resets find", async () => {
  const { world, drivers } = fakeDrivers();
  const at = Date.now() - 600_000;
  save(world, "claude:c1", { title: "Login fix", updatedAt: at + 100 }, [
    message("u", "user", "Why does the Kettle Flag break login?", at),
    ...chapters(60, at),
  ]);
  await withDesk(async (page) => {
    await openHit(page, "kettle flag", 0);
    const find = page.getByRole("searchbox", { name: "find in transcript" });
    await page.getByText("1/1", { exact: true }).waitFor();
    await find.press("Escape");
    const composer = page.getByRole("textbox", { name: "message" });
    await composer.fill("ping kettle flag");
    await composer.press("Enter");
    await page.getByText("claude heard: ping kettle flag").waitFor();
    await inView(page, "claude heard: ping");

    await openHit(page, "kettle flag", 1);
    expect(await find.inputValue()).toBe("kettle flag");
    await inView(page, "ping kettle flag");
    const sink = world.sinks.get("claude:c1")!;
    sink({ type: "item", item: message("s", "assistant", "STREAMED", Date.now()) });
    for (let index = 0; index < 6; index++) {
      sink({ type: "delta", itemId: "s", text: ` ${"y ".repeat(200)}\n\n` });
      await frames(page);
    }
    await page.getByText(/^STREAMED/u).waitFor({ state: "attached" });
    await frames(page);
    await inView(page, "ping kettle flag", 200);
    await page.getByRole("button", { name: "jump to latest" }).waitFor();

    await find.fill("chapter 59");
    await page.getByText("1/1", { exact: true }).waitFor();
    await openHit(page, "kettle flag", 1);
    expect(await find.inputValue()).toBe("kettle flag");
    await page.getByText("2/3", { exact: true }).waitFor();
    await inView(page, "ping kettle flag");

    await find.press("Alt+t");
    await page.getByRole("region", { name: "timeline" }).waitFor();
    await page.keyboard.press("Meta+f");
    expect(await find.inputValue()).toBe("");
    await find.press("Escape");
    await openHit(page, "kettle flag", 0);
    expect(await find.inputValue()).toBe("Kettle Flag");
    await find.press("Meta+f");
    expect(await find.inputValue()).toBe("");
  }, drivers);
}, 30000);

test("hits alike in speaker, time and excerpt open their own messages, oldest first", async () => {
  const { world, drivers } = fakeDrivers();
  const at = Date.now() - 600_000;
  save(world, "agy:g1", { title: "Twins", updatedAt: at }, [
    message("t1", "assistant", "The kettle flag is set.", at),
    ...chapters(30, at),
    message("t2", "assistant", "The kettle flag is set.", at),
  ]);
  await withDesk(async (page) => {
    await openHit(page, "kettle flag", 1);
    await page.getByRole("heading", { name: "Twins" }).waitFor();
    await page.getByText("1/2", { exact: true }).waitFor();
    await openHit(page, "kettle flag", 0);
    await page.getByText("2/2", { exact: true }).waitFor();
    await openHit(page, "kettle flag", 1);
    await page.getByText("1/2", { exact: true }).waitFor();
  }, drivers);
}, 20000);

async function until(check: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition never held");
    await Bun.sleep(20);
  }
}

test("typing while a search runs searches again only for the latest text", async () => {
  const { world, drivers } = fakeDrivers();
  const at = Date.now() - 600_000;
  save(world, "claude:c1", { title: "Login fix", updatedAt: at }, [
    message("u", "user", "Why does the Kettle Flag break login?", at),
  ]);
  const asked: string[] = [];
  let release = () => {};
  const scan = drivers.claude.search;
  drivers.claude.search = async (wanted) => {
    asked.push(wanted.text);
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return scan(wanted);
  };
  await withDesk(async (page) => {
    await page.keyboard.press("Alt+Meta+KeyF");
    const search = page.getByRole("combobox", { name: "search transcripts" });
    await search.pressSequentially("ke");
    await until(() => asked.length === 1);
    await search.pressSequentially("t");
    await Bun.sleep(400);
    await search.pressSequentially("tle");
    await Bun.sleep(400);
    expect(asked).toEqual(["ke"]);
    release();
    await until(() => asked.length === 2);
    expect(asked).toEqual(["ke", "kettle"]);
    release();
    const hits = page.getByRole("listbox", { name: "matching messages" }).getByRole("option");
    await hits.first().waitFor();
    expect(await hits.locator("mark").allInnerTexts()).toEqual(["Kettle"]);
    await Bun.sleep(400);
    expect(asked).toEqual(["ke", "kettle"]);
  }, drivers);
}, 20000);

test("hits that differ only in case, or hold one another, open their own messages", async () => {
  const { world, drivers } = fakeDrivers();
  const at = Date.now() - 600_000;
  save(world, "agy:g1", { title: "Case", updatedAt: at + 10 }, [
    message("m1", "assistant", "The Kettle Flag is set.", at),
    ...chapters(30, at),
    message("m2", "assistant", "The kettle flag is set.", at),
  ]);
  save(world, "agy:g2", { title: "Substring", updatedAt: at }, [
    message("m3", "assistant", "Check the kettle flag first.", at),
    ...chapters(30, at),
    message("m4", "assistant", "the kettle flag", at),
  ]);
  await withDesk(async (page) => {
    await openHit(page, "kettle flag", 1);
    await page.getByRole("heading", { name: "Case" }).waitFor();
    await page.getByText("1/2", { exact: true }).waitFor();
    await openHit(page, "kettle flag", 3);
    await page.getByRole("heading", { name: "Substring" }).waitFor();
    await page.getByText("1/2", { exact: true }).waitFor();
    await openHit(page, "kettle flag", 2);
    await page.getByText("2/2", { exact: true }).waitFor();
  }, drivers);
}, 20000);

test("text typed while a search ran is not searched once the query is cleared or search closes", async () => {
  const { world, drivers } = fakeDrivers();
  const at = Date.now() - 600_000;
  save(world, "claude:c1", { title: "Login fix", updatedAt: at }, [
    message("u", "user", "Why does the Kettle Flag break login?", at),
  ]);
  const asked: string[] = [];
  let release = () => {};
  const scan = drivers.claude.search;
  drivers.claude.search = async (wanted) => {
    asked.push(wanted.text);
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return scan(wanted);
  };
  await withDesk(async (page) => {
    await page.keyboard.press("Alt+Meta+KeyF");
    const search = page.getByRole("combobox", { name: "search transcripts" });
    await search.pressSequentially("ke");
    await until(() => asked.length === 1);
    await search.pressSequentially("ttle");
    await Bun.sleep(400);
    await search.fill("k");
    release();
    await Bun.sleep(400);
    expect(asked).toEqual(["ke"]);

    await search.fill("kettle");
    await until(() => asked.length === 2);
    await search.pressSequentially(" flag");
    await Bun.sleep(400);
    await search.press("Escape");
    await search.waitFor({ state: "detached" });
    release();
    await Bun.sleep(400);
    expect(asked).toEqual(["ke", "kettle"]);
  }, drivers);
}, 20000);

async function inView(page: Page, text: string, timeout = 4000) {
  await page.waitForFunction(
    (wanted) => {
      const rows = [...document.querySelectorAll(".thread-history article")];
      const row = rows.find((element) => element.textContent?.includes(wanted));
      const pane = document.querySelector(".thread-scroll")?.getBoundingClientRect();
      const box = row?.getBoundingClientRect();
      return Boolean(pane && box && box.top >= pane.top && box.bottom <= pane.bottom);
    },
    text,
    { timeout },
  );
}

test("hits of the previous query cannot be opened while a new one is searched", async () => {
  const { world, drivers } = fakeDrivers();
  const at = Date.now() - 600_000;
  save(world, "claude:c1", { title: "Login fix", updatedAt: at }, [
    message("u", "user", "Why does the Kettle Flag break login?", at),
  ]);
  save(world, "claude:c2", { title: "Teapot", updatedAt: at }, [
    message("t", "user", "Polish the teapot", at),
  ]);
  const scan = drivers.claude.search;
  let gate = Promise.resolve();
  drivers.claude.search = async (wanted) => {
    await gate;
    return scan(wanted);
  };
  await withDesk(async (page) => {
    await page.keyboard.press("Alt+Meta+KeyF");
    const search = page.getByRole("combobox", { name: "search transcripts" });
    const hits = page.getByRole("listbox", { name: "matching messages" }).getByRole("option");
    await search.fill("kettle");
    await hits.getByText("Login fix").waitFor();
    let release!: () => void;
    gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await search.fill("teapot");
    await search.press("Enter");
    expect(await hits.first().isDisabled()).toBe(true);
    expect(await search.isVisible()).toBe(true);
    release();
    await hits.getByText("Teapot", { exact: true }).waitFor();
    await search.press("Enter");
    await page.getByRole("heading", { name: "Teapot" }).waitFor();
  }, drivers);
}, 15000);
