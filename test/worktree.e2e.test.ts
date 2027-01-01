import { afterAll, describe, expect, setSystemTime, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
} from "node:fs";
import path from "node:path";

import { workingDiff } from "../src/core/branch-review.ts";
import { Pan } from "../src/core/pan.ts";
import {
  createWorktree,
  discardWorktree,
  restoreWorktree,
  rollbackCheckouts,
  worktreeNotices,
} from "../src/core/worktree.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";

const home = tempHome();
const repo = path.join(home, "repo");
const { world, drivers } = fakeDrivers();
const pan = new Pan({
  config: testConfig(home, {
    worktree: "worktree",
    worktreeCleanup: { release: true, archive: false },
  }),
  drivers,
});

afterAll(async () => {
  await pan.dispose();
});

function gitEnv(cwd: string, env: Record<string, string>, ...args: string[]) {
  const run = Bun.spawnSync(["git", "-c", "commit.gpgsign=false", "-C", cwd, ...args], {
    stderr: "pipe",
    env: { ...process.env, ...env },
  });
  if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  return run.stdout.toString().trim();
}

function git(cwd: string, ...args: string[]) {
  return gitEnv(cwd, {}, ...args);
}

function makeRepo(repoDir = repo) {
  mkdirSync(path.join(repoDir, "sub"), { recursive: true });
  git(repoDir, "init", "-q", "-b", "main");
  git(repoDir, "config", "commit.gpgsign", "false");
  git(
    repoDir,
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

  test("release and pruneWorktrees remove merged branches, preserve unmerged/dirty, and restore off current base", async () => {
    const localHome = tempHome();
    const localRepo = path.join(localHome, "repo");
    mkdirSync(localRepo, { recursive: true });
    git(localRepo, "init", "-q", "-b", "main");
    git(localRepo, "config", "commit.gpgsign", "false");
    git(
      localRepo,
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

    const { drivers: localDrivers } = fakeDrivers();
    const localPan = new Pan({
      config: testConfig(localHome, {
        worktree: "worktree",
        worktreeCleanup: { release: true, archive: false },
      }),
      drivers: localDrivers,
    });
    try {
      const started = await localPan.start({
        agents: [{ profile: "claude" }, { profile: "codex" }, { profile: "agy" }],
        cwd: localRepo,
        text: "work",
      });
      const byProfile = new Map(started.sessions.map((s) => [s.profile, s]));
      const claude = byProfile.get("claude")!;
      const codex = byProfile.get("codex")!;
      const agy = byProfile.get("agy")!;

      // claude: commit + merge into main BEFORE release -> release deletes branch too.
      await Bun.write(path.join(claude.cwd, "a.txt"), "a\n");
      git(claude.cwd, "add", "a.txt");
      git(claude.cwd, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "feat a");
      const claudeBranch = git(claude.cwd, "rev-parse", "--abbrev-ref", "HEAD");
      git(localRepo, "merge", "-q", "--ff-only", claudeBranch);
      await localPan.release(claude.id);
      expect(existsSync(claude.cwd)).toBe(false);
      expect(git(localRepo, "branch", "--list", claudeBranch)).toBe("");

      // codex: commit, release (branch kept), then cherry-pick into main -> pruneWorktrees deletes it.
      await Bun.write(path.join(codex.cwd, "b.txt"), "b\n");
      git(codex.cwd, "add", "b.txt");
      git(codex.cwd, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "feat b");
      const codexBranch = git(codex.cwd, "rev-parse", "--abbrev-ref", "HEAD");
      const codexSha = git(codex.cwd, "rev-parse", "HEAD");
      await localPan.release(codex.id);
      expect(git(localRepo, "branch", "--list", codexBranch)).not.toBe("");
      git(localRepo, "-c", "user.name=t", "-c", "user.email=t@t", "cherry-pick", codexSha);

      // agy: unmerged commit -> kept by pruneWorktrees.
      await Bun.write(path.join(agy.cwd, "c.txt"), "c\n");
      git(agy.cwd, "add", "c.txt");
      git(agy.cwd, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "unmerged c");
      const agyBranch = git(agy.cwd, "rev-parse", "--abbrev-ref", "HEAD");
      await localPan.release(agy.id);

      const pruned = await localPan.pruneWorktrees();
      expect(pruned.removed).toEqual([codexBranch]);
      expect(pruned.kept).toBe(1);
      expect(git(localRepo, "branch", "--list", codexBranch)).toBe("");
      expect(git(localRepo, "branch", "--list", agyBranch)).not.toBe("");

      // Resuming claude (whose merged branch was deleted) restores off CURRENT main (has a.txt & b.txt).
      const mainHead = git(localRepo, "rev-parse", "HEAD");
      await localPan.send({ ids: [claude.id], text: "follow up" });
      expect(git(claude.cwd, "rev-parse", "HEAD")).toBe(mainHead);
      expect(existsSync(path.join(claude.cwd, "b.txt"))).toBe(true);

      // Releasing claude again without new commits removes the fresh branch cleanly (baseCommit was updated).
      await localPan.release(claude.id);
      expect(git(localRepo, "branch", "--list", claudeBranch)).toBe("");

      // Manually deleted worktree dir (stale git metadata) + dirty worktree + handoff dedupe:
      const extraPan = new Pan({
        config: testConfig(localHome, {
          worktree: "worktree",
          worktreeCleanup: { release: false, archive: false },
        }),
        drivers: localDrivers,
      });
      try {
        const s2 = await extraPan.start({
          agents: [{ profile: "claude" }, { profile: "codex" }],
          cwd: localRepo,
          text: "extra",
        });
        const [stale, dirty] = s2.sessions;
        const handed = await extraPan.handoff({
          from: stale!.id,
          to: "agy",
          instruction: "continue",
        });
        const staleBranch = git(stale!.cwd, "rev-parse", "--abbrev-ref", "HEAD");
        await Bun.write(path.join(dirty!.cwd, "untracked.txt"), "keep me");
        await extraPan.release(stale!.id);
        await extraPan.release(handed.id);
        await extraPan.release(dirty!.id);
        // Delete worktree directory by hand to leave stale git worktree metadata.
        rmSync(stale!.cwd, { recursive: true, force: true });

        const pruned2 = await extraPan.pruneWorktrees();
        expect(pruned2.removed).toEqual([staleBranch]);
        expect(pruned2.kept).toBe(2); // agy (unmerged) + dirty
        expect(existsSync(dirty!.cwd)).toBe(true);
        expect(git(localRepo, "branch", "--list", staleBranch)).toBe("");
      } finally {
        await extraPan.dispose();
      }
    } finally {
      await localPan.dispose();
    }
  });

  test("new worktree emits UI-only notices when origin or newer sibling worktrees are ahead of main", async () => {
    const localHome = tempHome();
    const origin = path.join(localHome, "origin.git");
    const localRepo = path.join(localHome, "repo");
    const other = path.join(localHome, "other");
    mkdirSync(origin, { recursive: true });
    mkdirSync(localRepo, { recursive: true });
    git(origin, "init", "--bare", "-q", "-b", "main");
    git(localRepo, "init", "-q", "-b", "main");
    git(localRepo, "config", "commit.gpgsign", "false");
    git(localRepo, "remote", "add", "origin", origin);
    gitEnv(
      localRepo,
      { GIT_COMMITTER_DATE: "2026-01-02T00:00:00Z" },
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "init",
      "--date=2026-01-02T00:00:00Z",
    );
    git(localRepo, "push", "-q", "-u", "origin", "main");

    // Older abandoned sibling branch should NOT trigger noise.
    git(localRepo, "checkout", "-q", "-b", "pan/main/codex/old-stale");
    gitEnv(
      localRepo,
      { GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" },
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "old",
      "--date=2026-01-01T00:00:00Z",
    );
    git(localRepo, "checkout", "-q", "main");

    // Newer sibling branch SHOULD trigger notice.
    git(localRepo, "checkout", "-q", "-b", "pan/main/codex/fresh-work");
    gitEnv(
      localRepo,
      { GIT_COMMITTER_DATE: "2026-01-03T00:00:00Z" },
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "fresh",
      "--date=2026-01-03T00:00:00Z",
    );
    git(localRepo, "checkout", "-q", "main");

    // Advance origin/main without pulling into localRepo.
    git(localHome, "clone", "-q", origin, other);
    git(other, "config", "commit.gpgsign", "false");
    git(
      other,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "remote ahead",
    );
    git(other, "push", "-q", "origin", "main");
    const localHeadBefore = git(localRepo, "rev-parse", "HEAD");

    const { drivers: localDrivers } = fakeDrivers();
    const localPan = new Pan({
      config: testConfig(localHome, {
        worktree: "worktree",
        worktreeCleanup: { release: true, archive: false },
      }),
      drivers: localDrivers,
    });
    try {
      const started = await localPan.start({
        agents: [{ profile: "agy" }],
        cwd: localRepo,
        text: "check",
      });
      const session = started.sessions[0]!;
      // Still branches off local HEAD (no silent divergence), main untouched.
      expect(git(session.cwd, "rev-parse", "HEAD")).toBe(localHeadBefore);
      expect(git(localRepo, "rev-parse", "HEAD")).toBe(localHeadBefore);

      const detail = await localPan.detail(session.id);
      const notices = detail.items.flatMap((i) => (i.kind === "notice" ? [i.text] : []));
      expect(notices.some((n) => n.includes("origin/main is 1 commit(s) ahead"))).toBe(true);
      expect(notices.some((n) => n.includes("pan/main/codex/fresh-work"))).toBe(true);
      expect(notices.some((n) => n.includes("pan/main/codex/old-stale"))).toBe(false);
    } finally {
      await localPan.dispose();
    }
  });

  test("worktreeNotices peels annotated and lightweight v* tags on older siblings and preserves branch order", async () => {
    const localHome = tempHome();
    const localRepo = path.join(localHome, "repo");
    mkdirSync(localRepo, { recursive: true });
    git(localRepo, "init", "-q", "-b", "main");
    git(localRepo, "config", "commit.gpgsign", "false");
    const commitAt = (date: string, msg: string) =>
      gitEnv(
        localRepo,
        { GIT_COMMITTER_DATE: date },
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@t",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        msg,
        `--date=${date}`,
      );
    commitAt("2026-01-05T00:00:00Z", "base");
    const baseCommit = git(localRepo, "rev-parse", "HEAD");

    // Older sibling with annotated v* tag -> included.
    git(localRepo, "checkout", "-q", "-b", "pan/main/a-annotated");
    commitAt("2026-01-01T00:00:00Z", "ann");
    git(
      localRepo,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "tag",
      "-a",
      "v1.0.0",
      "-m",
      "release",
    );

    // Older sibling with lightweight v* tag -> included.
    git(localRepo, "checkout", "-q", "main");
    git(localRepo, "checkout", "-q", "-b", "pan/main/b-lightweight");
    commitAt("2026-01-02T00:00:00Z", "light");
    git(localRepo, "tag", "v2.0.0");

    // Older sibling with non-v tag -> excluded.
    git(localRepo, "checkout", "-q", "main");
    git(localRepo, "checkout", "-q", "-b", "pan/main/c-other-tag");
    commitAt("2026-01-03T00:00:00Z", "other");
    git(localRepo, "tag", "rel-1");

    // Newer untagged sibling -> included.
    git(localRepo, "checkout", "-q", "main");
    git(localRepo, "checkout", "-q", "-b", "pan/main/d-newer");
    commitAt("2026-01-06T00:00:00Z", "new1");
    commitAt("2026-01-07T00:00:00Z", "new2");
    git(localRepo, "checkout", "-q", "main");

    const notices = await worktreeNotices({
      repo: localRepo,
      path: localRepo,
      cwd: localRepo,
      branch: "pan/main/self",
      base: "main",
      baseCommit,
    });
    expect(notices).toEqual([
      "Other worktrees ahead of main: pan/main/a-annotated (+1), pan/main/b-lightweight (+1), pan/main/d-newer (+2)",
    ]);
  });

  test("a start whose later worktree fails leaves no earlier worktree or its branch behind", async () => {
    const localHome = tempHome();
    const localRepo = path.join(localHome, "repo");
    mkdirSync(localRepo, { recursive: true });
    git(localRepo, "init", "-q", "-b", "main");
    git(
      localRepo,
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
    const localPan = new Pan({
      config: testConfig(localHome, {
        worktree: "worktree",
        worktreeCleanup: { release: false, archive: false },
      }),
      drivers: fakeDrivers().drivers,
    });
    const at = new Date(2026, 0, 1, 12, 0);
    setSystemTime(at);
    const blocker = path.join(localHome, "worktrees", "repo", "main-agy-01-01-12-00");
    mkdirSync(blocker, { recursive: true });
    await Bun.write(path.join(blocker, "taken"), "");
    try {
      const failed = localPan.start({
        agents: [{ profile: "claude" }, { profile: "agy" }],
        cwd: localRepo,
        text: "hi",
      });
      await expect(failed).rejects.toThrow();
      expect(git(localRepo, "branch", "--list", "pan/main/claude/*")).toBe("");
      expect(git(localRepo, "branch", "--list", "pan/main/agy/*")).toBe("");
      expect(existsSync(path.join(blocker, "taken"))).toBe(true);
      expect(git(localRepo, "worktree", "list").split("\n")).toHaveLength(1);
      expect(existsSync(path.join(localHome, "worktrees", "repo", "main-claude-01-01-12-00"))).toBe(
        false,
      );
    } finally {
      setSystemTime();
      await localPan.dispose();
    }
  });

  test("a worktree started inside another worktree resolves the primary repo root and survives parent removal", async () => {
    const localHome = tempHome();
    const localRepo = path.join(localHome, "repo");
    makeRepo(localRepo);
    const parent = await createWorktree({
      home: localHome,
      permissions: "ask",
      cwd: path.join(localRepo, "sub"),
      label: "claude",
      at: new Date(2026, 0, 1, 12, 0),
    });
    expect(parent).not.toBeNull();
    const child = await createWorktree({
      home: localHome,
      permissions: "ask",
      cwd: parent!.tree.cwd,
      label: "codex",
      at: new Date(2026, 0, 1, 12, 1),
    });
    expect(child).not.toBeNull();
    expect(child!.tree.repo).toBe(parent!.tree.repo);
    expect(child!.tree.path.startsWith(path.join(localHome, "worktrees", "repo") + path.sep)).toBe(
      true,
    );
    expect(child!.tree.base).toBe(parent!.tree.branch);
    expect(child!.tree.branch.startsWith("pan/pan/")).toBe(false);
    expect(path.basename(child!.tree.cwd)).toBe("sub");
  });

  test("releasing a worktree whose path is a prefix of a sibling worktree still removes it", async () => {
    const localHome = tempHome();
    const localRepo = path.join(localHome, "repo");
    mkdirSync(localRepo, { recursive: true });
    git(localRepo, "init", "-q", "-b", "main");
    git(localRepo, "config", "commit.gpgsign", "false");
    git(
      localRepo,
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
    const localPan = new Pan({
      config: testConfig(localHome, {
        worktree: "worktree",
        worktreeCleanup: { release: true, archive: false },
      }),
      drivers: fakeDrivers().drivers,
    });
    setSystemTime(new Date("2026-01-01T12:00:00Z"));
    try {
      const s1 = await localPan.start({
        agents: [{ profile: "claude" }],
        cwd: localRepo,
        text: "first",
      });
      const s2 = await localPan.start({
        agents: [{ profile: "claude" }],
        cwd: localRepo,
        text: "second",
      });
      const first = s1.sessions[0]!;
      const second = s2.sessions[0]!;
      expect(second.cwd).toBe(`${first.cwd}-2`);
      await localPan.release(first.id);
      expect(existsSync(first.cwd)).toBe(false);
      expect(existsSync(second.cwd)).toBe(true);
    } finally {
      setSystemTime();
      await localPan.dispose();
    }
  });
});

function checkoutFixture() {
  const home = tempHome();
  const repo = path.join(home, "repo");
  makeRepo(repo);
  const permissions = "ask" as const;
  const spec = { home, permissions, cwd: repo, label: "worker", at: new Date(2026, 0, 1, 12, 0) };
  const branch = "pan/main/worker/01-01/12-00";
  const dir = path.join(home, "worktrees", "repo", "main-worker-01-01-12-00");
  return { repo, spec, branch, dir };
}

for (const sameBranch of [false, true]) {
  test(`a destination in another repo survives a failed add with ${sameBranch ? "the same" : "a different"} branch name`, async () => {
    const { repo, spec, branch, dir } = checkoutFixture();
    const other = path.join(spec.home, "other", "repo");
    makeRepo(other);
    const foreign = sameBranch ? branch : "other";
    git(other, "worktree", "add", "-qb", foreign, dir);
    await Bun.write(path.join(dir, "draft"), "keep");
    await expect(createWorktree(spec)).rejects.toThrow("git worktree add");
    expect(git(dir, "branch", "--show-current")).toBe(foreign);
    expect(await Bun.file(path.join(dir, "draft")).text()).toBe("keep");
    expect(git(repo, "branch", "--list", "pan/*")).toBe("");
  });
}

test("a competing branch created just after the availability check survives a failed checkout", async () => {
  const { repo, spec, branch } = checkoutFixture();
  const wrapper = path.join(spec.home, "git");
  const real = Bun.which("git");
  await Bun.write(
    wrapper,
    `#!/bin/sh
if [ "$5" = show-ref ]; then
  "${real}" -C "$2" branch "${branch}" HEAD || exit 2
  exit 1
fi
exec "${real}" "$@"
`,
  );
  chmodSync(wrapper, 0o755);
  const saved = process.env["PATH"] ?? "";
  process.env["PATH"] = `${spec.home}:${saved}`;
  try {
    await expect(createWorktree(spec)).rejects.toThrow();
  } finally {
    process.env["PATH"] = saved;
  }
  expect(git(repo, "branch", "--list", branch)).toContain(branch);
});

test("a failed checkout hook keeps its new commit and leaves no registered worktree", async () => {
  const { repo, spec, branch, dir } = checkoutFixture();
  const hook = path.join(repo, ".git", "hooks", "post-checkout");
  await Bun.write(
    hook,
    "#!/bin/sh\ngit -c commit.gpgsign=false -c user.name=t -c user.email=t@t commit -q --allow-empty -m saved\nexit 1\n",
  );
  chmodSync(hook, 0o755);
  git(repo, "config", "core.hooksPath", path.dirname(hook));
  await expect(createWorktree(spec)).rejects.toThrow();
  expect(git(repo, "log", "-1", "--format=%s", branch)).toBe("saved");
  expect(existsSync(dir)).toBe(false);
  expect(git(repo, "worktree", "list").split("\n")).toHaveLength(1);
});

for (const operation of ["create", "restore"]) {
  test(`${operation} rolls back a new branch and checkout if its working folder is a file`, async () => {
    const { repo, spec, branch, dir } = checkoutFixture();
    const cwd = path.join(repo, "sub");
    rmSync(cwd, { recursive: true });
    await Bun.write(cwd, "tracked file");
    git(repo, "add", "sub");
    commitIn(repo);
    rmSync(cwd);
    mkdirSync(cwd);
    const tree = {
      repo,
      branch,
      path: dir,
      cwd: path.join(dir, "sub"),
      base: "main",
      baseCommit: git(repo, "rev-parse", "HEAD"),
    };
    const checkout =
      operation === "create" ? createWorktree({ ...spec, cwd }) : restoreWorktree(tree, spec);
    await expect(checkout).rejects.toThrow();
    expect(existsSync(dir)).toBe(false);
    expect(git(repo, "branch", "--list", branch)).toBe("");
    expect(git(repo, "worktree", "list").split("\n")).toHaveLength(1);
  });
}

test("a session's folder is inside its worktree, also through a link in the repository", async () => {
  const { repo, spec, dir } = checkoutFixture();
  const outside = tempHome();
  const web = path.join(repo, "apps", "web");
  const link = (target: string) => {
    rmSync(path.join(repo, "apps"), { recursive: true, force: true });
    symlinkSync(target, path.join(repo, "apps"));
    git(repo, "add", "apps");
    commitIn(repo);
    rmSync(path.join(repo, "apps"));
    mkdirSync(web, { recursive: true });
  };
  link(path.join(outside, "missing"));
  for (const cwd of [web, `${path.join(repo, "apps")}/`]) {
    await expect(createWorktree({ ...spec, cwd })).rejects.toThrow("outside its worktree");
  }
  link(outside);
  await expect(createWorktree({ ...spec, cwd: web })).rejects.toThrow("outside its worktree");
  expect(existsSync(dir)).toBe(false);
  await Bun.write(path.join(repo, "sub", "kept"), "");
  git(repo, "add", "sub");
  link("sub");
  const inside = await createWorktree({ ...spec, cwd: web });
  expect(existsSync(path.join(dir, "sub", "web"))).toBe(true);

  const { tree } = inside!;
  const apps = { ...tree, cwd: `${path.join(dir, "apps")}/` };
  for (const target of [outside, path.join(outside, "missing")]) {
    rmSync(path.join(dir, "apps"));
    symlinkSync(target, path.join(dir, "apps"));
    for (const again of [tree, apps]) {
      await expect(restoreWorktree(again, spec)).rejects.toThrow("outside its worktree");
    }
  }
  renameSync(dir, `${dir}-moved`);
  symlinkSync(outside, dir);
  await expect(restoreWorktree({ ...tree, cwd: dir }, spec)).rejects.toThrow(
    "outside its worktree",
  );
  expect(readdirSync(outside)).toEqual([]);
});

test("in a bare clone, a session started from a fork's worktree runs none of the fork's hooks", async () => {
  const { repo, spec } = checkoutFixture();
  const log = path.join(spec.home, "ran");
  for (const name of ["reference-transaction", "post-index-change", "post-checkout"]) {
    const hook = path.join(repo, ".githooks", name);
    await Bun.write(hook, `#!/bin/sh\necho ${name} >> '${log}'\n`);
    chmodSync(hook, 0o755);
  }
  git(repo, "add", ".githooks");
  commitIn(repo);
  const [bare, mine] = [path.join(spec.home, "app.git"), path.join(spec.home, "mine")];
  git(spec.home, "clone", "-q", "--bare", repo, bare);
  git(bare, "worktree", "add", "-q", mine, "main");
  const pr = { login: "ada", owner: "acme", repo: "app", number: 1 };
  const fork = { pr, from: null };
  const theirs = await createWorktree({ ...spec, cwd: mine, fork });
  const { tree } = theirs!;
  git(bare, "config", "core.hooksPath", ".githooks");

  utimesSync(path.join(tree.path, ".githooks/post-checkout"), 1, 1);
  await workingDiff(tree);
  const next = { ...spec, cwd: tree.cwd, label: "next", fork };
  const [kept, failed] = [await createWorktree(next), await createWorktree(next)];
  await discardWorktree(kept!, () => {});
  await expect(rollbackCheckouts([failed!], new Error("no"))).rejects.toThrow("no");
  expect(git(bare, "branch", "--list", "pan/*next*")).toBe("");
  expect(existsSync(log)).toBe(false);
});
