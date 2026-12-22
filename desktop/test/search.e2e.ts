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

async function inView(page: Page, text: string) {
  await page.waitForFunction((wanted) => {
    const rows = [...document.querySelectorAll(".thread-history article")];
    const row = rows.find((element) => element.textContent?.includes(wanted));
    const pane = document.querySelector(".thread-scroll")?.getBoundingClientRect();
    const box = row?.getBoundingClientRect();
    return Boolean(pane && box && box.top >= pane.top && box.bottom <= pane.bottom);
  }, text);
}
