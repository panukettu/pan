import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";

import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";

import { TuiApp } from "../src/tui/app.ts";
import { TONE, type Tone } from "../src/tui/theme.ts";
import type { RemoteHost } from "../src/types.ts";
import { fakePan, tempHome } from "./tui-harness.ts";

interface Rig {
  home: string;
  cwd: string;
  pan: ReturnType<typeof fakePan>["pan"];
  t: TestRendererSetup;
  done: Promise<void>;
}

const rigs: Rig[] = [];
const remote: RemoteHost = { alias: "build", homeDir: "/srv/build", username: "tester" };

afterEach(async () => {
  for (const { t, done, pan, home } of rigs.splice(0)) {
    t.mockInput.pressCtrlC();
    t.mockInput.pressCtrlC();
    await done;
    await pan.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});

async function rig(host: RemoteHost | null = null) {
  const home = tempHome("tui-files-");
  const cwd = path.join(host?.homeDir ?? home, "project");
  if (!host) mkdirSync(cwd);
  const { pan } = fakePan(home, [
    {
      provider: "codex",
      session: { cwd, title: "working" },
      items: [{ id: "reply", at: 1, kind: "assistant", text: "saved reply" }],
    },
  ]);
  const t = await createTestRenderer({ width: 96, height: 28, exitOnCtrlC: false });
  const app = new TuiApp(
    pan,
    t.renderer,
    {
      ...pan.config,
      cwd: home,
      remote: host,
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
  const r = { home, cwd, pan, t, done: app.run() };
  rigs.push(r);
  await shown(r, "saved reply");
  return r;
}

async function shown({ t }: Rig, text: string) {
  const deadline = Date.now() + 1800;
  let frame = "";
  do {
    await Bun.sleep(55);
    await t.renderOnce();
    frame = t.captureCharFrame();
    if (frame.includes(text)) return frame;
  } while (Date.now() < deadline);
  throw new Error(`Missing ${text}\n${frame}`);
}

function colored({ t }: Rig, text: string, tone: Tone) {
  const spans = t.captureSpans().lines.flatMap((line) => line.spans);
  expect(spans.some((span) => span.text.includes(text) && span.fg.equals(tone.color))).toBe(true);
}

function git(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(
    [
      "git",
      "-c",
      "user.name=Test",
      "-c",
      "user.email=t@example.org",
      "-c",
      "commit.gpgSign=false",
      ...args,
    ],
    { cwd },
  );
  if (result.exitCode) throw new Error(result.stderr.toString());
}

function toggle({ t }: Rig) {
  t.mockInput.pressKey("x", { ctrl: true });
}

const pageDown = "\u001b[6~";
const pageUp = "\u001b[5~";

test("files opens as a bordered widget beside the transcript without hiding it", async () => {
  const r = await rig();
  await Bun.write(path.join(r.cwd, "alpha.txt"), "hello");
  toggle(r);
  const frame = await shown(r, "alpha.txt");
  expect(frame).toContain("saved reply");
  expect(frame).toContain("╭─ Files ");
  expect(frame).toContain("╰─ project ");
  expect(frame.indexOf("saved reply")).toBeLessThan(frame.indexOf("alpha.txt"));
  toggle(r);
  await Bun.sleep(100);
  await r.t.renderOnce();
  const closed = r.t.captureCharFrame();
  expect(closed).toContain("saved reply");
  expect(closed).not.toContain("╭─ Files ");
  expect(closed).not.toContain("alpha.txt");
});

test("/files browses directories first, remembers the folder across tabs and returns to the composer", async () => {
  const r = await rig();
  const keys = r.t.mockInput;
  git(r.cwd, "init", "-q");
  mkdirSync(path.join(r.cwd, "src", "sub"), { recursive: true });
  await Bun.write(path.join(r.cwd, "a.txt"), "root");
  await Bun.write(path.join(r.cwd, "src", "note.txt"), "inside");
  keys.pressTab();
  await keys.typeText("/files");
  keys.pressEnter();
  const root = await shown(r, "src/");
  expect(root.indexOf("src/")).toBeLessThan(root.indexOf("a.txt"));
  keys.pressArrow("right");
  await shown(r, "project/src");
  keys.pressEnter();
  await shown(r, "empty folder");
  keys.pressBackspace();
  await shown(r, "note.txt");
  git(r.cwd, "add", ".");
  git(r.cwd, "commit", "-qm", "base");
  keys.pressTab();
  await shown(r, "no changes");
  keys.pressTab();
  await shown(r, "project/src");
  keys.pressArrow("left");
  await shown(r, "a.txt");
  keys.pressArrow("left");
  await shown(r, "saved reply");
  await keys.typeText("draft");
  toggle(r);
  await shown(r, "src/");
  toggle(r);
  await keys.typeText("!");
  await shown(r, "draft!");
});

test("file preview scrolls by line and page, refreshes, and escapes back to the same selection", async () => {
  const r = await rig();
  const keys = r.t.mockInput;
  await Bun.write(path.join(r.cwd, "a.txt"), "first");
  const file = path.join(r.cwd, "b.txt");
  await Bun.write(file, Array.from({ length: 60 }, (_, i) => `row-${100 + i}`).join("\n"));
  toggle(r);
  await shown(r, "b.txt");
  keys.pressArrow("down");
  keys.pressEnter();
  await shown(r, "row-100");
  keys.pressKey("j");
  expect(await shown(r, "row-101")).not.toContain("row-100");
  keys.pressArrow("up");
  const first = await shown(r, "row-100");
  const count = first.match(/row-\d+/gu)?.length ?? 0;
  keys.pressKey(pageDown);
  await shown(r, `row-${100 + count}`);
  for (let i = 0; i < 10; i++) keys.pressKey(pageDown);
  expect(await shown(r, "row-159")).not.toContain("row-100");
  for (let i = 0; i < 10; i++) keys.pressKey(pageUp);
  await shown(r, "row-100");
  await Bun.write(file, "updated\u001b[31m preview");
  keys.pressKey("r");
  await shown(r, "updated preview");
  keys.pressEscape();
  await shown(r, "a.txt");
  keys.pressArrow("right");
  await shown(r, "updated preview");
  keys.pressArrow("left");
  await shown(r, "a.txt");
  keys.pressEscape();
  await shown(r, "saved reply");
});

async function changes(cwd: string) {
  git(cwd, "init", "-q");
  await Bun.write(path.join(cwd, "old"), "original\n");
  await Bun.write(path.join(cwd, "gone"), "removed\n");
  git(cwd, "add", ".");
  git(cwd, "commit", "-qm", "base");
  await Bun.write(path.join(cwd, "old"), "indexed\n");
  await Bun.write(path.join(cwd, "added"), "added\n");
  git(cwd, "add", ".");
  rmSync(path.join(cwd, "gone"));
  await Bun.write(path.join(cwd, "old"), "working tree\n");
  await Bun.write(path.join(cwd, "new"), "untracked text\n");
}

test("Changes groups and colors Git status and distinguishes both patches for the same path", async () => {
  const r = await rig();
  const keys = r.t.mockInput;
  await changes(r.cwd);
  toggle(r);
  await shown(r, "added");
  keys.pressTab();
  const frame = await shown(r, "untracked · 1");
  expect(frame).toContain("Changes · 5");
  expect(frame).toMatch(
    /staged · 2.*A added.*M old.*unstaged · 2.*D gone.*M old.*untracked · 1.*\? new/su,
  );
  colored(r, "A", TONE.green);
  colored(r, "M", TONE.yellow);
  colored(r, "D", TONE.red);
  colored(r, "?", TONE.cyan);
  keys.pressKey("j");
  keys.pressEnter();
  await shown(r, "+indexed");
  colored(r, "--- a/old", TONE.subtle);
  colored(r, "+++ b/old", TONE.subtle);
  colored(r, "@@", TONE.cyan);
  colored(r, "-original", TONE.red);
  colored(r, "+indexed", TONE.green);
  keys.pressEscape();
  await shown(r, "staged · 2");
  keys.pressKey("j");
  keys.pressKey("j");
  keys.pressEnter();
  await shown(r, "+working tree");
  keys.pressArrow("left");
  keys.pressKey("j");
  keys.pressEnter();
  await shown(r, "+untracked text");
  colored(r, "+untracked text", TONE.green);
  rmSync(path.join(r.cwd, "new"));
  keys.pressKey("r");
  expect(await shown(r, "staged · 2")).not.toContain("untracked · 1");
});

test("remote reads use the host's session path, distinguish non-repos and block local editing", async () => {
  const r = await rig(remote);
  const keys = r.t.mockInput;
  const list = spyOn(r.pan, "listFolder").mockResolvedValue([
    { name: "remote.txt", directory: false },
  ]);
  const status = spyOn(r.pan, "fileChanges").mockResolvedValue(null);
  const preview = spyOn(r.pan, "previewFile").mockResolvedValue("remote file");
  toggle(r);
  await shown(r, "remote.txt");
  expect(list).toHaveBeenCalledWith({ cwd: r.cwd, path: "" });
  keys.pressEnter();
  await shown(r, "remote file");
  expect(preview).toHaveBeenCalledWith({ cwd: r.cwd, path: "remote.txt", kind: "file" });
  keys.pressKey("o");
  await shown(r, "not supported in remote mode");
  keys.pressTab();
  await shown(r, "not a git repo");
  expect(status).toHaveBeenCalledWith(r.cwd);
  status.mockResolvedValue([{ path: "remote.txt", kind: "unstaged", status: "M" }]);
  preview.mockResolvedValue(Array.from({ length: 80 }, (_, i) => `+line-${100 + i}`).join("\n"));
  keys.pressKey("r");
  await shown(r, "unstaged · 1");
  keys.pressEnter();
  await shown(r, "+line-100");
  expect(preview).toHaveBeenCalledWith({ cwd: r.cwd, path: "remote.txt", kind: "unstaged" });
  keys.pressArrow("down");
  expect(await shown(r, "+line-101")).not.toContain("+line-100");
  keys.pressKey("k");
  await shown(r, "+line-100");
  keys.pressKey(pageDown);
  expect(await shown(r, "remote.txt")).not.toContain("+line-100");
  keys.pressKey(pageUp);
  await shown(r, "+line-100");
});

test("a host without files support gets no file requests through either entry point", async () => {
  const r = await rig();
  const info = await r.pan.hostInfo();
  spyOn(r.pan, "hostInfo").mockResolvedValue({ ...info, capabilities: [] });
  const list = spyOn(r.pan, "listFolder");
  const status = spyOn(r.pan, "fileChanges");
  toggle(r);
  expect(await shown(r, "host does not support files")).toContain("saved reply");
  r.t.mockInput.pressTab();
  await r.t.mockInput.typeText("/files");
  r.t.mockInput.pressEnter();
  expect(await shown(r, "host does not support files")).toContain("saved reply");
  expect(list).not.toHaveBeenCalled();
  expect(status).not.toHaveBeenCalled();
});

test("failed host reads can be retried and a late preview cannot replace the next tab", async () => {
  const r = await rig(remote);
  const keys = r.t.mockInput;
  spyOn(r.pan, "listFolder")
    .mockRejectedValueOnce(new Error("folder unavailable"))
    .mockResolvedValue([{ name: "notes", directory: false }]);
  spyOn(r.pan, "fileChanges").mockResolvedValue([]);
  let release = () => {};
  const delayed = new Promise<string>((resolve) => {
    release = () => resolve("late preview");
  });
  spyOn(r.pan, "previewFile")
    .mockRejectedValueOnce(new Error("file exceeds 256 KiB"))
    .mockReturnValue(delayed);
  toggle(r);
  await shown(r, "folder unavailable");
  keys.pressKey("r");
  await shown(r, "notes");
  keys.pressEnter();
  await shown(r, "file exceeds 256 KiB");
  keys.pressKey("r");
  await shown(r, "loading…");
  keys.pressTab();
  await shown(r, "no changes");
  release();
  expect(await shown(r, "no changes")).not.toContain("late preview");
});

async function editorLog(file: string, value: string) {
  const deadline = Date.now() + 1800;
  const log = Bun.file(file);
  do {
    await Bun.sleep(55);
    if ((await log.exists()) && (await log.text()).trim() === value) return;
  } while (Date.now() < deadline);
  throw new Error(`editor did not receive ${value}`);
}

test("o opens the selected local directory and preview in the configured editor", async () => {
  const r = await rig();
  const keys = r.t.mockInput;
  const folder = path.join(r.cwd, "my folder");
  const file = path.join(folder, "some file.txt");
  mkdirSync(folder);
  await Bun.write(file, "editable file");
  const log = path.join(r.home, "editor.log");
  spyOn(r.t.renderer, "suspend").mockResolvedValue(undefined);
  spyOn(r.t.renderer, "resume").mockResolvedValue(undefined);
  const previous = process.env["VISUAL"];
  process.env["VISUAL"] = `printf '%s' > "${log}"`;
  try {
    toggle(r);
    await shown(r, "my folder/");
    keys.pressKey("o");
    await editorLog(log, folder);
    keys.pressEnter();
    await shown(r, "some file.txt");
    keys.pressEnter();
    await shown(r, "editable file");
    keys.pressKey("o");
    await editorLog(log, file);
  } finally {
    if (previous === undefined) delete process.env["VISUAL"];
    else process.env["VISUAL"] = previous;
  }
});

test("the cursor stays visible in a short pane and a long line rewraps when resized", async () => {
  const r = await rig(remote);
  const keys = r.t.mockInput;
  const entries = Array.from({ length: 60 }, (_, i) => ({
    name: `file-${100 + i}`,
    directory: false,
  }));
  spyOn(r.pan, "listFolder").mockResolvedValue(entries);
  spyOn(r.pan, "previewFile").mockResolvedValue(`${"字".repeat(90)}last word`);
  r.t.resize(42, 17);
  toggle(r);
  await shown(r, "› file-100");
  for (let i = 0; i < 60; i++) keys.pressKey("j");
  const frame = await shown(r, "› file-159");
  expect(frame).not.toContain("file-100");
  keys.pressEnter();
  await shown(r, "字");
  r.t.resize(100, 30);
  await shown(r, "last word");
  keys.pressEscape();
  await shown(r, "› file-159");
});

function wrappedItems(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    id: `m-${i + 1}`,
    at: i + 1,
    kind: "assistant" as const,
    text: `MSG-${String(i + 1).padStart(2, "0")} ${"alpha beta gamma delta ".repeat(6)}`,
  }));
}

function topMessage(frame: string) {
  const match = frame.match(/MSG-\d{2}/u);
  return match?.[0] ?? null;
}

async function longRig(width: number) {
  const home = tempHome("tui-files-scroll-");
  const cwd = path.join(home, "project");
  mkdirSync(cwd);
  const { pan } = fakePan(home, [
    {
      provider: "codex",
      session: { cwd, title: "long" },
      items: wrappedItems(40),
    },
  ]);
  const listeners = new Set<(event: import("../src/types.ts").PanEvent) => void>();
  const subscribe = pan.subscribe.bind(pan);
  const client = Object.assign(Object.create(Object.getPrototypeOf(pan)), pan, {
    subscribe: (listener: (event: import("../src/types.ts").PanEvent) => void) => {
      listeners.add(listener);
      const off = subscribe(listener);
      return () => {
        listeners.delete(listener);
        off();
      };
    },
  }) as typeof pan;
  const emit = (event: import("../src/types.ts").PanEvent) => {
    for (const listener of listeners) listener(event);
  };
  const t = await createTestRenderer({ width, height: 28, exitOnCtrlC: false });
  const app = new TuiApp(
    client,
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
  const r = { home, cwd, pan, emit, t, done: app.run() };
  rigs.push(r);
  await shown(r, "MSG-40");
  return r;
}

test("opening and closing files keeps the top visible message when scrolled up and stays at bottom otherwise", async () => {
  for (const width of [140, 100, 80]) {
    const r = await longRig(width);
    await Bun.write(path.join(r.cwd, "a.txt"), "hi");
    // At bottom: opening and closing files keeps the latest message in view.
    toggle(r);
    expect(await shown(r, "a.txt")).toContain("MSG-40");
    toggle(r);
    await Bun.sleep(100);
    await r.t.renderOnce();
    expect(r.t.captureCharFrame()).toContain("MSG-40");

    // Scroll up ~60% from the top.
    for (let i = 0; i < 6; i++) r.t.mockInput.pressKey(pageUp);
    await Bun.sleep(120);
    await r.t.renderOnce();
    const before = topMessage(r.t.captureCharFrame());
    expect(before).not.toBeNull();
    expect(before).not.toBe("MSG-40");

    toggle(r);
    const opened = await shown(r, "a.txt");
    expect(topMessage(opened)).toBe(before);

    toggle(r);
    await Bun.sleep(120);
    await r.t.renderOnce();
    expect(topMessage(r.t.captureCharFrame())).toBe(before);
  }
});

test("new output hint shows without a shortcut beside files and hides in full-width files", async () => {
  const r = await longRig(96);
  await Bun.write(path.join(r.cwd, "a.txt"), "hi");
  const session = (await r.pan.sessions())[0]!;
  r.t.mockInput.pressKey(pageUp);
  r.t.mockInput.pressKey(pageUp);
  await Bun.sleep(100);
  await r.t.renderOnce();

  toggle(r);
  await shown(r, "a.txt");
  r.emit({
    type: "item",
    sessionId: session.id,
    item: { id: "m-41", at: 99, kind: "assistant", text: "NEWEST" },
  });
  const beside = await shown(r, "↓ new output");
  expect(beside).not.toContain("↓ new output ·");

  r.t.resize(60, 28);
  await Bun.sleep(120);
  await r.t.renderOnce();
  expect(r.t.captureCharFrame()).not.toContain("↓ new output");

  r.t.resize(96, 28);
  const backBeside = await shown(r, "↓ new output");
  expect(backBeside).not.toContain("↓ new output ·");

  toggle(r);
  await shown(r, "↓ new output ·");
});

test("opening files from scrolled /help lands the transcript at the bottom, not at help's scroll row", async () => {
  const r = await longRig(100);
  await Bun.write(path.join(r.cwd, "a.txt"), "hi");
  r.t.mockInput.pressKey("?");
  await shown(r, "keys and commands");
  r.t.mockInput.pressKey(pageDown);
  await Bun.sleep(100);
  await r.t.renderOnce();

  toggle(r);
  const frame = await shown(r, "a.txt");
  expect(frame).toContain("MSG-40");
});
