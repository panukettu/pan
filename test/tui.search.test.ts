import { afterEach, expect, spyOn, test } from "bun:test";
import { rmSync } from "node:fs";

import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";

import { TuiApp } from "../src/tui/app.ts";
import type { Item } from "../src/types.ts";
import { fakePan, gate as heldReply, type Seed, tempHome } from "./tui-harness.ts";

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
      openLink: async () => {},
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
  expect(rowWith(refreshed, "│▌")).toContain("filler reply 59");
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

/** Untimed replies that a case-blind search can't tell apart: another case, and one holding the other. */
const LOOKALIKES: Seed[] = [
  {
    provider: "agy",
    session: { title: "Case", updatedAt: 9000 },
    items: [
      { id: "m1", at: 1000, kind: "assistant", text: "The Kettle Flag is set." },
      ...filler(),
      { id: "m2", at: 1000, kind: "assistant", text: "The kettle flag is set." },
    ],
  },
  {
    provider: "agy",
    session: { title: "Substring", updatedAt: 8000 },
    items: [
      { id: "m3", at: 1000, kind: "assistant", text: "Check the kettle flag first." },
      ...filler(),
      { id: "m4", at: 1000, kind: "assistant", text: "the kettle flag" },
    ],
  },
];

async function pickHit(r: Rig, query: string, index: number) {
  const keys = r.t.mockInput;
  keys.pressKey("S");
  await shown(r, (f) => f.includes("search ›"));
  await keys.typeText(query);
  await shown(r, (f) => /search ›.* 1\/\d+ /u.test(f));
  for (let i = 0; i < index; i++) keys.pressArrow("down");
  await shown(r, (f) => rowWith(f, "search ›").includes(` ${index + 1}/`));
  keys.pressEnter();
}

test("hits that differ only in case, or hold one another, open their own messages", async () => {
  const r = await rig(LOOKALIKES, "filler reply 59");
  await pickHit(r, "kettle flag", 1);
  const lower = await shown(
    r,
    (f) => f.includes("find ›") && f.includes("The kettle flag is set."),
  );
  expect(rowWith(lower, "find ›")).toContain("1/2");
  r.t.mockInput.pressEscape();
  await shown(r, (f) => !f.includes("find ›"));
  await pickHit(r, "kettle flag", 3);
  const inner = await shown(r, (f) => f.includes("find ›") && f.includes("Substring"));
  expect(rowWith(inner, "find ›")).toContain("1/2");
});

/** Holds each search until released; `fail` makes the held one reject. */
function gate(r: Rig) {
  const asked: string[] = [];
  const held = { release: () => {}, fail: false };
  const scan = r.pan.searchTranscripts.bind(r.pan);
  spyOn(r.pan, "searchTranscripts").mockImplementation(async (query) => {
    asked.push(query.query);
    await new Promise<void>((resolve) => {
      held.release = resolve;
    });
    if (held.fail) {
      held.fail = false;
      throw new Error("search went away");
    }
    return scan(query);
  });
  return { asked, held };
}

test("closing search drops the text typed while a search ran", async () => {
  const r = await rig();
  const { asked, held } = gate(r);
  const keys = r.t.mockInput;
  keys.pressKey("S");
  await shown(r, (f) => f.includes("search ›"));
  await keys.typeText("ke");
  await shown(r, () => asked.length === 1);
  await keys.typeText("ttle");
  await Bun.sleep(300);
  keys.pressEscape();
  await shown(r, (f) => !f.includes("search ›"));
  held.release();
  await Bun.sleep(300);
  expect(asked).toEqual(["ke"]);
});

test("a search that fails still searches the text typed meanwhile", async () => {
  const r = await rig();
  const { asked, held } = gate(r);
  const keys = r.t.mockInput;
  keys.pressKey("S");
  await shown(r, (f) => f.includes("search ›"));
  await keys.typeText("ke");
  await shown(r, () => asked.length === 1);
  await keys.typeText("ttle");
  await Bun.sleep(300);
  held.fail = true;
  held.release();
  await shown(r, () => asked.length === 2);
  held.release();
  const listed = await shown(r, (f) => f.includes("1/3"));
  expect(listed).not.toContain("search went away");
  expect(asked).toEqual(["ke", "kettle"]);
});

test("moving the selection while a hit's session is being listed keeps it and opens no find", async () => {
  const r = await rig([LOGIN_FIX, ...newerSessions()], "newer session 299");
  const all = await r.pan.sessions({ limit: 1000 });
  const login = all.find((s) => s.title === "Login fix")!.id;
  let release = () => {};
  const list = r.pan.sessions.bind(r.pan);
  spyOn(r.pan, "sessions").mockImplementation(async (query) => {
    if (query?.keep === login) {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }
    return list(query);
  });
  await pickHit(r, "kettle flag", 0);
  await Bun.sleep(200);
  r.t.mockInput.pressKey("j");
  await shown(r, (f) => rowWith(f, "│▌").includes("newer 298"));
  release();
  await Bun.sleep(400);
  const frame = await shown(r, (f) => rowWith(f, "│▌").includes("newer 298"));
  expect(frame).not.toContain("find ›");
});

test("a session started while a hit's session is being listed stays in the list", async () => {
  const r = await rig([LOGIN_FIX, ...newerSessions()], "newer session 299");
  const all = await r.pan.sessions({ limit: 1000 });
  const login = all.find((s) => s.title === "Login fix")!.id;
  const reply = heldReply();
  const list = r.pan.sessions.bind(r.pan);
  spyOn(r.pan, "sessions").mockImplementation(async (query) => {
    const sessions = structuredClone(await list(query));
    if (query?.keep) await reply.opened;
    return sessions;
  });
  r.t.mockInput.pressKey("r");
  await pickHit(r, "kettle flag", 0);
  await Bun.sleep(200);
  await r.pan.start({ agents: [{ profile: "agy" }], cwd: r.home, text: "FAST started meanwhile" });
  await shown(r, (f) => f.includes("FAST started"));
  expect(r.pan.sessions).toHaveBeenCalledWith(expect.objectContaining({ keep: login }));
  reply.open();
  const opened = await shown(r, (f) => f.includes("find ›"));
  expect(opened).toContain("sessions (302)");
});

test("a hit whose session fails to load opens no find", async () => {
  const r = await rig();
  const all = await r.pan.sessions();
  const login = all.find((s) => s.title === "Login fix")!.id;
  const detail = r.pan.detail.bind(r.pan);
  spyOn(r.pan, "detail").mockImplementation(async (id, owner) => {
    if (id === login) throw new Error("history unreadable");
    return detail(id, owner);
  });
  await pickHit(r, "kettle flag", 1);
  const frame = await shown(r, (f) => f.includes("history unreadable"));
  expect(frame).not.toContain("find ›");
});
