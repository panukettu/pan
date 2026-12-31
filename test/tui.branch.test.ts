import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";

import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";

import { TuiApp } from "../src/tui/app.ts";
import type { TuiStore } from "../src/tui/state.ts";
import { TONE, type Tone } from "../src/tui/theme.ts";
import { fakePan, tempHome } from "./tui-harness.ts";

interface Rig {
  id: string;
  cwd: string;
  base: string;
  pan: ReturnType<typeof fakePan>["pan"];
  t: TestRendererSetup;
  done: Promise<void>;
  home: string;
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

function git(cwd: string, ...args: string[]) {
  const run = Bun.spawnSync(
    ["git", "-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args],
    { stderr: "pipe" },
  );
  if (run.exitCode) throw new Error(run.stderr.toString());
  return run.stdout.toString().trim();
}

async function commit(cwd: string, file: string, text: string, message: string) {
  await Bun.write(path.join(cwd, file), text);
  git(cwd, "add", "--", file);
  git(cwd, "commit", "-q", "-m", message);
}

async function worker(pan: Rig["pan"], home: string) {
  const repo = path.join(home, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "commit.gpgsign", "false");
  await commit(repo, "a.txt", "one\n", "init");
  const start = { agents: [{ profile: "codex" }], cwd: repo, text: "review me" };
  const { sessions } = await pan.start({ ...start, worktree: "worktree" });
  const { id = "", cwd = "" } = sessions[0] ?? {};
  await commit(cwd, "a.txt", "two\n", "edit a");
  await Bun.write(path.join(cwd, "src/other.txt"), "more\n");
  git(cwd, "add", "src/other.txt");
  await commit(cwd, "src/new.txt", "fresh\n", "add new");
  await Bun.write(path.join(cwd, "draft.txt"), "untracked\n");
  await commit(repo, "base.txt", "moved\n", "base moves");
  return { id, cwd, base: git(repo, "rev-parse", "--short=7", "HEAD~1") };
}

const plain: TuiStore = { categorized: false, categories: {}, categoryColors: {} };

async function rig(store = plain) {
  const home = tempHome("tui-branch-");
  const { pan } = fakePan(home);
  const session = await worker(pan, home);
  const categories = Object.fromEntries(
    Object.values(store.categories).map((name) => [session.id, name]),
  );
  const t = await createTestRenderer({ width: 110, height: 28, exitOnCtrlC: false });
  const app = new TuiApp(
    pan,
    t.renderer,
    {
      ...pan.config,
      cwd: home,
      remote: null,
      filter: "",
      store: { ...store, categories },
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
  const r = { ...session, home, pan, t, done: app.run() };
  rigs.push(r);
  await shown(r, store.categorized ? "work" : "review me");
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

async function hidden({ t }: Rig, text: string) {
  const deadline = Date.now() + 1800;
  let frame = "";
  do {
    await Bun.sleep(55);
    await t.renderOnce();
    frame = t.captureCharFrame();
    if (!frame.includes(text)) return;
  } while (Date.now() < deadline);
  throw new Error(`Still shows ${text}\n${frame}`);
}

function colored({ t }: Rig, text: string, tone: Tone) {
  const spans = t.captureSpans().lines.flatMap((line) => line.spans);
  expect(spans.some((span) => span.text.includes(text) && span.fg.equals(tone.color))).toBe(true);
}

test("Branch reviews a worker's commits against its starting point, apart from uncommitted changes and after its worktree is removed", async () => {
  const r = await rig();
  const keys = r.t.mockInput;
  keys.pressKey("x", { ctrl: true });
  await shown(r, "draft.txt");
  keys.pressTab();
  expect(await shown(r, "untracked · 1")).not.toContain("new.txt");
  keys.pressTab();
  const frame = await shown(r, "files · 3");
  expect(frame).toContain("Branch · 3");
  expect(frame).toContain(`main@${r.base}`);
  expect(frame).toMatch(
    /commits · 2.*add new.*edit a.*files · 3.*M a\.txt.*A src\/new\.txt.*A src\/other\.txt/su,
  );
  expect(frame).not.toContain("draft.txt");
  expect(frame).not.toContain("base.txt");
  keys.pressEnter();
  expect(await shown(r, "+fresh")).not.toContain("+two");
  colored(r, "diff --git a/src/other.txt", TONE.subtle);
  keys.pressEscape();
  await shown(r, "files · 3");
  keys.pressKey("j");
  keys.pressKey("j");
  keys.pressEnter();
  await shown(r, "+two");
  colored(r, "-one", TONE.red);

  rmSync(path.join(r.cwd, "draft.txt"));
  await r.pan.settings({ "worktreeCleanup.release": true });
  await r.pan.release(r.id);
  expect(existsSync(r.cwd)).toBe(false);
  keys.pressKey("r");
  await shown(r, "+two");
  keys.pressEscape();
  await shown(r, "files · 3");
  keys.pressEscape();
  await shown(r, "review me");
  const reads = spyOn(r.pan, "branchReview");
  keys.pressKey("x", { ctrl: true });
  const removed = await shown(r, "commits · 2");
  expect(removed).toContain("Branch · 3");
  expect(removed).not.toContain("Changes");
  expect(removed).not.toContain("o editor");
  keys.pressTab();
  await shown(r, "commits · 2");
  expect(reads).toHaveBeenCalledTimes(1);
});

test("a failing review leaves Files and Changes usable and shows its error on Branch", async () => {
  const r = await rig();
  const keys = r.t.mockInput;
  spyOn(r.pan, "branchReview").mockRejectedValue(new Error("review broke"));
  keys.pressKey("x", { ctrl: true });
  await shown(r, "draft.txt");
  keys.pressTab();
  await shown(r, "untracked · 1");
  keys.pressTab();
  await shown(r, "review broke");
});

test("r refreshes every tab's count, and a branch that is gone leaves no tab behind", async () => {
  const r = await rig();
  const keys = r.t.mockInput;
  keys.pressKey("x", { ctrl: true });
  const opened = await shown(r, "draft.txt");
  expect(opened).toContain("Changes · 1");
  expect(opened).toContain("Branch · 3");
  await Bun.write(path.join(r.cwd, "more.txt"), "more\n");
  await commit(r.cwd, "c.txt", "c\n", "add c");
  keys.pressKey("r");
  const refreshed = await shown(r, "Branch · 4");
  expect(refreshed).toContain("Changes · 2");
  expect(refreshed).toContain("more.txt");
  keys.pressTab();
  keys.pressTab();
  await shown(r, "commits · 3");
  spyOn(r.pan, "branchReview").mockResolvedValue(null);
  keys.pressKey("r");
  const gone = await shown(r, "more.txt");
  expect(gone).not.toContain("Branch");
  keys.pressTab();
  keys.pressTab();
  expect(await shown(r, "more.txt")).not.toContain("Branch");
});

test("a commit's preview names its subject from the start", async () => {
  const r = await rig();
  const keys = r.t.mockInput;
  const subject = `Start of a subject ${"that keeps going ".repeat(8)}to its end`;
  await commit(r.cwd, "c.txt", "c\n", subject);
  keys.pressKey("x", { ctrl: true });
  await shown(r, "draft.txt");
  keys.pressTab();
  keys.pressTab();
  await shown(r, "commits · 3");
  keys.pressEnter();
  expect(await shown(r, "+c")).toContain("commit · Start of a subject");
});

test("Files opened on a category reads no branch", async () => {
  const r = await rig({ categorized: true, categories: { any: "work" }, categoryColors: {} });
  const keys = r.t.mockInput;
  const reads = spyOn(r.pan, "branchReview");
  await shown(r, "work");
  keys.pressKey("x", { ctrl: true });
  await shown(r, "Changes");
  for (const [id] of reads.mock.calls) expect(id).not.toStartWith("category:");
});

test("a failing status read stays on Changes: Files, Branch and previews still read, also for a removed worktree", async () => {
  const r = await rig();
  const keys = r.t.mockInput;
  spyOn(r.pan, "fileChanges").mockRejectedValue(new Error("status broke"));
  keys.pressKey("x", { ctrl: true });
  expect(await shown(r, "draft.txt")).not.toContain("status broke");
  keys.pressKey("r");
  await shown(r, "draft.txt");
  keys.pressTab();
  await shown(r, "status broke");
  keys.pressTab();
  await shown(r, "commits · 2");
  keys.pressEnter();
  await shown(r, "+fresh");
  keys.pressEscape();
  await shown(r, "commits · 2");
  keys.pressEscape();
  await hidden(r, "commits · 2");

  rmSync(path.join(r.cwd, "draft.txt"));
  await r.pan.settings({ "worktreeCleanup.release": true });
  await r.pan.release(r.id);
  keys.pressKey("x", { ctrl: true });
  expect(await shown(r, "commits · 2")).not.toContain("status broke");
  keys.pressEnter();
  await shown(r, "+fresh");
});

test("keys wait for the opening reads, which keep Branch, while close still works", async () => {
  const r = await rig();
  const keys = r.t.mockInput;
  const review = await r.pan.branchReview(r.id);
  const reads = spyOn(r.pan, "branchReview");
  let release = () => {};
  reads.mockReturnValue(
    new Promise((resolve) => {
      release = () => resolve(review);
    }),
  );
  keys.pressKey("x", { ctrl: true });
  await shown(r, "loading…");
  keys.pressEscape();
  await hidden(r, "loading…");
  keys.pressKey("x", { ctrl: true });
  await shown(r, "loading…");
  keys.pressTab();
  release();
  const opened = await shown(r, "draft.txt");
  expect(opened).toContain("Branch · 3");
  expect(opened).not.toContain("untracked · 1");
  keys.pressTab();
  keys.pressTab();
  await shown(r, "commits · 2");
});

test("a removed worktree whose first review fails shows that error, not the missing folder", async () => {
  const r = await rig();
  const keys = r.t.mockInput;
  const { branch = "" } = (await r.pan.branchReview(r.id)) ?? {};
  rmSync(path.join(r.cwd, "draft.txt"));
  await r.pan.settings({ "worktreeCleanup.release": true });
  await r.pan.release(r.id);
  const repo = path.join(r.home, "repo");
  const empty = git(repo, "hash-object", "-t", "tree", "-w", "/dev/null");
  git(repo, "update-ref", `refs/heads/${branch}`, git(repo, "commit-tree", empty, "-m", "lone"));
  keys.pressKey("x", { ctrl: true });
  expect(await shown(r, "shares no history")).not.toContain("ENOENT");
});
