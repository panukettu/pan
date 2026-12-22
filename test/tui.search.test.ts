import { afterEach, expect, spyOn, test } from "bun:test";
import { rmSync } from "node:fs";

import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";

import { TuiApp } from "../src/tui/app.ts";
import type { Item } from "../src/types.ts";
import { fakePan, type Seed, tempHome } from "./tui-harness.ts";

interface Rig {
  home: string;
  pan: ReturnType<typeof fakePan>["pan"];
  t: TestRendererSetup;
  done: Promise<void>;
}

const rigs: Rig[] = [];

afterEach(async () => {
  for (const { t, done, pan, home } of rigs.splice(0)) {
    t.mockInput.pressCtrlC();
    t.mockInput.pressCtrlC();
    await done;
    await pan.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});

function filler(): Item[] {
  return Array.from({ length: 60 }, (_, i) => ({
    id: `f${i}`,
    at: 3000 + i,
    kind: "assistant",
    text: `filler reply ${i}`,
  }));
}

const LOGIN_FIX: Seed = {
  provider: "claude",
  session: { title: "Login fix", updatedAt: 1000 },
  items: [
    { id: "q", at: 1000, kind: "user", text: "Why does the Kettle Flag break login?" },
    { id: "a", at: 2000, kind: "assistant", text: "The kettle flag reads a stale cache." },
    ...filler(),
  ],
};

const FLAG_AUDIT: Seed = {
  provider: "codex",
  session: { title: "Flag audit", updatedAt: 9000 },
  items: [{ id: "x", at: 9000, kind: "assistant", text: "KETTLE FLAG is unused elsewhere." }],
};

/** More sessions than the list holds, each newer than the seeded ones. */
function newerSessions(): Seed[] {
  return Array.from({ length: 300 }, (_, i) => ({
    provider: "codex",
    session: { title: `newer ${i}`, updatedAt: 20_000 + i },
    items: [{ id: "n", at: 1, kind: "assistant", text: `newer session ${i}` }],
  }));
}

/** The bold reply holds the phrase only in its Markdown source; the last one shows it as code. */
const CACHE_NOTES: Seed = {
  provider: "claude",
  session: { title: "Cache notes", updatedAt: 9000 },
  items: [
    { id: "b", at: 1000, kind: "assistant", text: "The **kettle** flag reads a stale cache." },
    ...filler(),
    { id: "c", at: 5000, kind: "assistant", text: "Type `kettle** flag` to find it." },
  ],
};

async function rig(seed: Seed[] = [LOGIN_FIX, FLAG_AUDIT], ready = "is unused elsewhere") {
  const home = tempHome("tui-search-");
  const { pan } = fakePan(home, seed);
  const t = await createTestRenderer({ width: 110, height: 30, exitOnCtrlC: false });
  const app = new TuiApp(
    pan,
    t.renderer,
    {
      ...pan.config,
      cwd: home,
      remote: null,
      filter: "",
      store: { categorized: false, categories: {}, categoryColors: {} },
      saveConfig: async () => {},
      saveStore: async () => {},
    },
    {
      title: () => {},
      bell: () => {},
      status: () => {},
      beside: null,
      clipboardImage: async () => null,
    },
  );
  const r = { home, pan, t, done: app.run() };
  rigs.push(r);
  await shown(r, (f) => f.includes(ready));
  return r;
}

async function shown({ t }: Rig, check: (frame: string) => boolean) {
  const deadline = Date.now() + 2500;
  let frame = "";
  do {
    await Bun.sleep(55);
    await t.renderOnce();
    frame = t.captureCharFrame();
    if (check(frame)) return frame;
  } while (Date.now() < deadline);
  throw new Error(`Frame never matched\n${frame}`);
}

function rowWith(frame: string, text: string) {
  return frame.split("\n").find((line) => line.includes(text)) ?? "";
}

test("search lists matching messages of every session and opens the picked one at its message", async () => {
  const r = await rig();
  const keys = r.t.mockInput;
  keys.pressKey("S");
  await shown(r, (f) => f.includes("search ›"));
  await keys.typeText("kettle flag");
  const listed = await shown(
    r,
    (f) => f.includes("1/3") && /› Flag audit +codex +KETTLE FLAG is unused elsewhere\./u.test(f),
  );
  expect(listed).toMatch(/ {2}Login fix +you +Why does the Kettle Flag break login\?/u);
  expect(listed).toMatch(/ {2}Login fix +claude +The kettle flag reads a stale cache\./u);

  keys.pressArrow("down");
  await shown(r, (f) => f.includes("2/3") && /› Login fix +you/u.test(f));
  keys.pressEnter();
  const opened = await shown(r, (f) => f.includes("find ›") && f.includes("2/2"));
  expect(opened).toContain("Why does the Kettle Flag break login?");
  expect(rowWith(opened, "find ›")).toContain("Kettle Flag");
  expect(opened).not.toContain("filler reply 59");

  keys.pressEscape();
  await shown(r, (f) => !f.includes("find ›"));
  keys.pressKey("f");
  const find = await shown(r, (f) => f.includes("find ›"));
  expect(rowWith(find, "find ›")).toContain("0/0");
});

test("/search opens the same search and reports no matches", async () => {
  const r = await rig();
  const keys = r.t.mockInput;
  keys.pressTab();
  await keys.typeText("/search");
  keys.pressEnter();
  await shown(r, (f) => f.includes("search ›"));
  await keys.typeText("absent phrase");
  await shown(r, (f) => f.includes("absent phrase") && f.includes("0/0"));
  keys.pressEscape();
  await shown(r, (f) => !f.includes("search ›"));
});

test("a hit in a session older than the listed ones opens that session and keeps it listed", async () => {
  const r = await rig([LOGIN_FIX, ...newerSessions()], "newer session 299");
  const keys = r.t.mockInput;
  keys.pressKey("S");
  await shown(r, (f) => f.includes("search ›"));
  await keys.typeText("kettle flag");
  await shown(r, (f) => f.includes("1/2") && /› Login fix +you/u.test(f));
  keys.pressEnter();
  const opened = await shown(r, (f) => f.includes("find ›") && f.includes("2/2"));
  expect(opened).toContain("Why does the Kettle Flag break login?");
  expect(rowWith(opened, "│▌")).toContain("Login fix");

  keys.pressEscape();
  await shown(r, (f) => !f.includes("find ›"));
  keys.pressKey("r");
  await Bun.sleep(400);
  const refreshed = await shown(r, (f) => f.includes("Login fix"));
  expect(rowWith(refreshed, "│▌")).toContain("Login fix");
  expect(refreshed).toContain("Why does the Kettle Flag break login?");
});

test("a hit whose text only the Markdown source holds opens at its message, not at a match elsewhere", async () => {
  const r = await rig([CACHE_NOTES], "kettle** flag");
  const keys = r.t.mockInput;
  keys.pressKey("S");
  await shown(r, (f) => f.includes("search ›"));
  await keys.typeText("kettle** flag");
  await shown(
    r,
    (f) => f.includes("1/2") && /› Cache notes +claude +The \*\*kettle\*\* flag/u.test(f),
  );
  keys.pressEnter();
  const opened = await shown(r, (f) => f.includes("find ›") && f.includes("The kettle flag reads"));
  expect(rowWith(opened, "find ›")).toContain("kettle** flag");
  expect(rowWith(opened, "find ›")).toContain("2/2");
  expect(opened).not.toContain("filler reply 59");

  r.t.resize(96, 30);
  await Bun.sleep(200);
  const resized = await shown(r, (f) => f.includes("find ›"));
  expect(resized).toContain("The kettle flag reads");
  expect(rowWith(resized, "find ›")).toContain("2/2");

  keys.pressEnter();
  const stepped = await shown(r, (f) => f.includes("Type kettle** flag to find it."));
  expect(rowWith(stepped, "find ›")).toContain("1/2");
});

/** Agy records no message times: two alike replies can only be told apart by their order. */
const TWINS: Seed = {
  provider: "agy",
  session: { title: "Twins", updatedAt: 9000 },
  items: [
    { id: "t1", at: 1000, kind: "assistant", text: "The kettle flag is set." },
    ...filler(),
    { id: "t2", at: 1000, kind: "assistant", text: "The kettle flag is set." },
  ],
};

test("hits alike in speaker, time and excerpt open their own messages", async () => {
  const r = await rig([TWINS], "filler reply 59");
  const keys = r.t.mockInput;
  keys.pressKey("S");
  await shown(r, (f) => f.includes("search ›"));
  await keys.typeText("kettle flag");
  await shown(r, (f) => f.includes("1/2") && /› Twins/u.test(f));
  keys.pressArrow("down");
  await shown(r, (f) => f.includes("2/2") && /› Twins/u.test(f));
  keys.pressEnter();
  const second = await shown(r, (f) => f.includes("find ›"));
  expect(rowWith(second, "find ›")).toContain("1/2");

  keys.pressEscape();
  await shown(r, (f) => !f.includes("find ›"));
  keys.pressKey("S");
  await shown(r, (f) => f.includes("search ›"));
  await keys.typeText("kettle flag");
  await shown(r, (f) => f.includes("1/2") && /› Twins/u.test(f));
  keys.pressEnter();
  const first = await shown(r, (f) => f.includes("find ›"));
  expect(rowWith(first, "find ›")).toContain("2/2");
});

test("/search on a host that cannot search says so at once", async () => {
  const r = await rig();
  const info = await r.pan.hostInfo();
  spyOn(r.pan, "hostInfo").mockImplementation(async () => {
    await Bun.sleep(150);
    return { ...info, capabilities: ["files"] };
  });
  const keys = r.t.mockInput;
  keys.pressTab();
  await keys.typeText("/search");
  keys.pressEnter();
  await shown(r, (f) => f.includes("this host cannot search transcripts"));
});

test("typing while a search runs searches again only for the latest text", async () => {
  const r = await rig();
  const asked: string[] = [];
  let release = () => {};
  const scan = r.pan.searchTranscripts.bind(r.pan);
  spyOn(r.pan, "searchTranscripts").mockImplementation(async (query) => {
    asked.push(query.query);
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return scan(query);
  });
  const keys = r.t.mockInput;
  keys.pressKey("S");
  await shown(r, (f) => f.includes("search ›"));
  await keys.typeText("ke");
  await shown(r, () => asked.length === 1);
  await keys.typeText("t");
  await Bun.sleep(300);
  await keys.typeText("tle");
  await Bun.sleep(300);
  expect(asked).toEqual(["ke"]);
  release();
  await shown(r, () => asked.length === 2);
  expect(asked).toEqual(["ke", "kettle"]);
  release();
  const listed = await shown(r, (f) => f.includes("1/3"));
  expect(rowWith(listed, "search ›")).toContain("kettle");
  await Bun.sleep(300);
  expect(asked).toEqual(["ke", "kettle"]);
});
