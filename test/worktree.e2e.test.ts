import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";

import { Pan } from "../src/core/pan.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";

const home = tempHome();
const repo = path.join(home, "repo");
const { world, drivers } = fakeDrivers();
const pan = new Pan({
  config: testConfig(home, { worktree: "worktree", worktreeCleanup: "delete" }),
  drivers,
});

afterAll(async () => {
  await pan.dispose();
});

function git(cwd: string, ...args: string[]) {
  const run = Bun.spawnSync(["git", "-C", cwd, ...args], { stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  return run.stdout.toString().trim();
}

function makeRepo() {
  mkdirSync(path.join(repo, "sub"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "commit.gpgsign", "false");
  git(
    repo,
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@t",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "init",
  );
}

function commitIn(cwd: string) {
  git(
    cwd,
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@t",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "work",
  );
}

describe("worktree mode", () => {
  test("each new session runs in its own worktree; release removes the clean ones and keeps branches with work", async () => {
    makeRepo();
    const result = await pan.start({
      agents: [{ profile: "claude" }, { profile: "codex" }, { profile: "agy" }],
      cwd: path.join(repo, "sub"),
      text: "hi",
    });
    const cwd = new Map(result.sessions.map((s) => [s.profile, s.cwd]));
    const [claude = "", codex = "", agy = ""] = ["claude", "codex", "agy"].map((p) => cwd.get(p));
    for (const dir of [claude, codex, agy]) {
      expect(dir.startsWith(path.join(home, "worktrees", "repo"))).toBe(true);
      expect(path.basename(dir)).toBe("sub");
      expect(existsSync(dir)).toBe(true);
    }
    const branches = git(repo, "branch", "--list", "pan/*", "--format=%(refname:short)").split(
      "\n",
    );
    expect(branches).toHaveLength(3);
    expect(
      branches.every((b) => /^pan\/main\/(claude|codex|agy)\/\d\d-\d\d\/\d\d-\d\d$/u.test(b)),
    ).toBe(true);

    commitIn(claude);
    await Bun.write(path.join(claude, "notes.txt"), "uncommitted");
    commitIn(agy);
    for (const s of result.sessions) await pan.release(s.id);

    expect(existsSync(claude)).toBe(true);
    expect(existsSync(codex)).toBe(false);
    expect(existsSync(agy)).toBe(false);
    const kept = git(repo, "branch", "--list", "pan/*", "--format=%(refname:short)");
    expect(kept).toContain("/claude/");
    expect(kept).toContain("/agy/");
    expect(kept).not.toContain("/codex/");

    const codexId = result.sessions.find((s) => s.profile === "codex")?.id ?? "";
    await pan.send({ ids: [codexId], text: "again" });
    expect(world.opened.at(-1)?.cwd).toBe(codex);
    expect(existsSync(codex)).toBe(true);
  });

  test("a handoff works in its source's worktree, which stays until neither session uses it", async () => {
    const result = await pan.start({ agents: [{ profile: "codex" }], cwd: repo, text: "plan" });
    const source = result.sessions[0]!;
    const target = await pan.handoff({ from: source.id, to: "claude", instruction: "do it" });
    expect(target.cwd).toBe(source.cwd);
    await pan.release(source.id);
    expect(existsSync(source.cwd)).toBe(true);
    await pan.release(target.id);
    expect(existsSync(source.cwd)).toBe(false);
  });
});
