import { afterEach, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { writeDaemonInfo } from "../src/cli/daemon.ts";
import { approvedBootstrap, BootstrapRequiredError } from "../src/core/bootstrap.ts";
import { Pan } from "../src/core/pan.ts";
import { serve } from "../src/server/server.ts";
import { fakeDrivers, pauseOpen, tempHome, testConfig } from "./fake-driver.ts";

const hosts: Pan[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.dispose();
});

function git(cwd: string, ...args: string[]) {
  const run = Bun.spawnSync(
    ["git", "-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@t", ...args],
    { cwd },
  );
  if (!run.success) throw new Error(run.stderr.toString());
  return run.stdout.toString().trim();
}

function makeRepo(home: string, name: string) {
  const repo = path.join(home, name);
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "commit", "-qm", "base", "--allow-empty");
  return realpathSync(repo);
}

function project() {
  const home = tempHome();
  const repo = makeRepo(home, "repo");
  const { world, drivers } = fakeDrivers();
  const pan = new Pan({
    drivers,
    config: testConfig(home, {
      worktree: "worktree",
      worktreeCleanup: { release: true, archive: false },
    }),
    bridge: (token) => ({ url: "http://x/mcp", headers: { token }, instructions: "" }),
  });
  hosts.push(pan);
  return { home, repo, world, drivers, pan };
}

type Project = ReturnType<typeof project>;

/** Approves one shell command as the project's setup; it sees the test's home as `$1`. */
async function setup({ home, repo }: Project, script: string) {
  const commands = [["sh", "-c", script, "sh", home]];
  await Bun.write(path.join(home, "bootstrap.json"), JSON.stringify({ [repo]: { commands } }));
  try {
    approvedBootstrap(home, repo, "ask");
  } catch (error) {
    if (!(error instanceof BootstrapRequiredError)) throw error;
    error.approve(home);
  }
}

/** Shell that waits up to three seconds for a condition, then fails. */
function waitFor(condition: string) {
  return `n=0; until ${condition}; do n=$((n+1)); [ $n -gt 150 ] && exit 9; sleep 0.02; done`;
}

async function appears(file: string) {
  for (let n = 0; n < 150 && !existsSync(file); n += 1) await Bun.sleep(20);
  expect(existsSync(file)).toBe(true);
}

function start({ pan, repo }: Project, profiles = ["codex"], cwd = repo) {
  return pan.start({ cwd, text: "FAST", agents: profiles.map((profile) => ({ profile })) });
}

function branches(repo: string) {
  return git(repo, "branch", "--list", "pan/*", "--format=%(refname:short)");
}

function checkouts(repo: string) {
  return git(repo, "worktree", "list").split("\n");
}

test("agents started together set up at the same time while another repo starts without waiting", async () => {
  const p = project();
  const all = '[ "$(ls "$1" | grep -c "^arrived")" -ge 3 ]';
  await setup(p, `touch "$1/arrived$$"; ${waitFor(all)}; ${waitFor('[ -e "$1/go" ]')}`);
  const together = start(p, ["claude", "codex", "agy"]);
  await appears(path.join(p.home, "worktrees/repo"));
  const other = await start(p, ["codex"], makeRepo(p.home, "other"));
  expect(other.sessions).toHaveLength(1);
  await Bun.write(path.join(p.home, "go"), "");
  expect((await together).sessions).toHaveLength(3);
});

test("a failing setup stops its siblings and keeps the commit and the replacement checkout they made", async () => {
  const p = project();
  const commit =
    "git -c commit.gpgsign=false -c user.name=t -c user.email=t@t commit -qm saved --allow-empty";
  const replace =
    'here=$PWD; git worktree move . "$1/moved" && git -C "$1/repo" worktree add -qb mine "$here" && echo keep > "$here/draft"';
  const linger = 'sleep 20; touch "$1/leaked"';
  await setup(
    p,
    [
      'case "$(git branch --show-current)" in',
      `*/codex/*) ${waitFor('[ -e "$1/committed" ] && [ -e "$1/replaced" ]')}; exit 3;;`,
      `*/claude/*) ${commit}; touch "$1/committed"; ${linger};;`,
      `*) ${replace}; touch "$1/replaced"; ${linger};; esac`,
    ].join(" "),
  );
  await expect(start(p, ["claude", "codex", "agy"])).rejects.toThrow(
    /exit code 3\. Worktree branch cleanup failed.* Worktree cleanup failed/u,
  );
  expect(p.world.opened).toHaveLength(0);
  expect(branches(p.repo)).not.toContain("/codex/");
  const saved = branches(p.repo)
    .split("\n")
    .find((name) => name.includes("/claude/"))!;
  expect(git(p.repo, "log", "-1", "--format=%s", saved)).toBe("saved");
  const [replaced = ""] = readdirSync(path.join(p.home, "worktrees/repo"));
  expect(await Bun.file(path.join(p.home, "worktrees/repo", replaced, "draft")).text()).toBe(
    "keep\n",
  );
  expect(existsSync(path.join(p.home, "leaked"))).toBe(false);
});

test("a worktree restored twice at once stays for the slower session through prune and release", async () => {
  const p = project();
  const [session] = (await start(p)).sessions;
  const { id, cwd } = session!;
  await p.pan.release(id);
  expect(existsSync(cwd)).toBe(false);
  await setup(p, `touch "$1/started"; ${waitFor('[ -e "$1/go" ]')}`);
  const paused = pauseOpen(p.drivers.claude);
  const handoff = p.pan.handoff({ from: id, to: "claude", instruction: "FAST" });
  const send = p.pan.send({ ids: [id], text: "FAST" });
  await appears(path.join(p.home, "started"));
  expect((await p.pan.pruneWorktrees()).removed).toEqual([]);
  await Bun.write(path.join(p.home, "go"), "");
  await Promise.all([send, paused.opening]);
  await p.pan.release(id);
  expect((await p.pan.pruneWorktrees()).removed).toEqual([]);
  expect(existsSync(cwd)).toBe(true);
  paused.resume();
  expect((await handoff).cwd).toBe(cwd);
  expect(existsSync(cwd)).toBe(true);
});

/** Milliseconds until the host stopped. */
async function shutDown({ pan }: Project) {
  hosts.splice(hosts.indexOf(pan), 1);
  const at = performance.now();
  await pan.dispose();
  return performance.now() - at;
}

const HANGING = 'touch "$1/started"; sleep 20; touch "$1/leaked"';

test("shutdown during setup stops the command, opens no session and leaves no checkout", async () => {
  const p = project();
  await setup(p, HANGING);
  const starting = start(p, ["claude", "codex"]);
  const settled = Promise.allSettled([starting]);
  await appears(path.join(p.home, "started"));
  expect(await shutDown(p)).toBeLessThan(2000);
  await settled;
  await expect(starting).rejects.toThrow("shutting down");
  expect(p.world.opened).toHaveLength(0);
  expect(branches(p.repo)).toBe("");
  expect(checkouts(p.repo)).toHaveLength(1);
});

test("shutdown while an orchestrator handoff sets up a worker's worktree rolls the handoff back", async () => {
  const p = project();
  const root = await p.pan.orchestrate({ cwd: p.repo, text: "FAST" });
  const worker = await p.pan.start({
    cwd: p.repo,
    text: "FAST",
    parentId: root.id,
    agents: [{ profile: "claude" }],
  });
  const { cwd } = worker.sessions[0]!;
  rmSync(cwd, { recursive: true });
  await setup(p, HANGING);
  const opened = p.world.opened.length;
  const handoff = p.pan.handoff({ from: root.id, to: "agy", instruction: "FAST", workers: "all" });
  const settled = Promise.allSettled([handoff]);
  await appears(path.join(p.home, "started"));
  expect(await shutDown(p)).toBeLessThan(2000);
  await settled;
  await expect(handoff).rejects.toThrow("shutting down");
  expect(p.world.opened).toHaveLength(opened + 1);
  expect(existsSync(cwd)).toBe(false);
  expect(branches(p.repo)).not.toBe("");
});

/** Points an existing link somewhere outside every checkout. */
function repoint(link: string) {
  rmSync(link);
  symlinkSync(tempHome(), link);
}

for (const via of ["its path", "a symlink", "the parent of a symlink"]) {
  test(`prune leaves a worktree alone while a shell command runs in it through ${via}`, async () => {
    const p = project();
    const [session] = (await start(p)).sessions;
    const { id, cwd } = session!;
    const branch = git(cwd, "branch", "--show-current");
    const real = realpathSync(cwd);
    const go = path.join(p.home, "go");
    const started = path.join(p.home, "started");
    const command = `pwd -P; touch '${started}'; ${waitFor(`[ -e '${go}' ]`)}`;
    const link = path.join(p.home, "link");
    const nested = via === "the parent of a symlink";
    mkdirSync(path.join(cwd, "empty"));
    symlinkSync(nested ? path.join(cwd, "empty") : cwd, link);
    const from = nested ? `${link}/..` : link;
    const shell = p.pan.shell({ command, cwd: via === "its path" ? cwd : from });
    repoint(link);
    await appears(started);
    await p.pan.release(id);
    expect((await p.pan.pruneWorktrees()).removed).toEqual([]);
    expect(existsSync(cwd)).toBe(true);
    await Bun.write(go, "");
    expect(await shell).toMatchObject({ exitCode: 0, stdout: `${real}\n` });
    expect((await p.pan.pruneWorktrees()).removed).toEqual([branch]);
  });
}

test("opening a session in its own CLI checks its removed worktree out again", async () => {
  const p = project();
  const [session] = (await start(p)).sessions;
  await p.pan.release(session!.id);
  expect(existsSync(session!.cwd)).toBe(false);
  const command = await p.pan.terminal(session!.id);
  expect(command.cwd).toBe(session!.cwd);
  expect(existsSync(command.cwd)).toBe(true);
});

function gitState(repo: string) {
  const admin = path.join(repo, ".git/worktrees");
  return {
    refs: git(repo, "for-each-ref"),
    checkouts: git(repo, "worktree", "list", "--porcelain"),
    records: readdirSync(admin).map((name) => [
      name,
      statSync(path.join(admin, name, "index")).mtimeMs,
    ]),
  };
}

test("a dry run changes nothing and lists exactly what prune then removes", async () => {
  const p = project();
  p.pan.config.worktreeCleanup.release = false;
  const open = async (cwd = p.repo) => (await start(p, ["codex"], cwd)).sessions[0]!;
  const merged = await open();
  git(merged.cwd, "commit", "-qm", "merged", "--allow-empty");
  const nested = await open(merged.cwd);
  git(nested.cwd, "commit", "-qm", "nested", "--allow-empty");
  git(merged.cwd, "merge", "-q", "--ff-only", git(nested.cwd, "branch", "--show-current"));
  git(p.repo, "merge", "-q", "--ff-only", git(merged.cwd, "branch", "--show-current"));
  const [deleted, dirty, ahead, locked, elsewhere, used] = [
    await open(),
    await open(),
    await open(),
    await open(),
    await open(),
    await open(),
  ];
  const expected = [merged, nested, deleted].map(({ cwd }) => git(cwd, "branch", "--show-current"));
  rmSync(deleted.cwd, { recursive: true });
  await Bun.write(path.join(dirty.cwd, "draft"), "keep");
  git(ahead.cwd, "commit", "-qm", "ahead", "--allow-empty");
  git(p.repo, "worktree", "lock", locked.cwd);
  const branch = git(elsewhere.cwd, "branch", "--show-current");
  git(p.repo, "worktree", "remove", elsewhere.cwd);
  git(p.repo, "worktree", "add", "-q", path.join(p.home, "elsewhere"), branch);
  for (const { id } of [merged, nested, deleted, dirty, ahead, locked, elsewhere]) {
    await p.pan.release(id);
  }
  const before = gitState(p.repo);
  const preview = await p.pan.previewPrune();
  expect(gitState(p.repo)).toEqual(before);
  expect(preview.removed.toSorted()).toEqual(expected.toSorted());
  expect(preview.kept).toBe(4);
  expect(await p.pan.pruneWorktrees()).toEqual(preview);
  expect(existsSync(merged.cwd)).toBe(false);
  for (const { cwd } of [dirty, ahead, locked, used]) expect(existsSync(cwd)).toBe(true);
});

test("`pan prune --dry-run` prints the branches and leaves them for `pan prune`", async () => {
  const p = project();
  p.pan.config.worktreeCleanup.release = false;
  const { id, cwd } = (await start(p)).sessions[0]!;
  const branch = git(cwd, "branch", "--show-current");
  await p.pan.release(id);
  const token = "prune";
  const server = serve(p.pan, 0, { token });
  writeDaemonInfo({ port: server.port ?? 0, pid: process.pid, token, home: p.home });
  try {
    expect(await prune(p, "--dry-run")).toBe(`would prune 1:\n${branch}\n`);
    expect(existsSync(cwd)).toBe(true);
    expect(await prune(p)).toBe(`pruned 1:\n${branch}\n`);
    expect(existsSync(cwd)).toBe(false);
  } finally {
    await server.stop(true);
  }
});

async function prune({ home }: Project, ...options: string[]) {
  const cli = path.join(import.meta.dir, "../src/cli/cli.ts");
  const child = Bun.spawn([process.execPath, cli, "prune", ...options], {
    env: { ...process.env, PAN_HOME: home, PAN_PORT: "1" },
    timeout: 10_000,
    stderr: "inherit",
  });
  return new Response(child.stdout).text();
}

test("a released parent checkout stays until the nested worktree it started has rolled back", async () => {
  const p = project();
  const parent = (await start(p)).sessions[0]!;
  const branch = git(parent.cwd, "branch", "--show-current");
  const nested = { ...p, repo: realpathSync(parent.cwd) };
  await setup(nested, `touch "$1/started"; ${waitFor('[ -e "$1/go" ]')}; exit 4`);
  const link = path.join(p.home, "link");
  symlinkSync(parent.cwd, link);
  const starting = start(nested, ["codex"], link);
  const settled = Promise.allSettled([starting]);
  await appears(path.join(p.home, "started"));
  repoint(link);
  await p.pan.release(parent.id);
  expect((await p.pan.pruneWorktrees()).removed).toEqual([]);
  await Bun.write(path.join(p.home, "go"), "");
  await settled;
  await expect(starting).rejects.toEqual(
    new Error("Worktree setup command 1 (sh) failed with exit code 4"),
  );
  expect(branches(p.repo)).toBe(branch);
  expect(checkouts(p.repo)).toHaveLength(2);
  expect((await p.pan.pruneWorktrees()).removed).toEqual([branch]);
});

test("shutdown while Git restores a worktree without setup leaves no checkout behind", async () => {
  const p = project();
  const { id, cwd } = (await start(p)).sessions[0]!;
  await p.pan.release(id);
  const hook = path.join(p.repo, ".git/hooks/post-checkout");
  const go = path.join(p.home, "go");
  const started = path.join(p.home, "started");
  await Bun.write(hook, `#!/bin/sh\ntouch '${started}'; ${waitFor(`[ -e '${go}' ]`)}\n`);
  chmodSync(hook, 0o755);
  git(p.repo, "config", "core.hooksPath", path.dirname(hook));
  const sending = p.pan.send({ ids: [id], text: "FAST" });
  const settled = Promise.allSettled([sending]);
  await appears(started);
  const stopped = shutDown(p);
  await Bun.write(go, "");
  await Promise.all([settled, stopped]);
  await expect(sending).rejects.toThrow("shutting down");
  expect(existsSync(cwd)).toBe(false);
  expect(branches(p.repo)).toBe("");
});

test("a stopping host hands out no native CLI command", async () => {
  const p = project();
  const { sessions } = await p.pan.start({
    cwd: p.repo,
    text: "FAST",
    worktree: "none",
    agents: [{ profile: "codex" }],
  });
  const opening = p.pan.terminal(sessions[0]!.id);
  const settled = Promise.allSettled([opening]);
  await shutDown(p);
  await settled;
  await expect(opening).rejects.toThrow("shutting down");
});

test("prune keeps, and its dry run does not list, an unrelated repo at a released checkout's path", async () => {
  const p = project();
  p.pan.config.worktreeCleanup.release = false;
  const { id, cwd } = (await start(p)).sessions[0]!;
  await p.pan.release(id);
  rmSync(cwd, { recursive: true });
  makeRepo(path.dirname(cwd), path.basename(cwd));
  const preview = await p.pan.previewPrune();
  expect(preview).toEqual({ removed: [], kept: 1 });
  expect(await p.pan.pruneWorktrees()).toEqual(preview);
  expect(git(cwd, "log", "-1", "--format=%s")).toBe("base");
});

/** Puts another checkout of the repo, holding an ignored private file, where Pan's was. */
function replaceCheckout({ home, repo }: Project, cwd: string, kind: string) {
  const mine = kind === "a symlinked checkout" ? path.join(home, "mine") : cwd;
  git(repo, "worktree", "remove", cwd);
  const ref = kind === "a detached checkout" ? ["--detach"] : ["-b", "mine"];
  git(repo, "worktree", "add", "-q", ...ref, mine);
  if (mine !== cwd) symlinkSync(mine, cwd);
  appendFileSync(path.join(repo, ".git/info/exclude"), "private\n");
  writeFileSync(path.join(mine, "private"), "keep");
}

for (const kind of ["another branch", "a detached checkout", "a symlinked checkout"]) {
  for (const release of [true, false]) {
    test(`release (cleanup ${release ? "on" : "off"}) and prune leave ${kind} at a Pan checkout's path alone`, async () => {
      const p = project();
      p.pan.config.worktreeCleanup.release = release;
      const { id, cwd } = (await start(p)).sessions[0]!;
      const before = branches(p.repo);
      replaceCheckout(p, cwd, kind);
      await p.pan.release(id);
      const preview = await p.pan.previewPrune();
      expect(await p.pan.pruneWorktrees()).toEqual(preview);
      expect(preview).toEqual({ removed: [], kept: 1 });
      expect(await Bun.file(path.join(cwd, "private")).text()).toBe("keep");
      expect(branches(p.repo)).toBe(before);
    });
  }
}

/** Runs `script` around Git calls on the checkout: `$2` is its folder and `$real` the real Git. */
async function interceptGit({ home }: Project, script: string, run: () => Promise<void>) {
  const wrapper = path.join(home, "bin/git");
  const real = `real='${Bun.which("git")}'`;
  await Bun.write(wrapper, `#!/bin/sh\n${real}\n${script}\nexec "$real" "$@"\n`);
  chmodSync(wrapper, 0o755);
  const saved = process.env["PATH"] ?? "";
  process.env["PATH"] = `${path.dirname(wrapper)}:${saved}`;
  try {
    await run();
  } finally {
    process.env["PATH"] = saved;
  }
}

for (const cleanup of ["release", "prune"]) {
  test(`${cleanup} keeps a file saved after the checkout was found clean, and its branch`, async () => {
    const p = project();
    p.pan.config.worktreeCleanup.release = cleanup === "release";
    const { id, cwd } = (await start(p)).sessions[0]!;
    const before = branches(p.repo);
    const save = `[ "$2 $5" = '${cwd} --git-common-dir' ] && echo keep > "$2/late"`;
    await interceptGit(p, save, async () => {
      await p.pan.release(id);
      if (cleanup === "prune") {
        expect(await p.pan.pruneWorktrees()).toEqual({ removed: [], kept: 1 });
      }
    });
    expect(await Bun.file(path.join(cwd, "late")).text()).toBe("keep\n");
    expect(branches(p.repo)).toBe(before);
  });
}

test("release succeeds when the checkout vanishes after it was found clean", async () => {
  const p = project();
  const { id, cwd } = (await start(p)).sessions[0]!;
  const vanish = `[ "$2 $4" = '${cwd} status' ] && "$real" "$@" && rm -rf "$2" && exit 0`;
  await interceptGit(p, vanish, async () => p.pan.release(id));
  expect(existsSync(cwd)).toBe(false);
});

test("prune skips a clean worktree while ask is opening in it", async () => {
  const p = project();
  p.pan.config.worktreeCleanup.release = false;
  const { id, cwd } = (await start(p)).sessions[0]!;
  await p.pan.release(id);
  const { open } = p.drivers.codex;
  let releaseOpen!: () => void;
  let opened!: () => void;
  const opening = new Promise<void>((resolve) => {
    opened = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    releaseOpen = resolve;
  });
  p.drivers.codex.open = async (opts, sink) => {
    opened();
    await gate;
    return open(opts, sink);
  };
  const asking = p.pan.ask({ cwd, profile: "codex", text: "FAST hi" });
  try {
    await opening;
    expect(await p.pan.previewPrune()).toEqual({ removed: [], kept: 0 });
    expect(await p.pan.pruneWorktrees()).toEqual({ removed: [], kept: 0 });
    expect(existsSync(cwd)).toBe(true);
  } finally {
    releaseOpen();
    await asking;
  }
});

for (const kind of ["another branch", "same branch recreated", "a plain folder"] as const) {
  test(`discarding a failed open keeps ${kind} and preserves the open error`, async () => {
    const p = project();
    let replaced = "";
    p.drivers.codex.open = async (opts) => {
      replaced = opts.cwd;
      if (kind === "another branch") {
        replaceCheckout(p, opts.cwd, kind);
      } else if (kind === "same branch recreated") {
        const branch = git(opts.cwd, "rev-parse", "--abbrev-ref", "HEAD");
        git(p.repo, "worktree", "remove", "--force", opts.cwd);
        git(p.repo, "worktree", "add", "-q", opts.cwd, branch);
        writeFileSync(path.join(opts.cwd, "private"), "keep");
      } else {
        git(p.repo, "worktree", "remove", "--force", opts.cwd);
        mkdirSync(opts.cwd, { recursive: true });
        writeFileSync(path.join(opts.cwd, "private"), "keep");
      }
      throw new Error("driver failed to start");
    };
    const { errors } = await start(p);
    expect(errors).toEqual(["codex: driver failed to start"]);
    expect(await Bun.file(path.join(replaced, "private")).text()).toBe("keep");
  });
}

test("a worker resumes in its checkout when a late hook left files in the removed folder", async () => {
  const p = project();
  const { id, cwd } = (await start(p)).sessions[0]!;
  await p.pan.release(id);
  expect(existsSync(cwd)).toBe(false);
  await Bun.write(path.join(cwd, ".remember/now.md"), "notes");
  await p.pan.send({ ids: [id], text: "FAST again" });
  expect(realpathSync(git(cwd, "rev-parse", "--show-toplevel"))).toBe(realpathSync(cwd));
  expect(git(cwd, "branch", "--show-current")).toStartWith("pan/main/codex/");
  expect(await Bun.file(path.join(cwd, ".remember/now.md")).text()).toBe("notes");
});

test("prune removes the empty folders a late hook left at a removed checkout's path", async () => {
  const p = project();
  const { id, cwd } = (await start(p)).sessions[0]!;
  await p.pan.release(id);
  mkdirSync(path.join(cwd, ".remember/logs"), { recursive: true });
  const preview = await p.pan.previewPrune();
  expect(preview).toMatchObject({ removed: [expect.stringContaining("codex")], kept: 0 });
  expect(existsSync(cwd)).toBe(true);
  expect(await p.pan.pruneWorktrees()).toEqual(preview);
  expect(existsSync(cwd)).toBe(false);
});

test("archiving removes clean worktrees when set to, and keeps changed ones and those of running sessions", async () => {
  const p = project();
  p.pan.config.worktreeCleanup = { release: false, archive: true };
  const open = async (text: string) => {
    const agents = [{ profile: "codex" }];
    return (await p.pan.start({ cwd: p.repo, text, agents })).sessions[0]!;
  };
  const [clean, changed, running] = [await open("FAST"), await open("FAST"), await open("PERMIT")];
  await p.pan.wait({ ids: [clean.id, changed.id] });
  await Bun.write(path.join(changed.cwd, "draft"), "keep");
  await p.pan.archive({ ids: [clean.id, changed.id, running.id], archived: true });
  expect([clean, changed, running].map(({ cwd }) => existsSync(cwd))).toEqual([false, true, true]);
  await p.pan.send({ ids: [clean.id], text: "FAST again" });
  expect(existsSync(clean.cwd)).toBe(true);
});
