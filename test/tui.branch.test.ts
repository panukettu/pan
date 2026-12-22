import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";

import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";

import { TuiApp } from "../src/tui/app.ts";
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

async function rig() {
  const home = tempHome("tui-branch-");
  const { pan } = fakePan(home);
  const session = await worker(pan, home);
  const t = await createTestRenderer({ width: 110, height: 28, exitOnCtrlC: false });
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
  const r = { ...session, home, pan, t, done: app.run() };
  rigs.push(r);
  await shown(r, "review me");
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
  await r.pan.settings({ worktreeCleanup: "delete" });
  await r.pan.release(r.id);
  expect(existsSync(r.cwd)).toBe(false);
  keys.pressKey("r");
  await shown(r, "+two");
  keys.pressEscape();
  await shown(r, "files · 3");
  keys.pressEscape();
  await shown(r, "review me");
  keys.pressKey("x", { ctrl: true });
  await shown(r, "commits · 2");
});
