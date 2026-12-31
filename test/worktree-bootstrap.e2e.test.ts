import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, statSync, symlinkSync } from "node:fs";
import path from "node:path";

import { connect } from "../src/client/client.ts";
import { initializeCheckout } from "../src/core/bootstrap-run.ts";
import { Pan } from "../src/core/pan.ts";
import { serve } from "../src/server/server.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";

const cli = [process.execPath, path.resolve(import.meta.dir, "../src/cli/cli.ts"), "bootstrap"];
const secret = "PRIVATE_FILE_CONTENT";
const setup = {
  copy: ["local/key"],
  commands: [
    ["cp", "local/key", "ready"],
    ["sh", "-c", "echo done >> ready"],
  ],
};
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

async function project(home = tempHome(), name = "repo") {
  const repo = path.join(home, name);
  const cwd = path.join(repo, "sub");
  mkdirSync(cwd, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  await Bun.write(path.join(repo, ".gitignore"), "/local/\n/ready\n");
  git(repo, "add", ".gitignore");
  git(repo, "commit", "-qm", "base");
  const config = path.join(home, "bootstrap.json");
  const existing = (await Bun.file(config).exists()) ? await Bun.file(config).json() : {};
  await Bun.write(config, JSON.stringify({ ...existing, [repo]: setup }));
  await Bun.write(path.join(repo, "local/key"), secret);
  const { world, drivers } = fakeDrivers();
  const pan = new Pan({
    drivers,
    config: testConfig(home, {
      worktree: "worktree",
      worktreeCleanup: { release: true, archive: false },
      permissions: "ask",
    }),
  });
  hosts.push(pan);
  return { repo, home, cwd, config, pan, world, drivers };
}

type Project = Awaited<ReturnType<typeof project>>;

function configure(p: Project, value: unknown) {
  return Bun.write(p.config, JSON.stringify({ [p.repo]: value }));
}

function start({ pan, cwd }: Project) {
  return pan.start({ agents: [{ profile: "codex" }], cwd, text: "FAST" });
}

async function review({ cwd, home }: Project, answer = "yes") {
  let screen = "";
  let replied = false;
  const child = Bun.spawn(cli, {
    cwd,
    env: { ...process.env, PAN_HOME: home },
    timeout: 3000,
    terminal: {
      data(term, data) {
        screen += new TextDecoder().decode(data);
        if (!replied && screen.includes("[y/N]")) {
          replied = true;
          term.write(answer + "\r");
        }
      },
    },
  });
  const code = await child.exited;
  child.terminal?.close();
  expect(screen).not.toContain(secret);
  expect(code, screen).toBe(answer === "yes" ? 0 : 1);
  return screen;
}

test("unapproved and denied setup blocks a start without creating a checkout", async () => {
  const p = await project();
  await expect(start(p)).rejects.toThrow("pan bootstrap");
  const noninteractive = Bun.spawnSync(cli, {
    cwd: p.cwd,
    env: { ...process.env, PAN_HOME: p.home },
    stdin: Buffer.from("yes\n"),
  });
  expect(noninteractive.success).toBe(false);
  expect(noninteractive.stderr.toString()).toContain("terminal");
  const screen = await review(p, "no");
  expect(screen).toContain(p.repo);
  expect(screen).toContain(p.config);
  expect(screen).toContain("local/key");
  expect(screen).toContain("echo done >> ready");
  await expect(start(p)).rejects.toThrow("pan bootstrap");
  expect(p.world.opened).toHaveLength(0);
  expect(git(p.repo, "branch", "--list", "pan/*")).toBe("");
  expect(git(p.repo, "worktree", "list").split("\n")).toHaveLength(1);
});

test("full permission mode runs setup without approval, on create and on restore; read-only sessions still ask", async () => {
  const p = await project();
  const agents = [{ profile: "codex" }];
  const request = { agents, cwd: p.cwd, text: "FAST", permissions: "full" as const };
  const [session] = (await p.pan.start(request)).sessions;
  const ready = () => Bun.file(path.join(path.dirname(session!.cwd), "ready"));
  expect(await ready().text()).toBe(secret + "done\n");
  await p.pan.release(session!.id);
  expect(await ready().exists()).toBe(false);
  await p.pan.send({ ids: [session!.id], text: "FAST" });
  expect(await ready().text()).toBe(secret + "done\n");
  const readOnly = { ...request, readOnly: true, worktree: "worktree" as const };
  await expect(p.pan.start(readOnly)).rejects.toThrow("pan bootstrap");
  await expect(start(p)).rejects.toThrow("pan bootstrap");
});

test("approved files and commands run at checkout root on create and after clean release", async () => {
  const p = await project();
  await review(p);
  const [session] = (await start(p)).sessions;
  const root = path.dirname(session!.cwd);
  const ready = Bun.file(path.join(root, "ready"));
  expect(await ready.text()).toBe(secret + "done\n");
  expect(statSync(path.join(root, "local/key")).mode & 0o777).toBe(0o600);
  await p.pan.release(session!.id);
  expect(existsSync(root)).toBe(false);
  await Bun.write(path.join(p.repo, "local/key"), "rotated");
  await p.pan.send({ ids: [session!.id], text: "FAST" });
  expect(await ready.text()).toBe("rotateddone\n");
  expect(p.world.opened.at(-1)?.cwd).toBe(session!.cwd);
});

test("approval is specific to the source repo, file list and command arguments, and can be revoked", async () => {
  const p = await project();
  await review(p);
  const other = await project(p.home, "other/repo");
  await expect(start(other)).rejects.toThrow("pan bootstrap");
  const spaced = await project(p.home, "repo ");
  await expect(start(spaced)).rejects.toThrow("pan bootstrap");
  await configure(p, { ...setup, copy: [] });
  await expect(start(p)).rejects.toThrow("pan bootstrap");
  await configure(p, {
    ...setup,
    commands: [
      ["cp", "local/key", "ready"],
      ["sh", "-c", "echo changed >> ready"],
    ],
  });
  await expect(start(p)).rejects.toThrow("pan bootstrap");
  await review(p);
  const revoke = Bun.spawnSync([...cli, "--revoke"], {
    cwd: p.cwd,
    env: { ...process.env, PAN_HOME: p.home },
  });
  expect(revoke.success).toBe(true);
  await expect(start(p)).rejects.toThrow("pan bootstrap");
});

test("revoking before PAN_HOME exists succeeds without creating it", async () => {
  const p = await project();
  const home = path.join(p.home, "unused");
  const revoke = Bun.spawnSync([...cli, "--revoke"], {
    cwd: p.cwd,
    env: { ...process.env, PAN_HOME: home },
  });
  expect(revoke.success, revoke.stderr.toString()).toBe(true);
  expect(existsSync(home)).toBe(false);
});

test("a saved branch in the source checkout survives failed restore and remains prunable after merge", async () => {
  const p = await project();
  await review(p);
  const [session] = (await start(p)).sessions;
  const root = path.dirname(session!.cwd);
  git(root, "commit", "--allow-empty", "-qm", "saved");
  const branch = git(root, "branch", "--show-current");
  await p.pan.release(session!.id);
  git(p.repo, "switch", branch);
  const draft = path.join(p.repo, "draft");
  await Bun.write(draft, "keep");
  const message = { ids: [session!.id], text: "FAST" };
  await expect(p.pan.send(message)).rejects.toThrow(/^(?!.*cleanup failed).*git worktree add/su);
  expect(git(p.repo, "branch", "--show-current")).toBe(branch);
  expect(await Bun.file(draft).text()).toBe("keep");
  git(p.repo, "switch", "main");
  git(p.repo, "merge", "--ff-only", branch);
  expect((await p.pan.pruneWorktrees()).removed).toEqual([branch]);
});

test("changed setup blocks restore, failed setup preserves the saved branch and hides secrets, retry restores it", async () => {
  const p = await project();
  await review(p);
  const [session] = (await start(p)).sessions;
  const root = path.dirname(session!.cwd);
  git(root, "commit", "--allow-empty", "-qm", "saved");
  const saved = git(root, "rev-parse", "HEAD");
  const branch = git(root, "branch", "--show-current");
  await p.pan.release(session!.id);
  expect(existsSync(root)).toBe(false);
  await configure(p, { ...setup, commands: [["sh", "-c", "cat local/key >&2; exit 7"]] });
  const message = { ids: [session!.id], text: "FAST" };
  await expect(p.pan.send(message)).rejects.toThrow("pan bootstrap");
  await review(p);
  await expect(p.pan.send(message)).rejects.toEqual(
    new Error(`${session!.id}: Worktree setup command 1 (sh) failed with exit code 7`),
  );
  expect(existsSync(root)).toBe(false);
  expect(git(p.repo, "rev-parse", branch)).toBe(saved);
  expect(git(p.repo, "worktree", "list").split("\n")).toHaveLength(1);
  await configure(p, setup);
  await expect(p.pan.send(message)).rejects.toThrow("pan bootstrap");
  await review(p);
  await p.pan.send(message);
  expect(await Bun.file(path.join(root, "ready")).text()).toBe(secret + "done\n");
  expect(git(root, "rev-parse", "HEAD")).toBe(saved);
});

test("setup failures on creation stop later commands and remove the new branch and checkout", async () => {
  const p = await project();
  const marker = path.join(p.home, "ran");
  await configure(p, { commands: [["git", "switch", "--detach"], ["false"], ["touch", marker]] });
  await review(p);
  await expect(start(p)).rejects.toThrow("command 2 (false) failed with exit code 1");
  await configure(p, {
    commands: [
      ["/missing/installer", "--hidden"],
      ["touch", marker],
    ],
  });
  await review(p);
  await expect(start(p)).rejects.toEqual(
    new Error("Worktree setup command 1 (installer) failed to start"),
  );
  expect(existsSync(marker)).toBe(false);
  expect(git(p.repo, "branch", "--list", "pan/*")).toBe("");
  expect(git(p.repo, "worktree", "list").split("\n")).toHaveLength(1);
});

test("unsafe paths, malformed setup and repository-supplied approval fail closed", async () => {
  const p = await project();
  for (const copy of [
    "../secret",
    "/etc/passwd",
    ".git/config",
    "sub/../key",
    "dir\\key",
    "./key",
  ]) {
    await configure(p, { copy: [copy] });
    await expect(start(p)).rejects.toThrow("copy");
  }
  for (const invalid of [
    { commands: [["echo", "\x1b[2J"]] },
    { commands: ["echo unsafe"] },
    { ...setup, approved: true },
  ]) {
    await configure(p, invalid);
    await expect(start(p)).rejects.toThrow("bootstrap.json");
  }
  await Bun.write(p.config, "{bad-json-" + secret);
  await expect(start(p)).rejects.toEqual(new Error("Cannot read bootstrap.json as JSON"));
  rmSync(p.config);
  symlinkSync(path.join(p.repo, "local/key"), p.config);
  await expect(start(p)).rejects.toThrow("regular file");
});

test("approved paths cannot follow a symlink out of the source project", async () => {
  const p = await project();
  await review(p);
  const local = path.join(p.repo, "local");
  const outside = path.join(p.home, "outside");
  await Bun.write(path.join(outside, "key"), "outside");
  rmSync(local, { recursive: true });
  symlinkSync(outside, local);
  await expect(start(p)).rejects.toThrow("copy");
  rmSync(local);
  mkdirSync(local);
  symlinkSync(path.join(outside, "key"), path.join(local, "key"));
  await expect(start(p)).rejects.toThrow("copy");
  expect(p.world.opened).toHaveLength(0);
});

test("copies reject destination symlinks in Git and never overwrite a checked-out file", async () => {
  const p = await project();
  const outside = path.join(p.home, "outside");
  mkdirSync(outside);
  const local = path.join(p.repo, "local");
  rmSync(local, { recursive: true });
  symlinkSync(outside, local);
  git(p.repo, "add", "-f", "local");
  git(p.repo, "commit", "-qm", "symlink in checkout");
  rmSync(local);
  await Bun.write(path.join(local, "key"), secret);
  await review(p);
  await expect(start(p)).rejects.toThrow("copy");
  expect(existsSync(path.join(outside, "key"))).toBe(false);
  git(p.repo, "add", "-f", "local");
  git(p.repo, "commit", "-qm", "tracked destination");
  await expect(start(p)).rejects.toThrow("copy");
  expect(git(p.repo, "branch", "--list", "pan/*")).toBe("");
  expect(git(p.repo, "worktree", "list").split("\n")).toHaveLength(1);
});

test("keeping a checkout does not rerun setup or overwrite local edits on resume", async () => {
  const p = await project();
  await review(p);
  const [session] = (await start(p)).sessions;
  const root = path.dirname(session!.cwd);
  await Bun.write(path.join(root, "dirty"), "keep");
  await Bun.write(path.join(root, "ready"), "edited");
  await p.pan.release(session!.id);
  expect(existsSync(root)).toBe(true);
  await configure(p, { commands: [["false"]] });
  await p.pan.send({ ids: [session!.id], text: "FAST" });
  expect(await Bun.file(path.join(root, "ready")).text()).toBe("edited");
});

test("only the exact host bootstrap.json project entry applies, ignoring repository instructions", async () => {
  const p = await project();
  await Bun.write(path.join(p.repo, ".pan-worktree.json"), JSON.stringify(setup));
  await Bun.write(
    path.join(p.home, "bootstrap.json"),
    JSON.stringify({ [p.repo + "-other"]: setup }),
  );
  const [session] = (await start(p)).sessions;
  expect(existsSync(path.join(session!.cwd, "../ready"))).toBe(false);
  expect(existsSync(path.join(session!.cwd, "../local/key"))).toBe(false);
});

test("unsafe approval storage fails before prompting or creating directories and unused storage cannot break launches", async () => {
  const p = await project();
  const dir = path.join(p.home, "bootstrap");
  symlinkSync(path.join(p.home, "missing"), dir);
  await expect(start(p)).rejects.toThrow("approval storage");
  rmSync(dir);
  await Bun.write(dir, "occupied");
  await expect(start(p)).rejects.toThrow("approval storage");
  await configure(p, {});
  expect((await start(p)).sessions).toHaveLength(1);
  const local = path.join(p.repo, "home");
  await Bun.write(path.join(local, "bootstrap.json"), JSON.stringify({ [p.repo]: setup }));
  const pan = new Pan({
    drivers: fakeDrivers().drivers,
    config: testConfig(local, { worktree: "worktree" }),
  });
  hosts.push(pan);
  await expect(
    pan.start({ agents: [{ profile: "codex" }], cwd: p.repo, text: "FAST" }),
  ).rejects.toThrow("outside the project");
  expect(existsSync(path.join(local, "bootstrap"))).toBe(false);
});

for (const sabotage of [
  ["git", "worktree", "lock", "."],
  ["rm", ".git"],
]) {
  test(
    "a failed restore cannot reuse a checkout left behind by " + sabotage.join(" "),
    async () => {
      const p = await project();
      await review(p);
      const [session] = (await start(p)).sessions;
      const root = path.dirname(session!.cwd);
      const branch = git(root, "branch", "--show-current");
      await p.pan.release(session!.id);
      expect(existsSync(root)).toBe(false);
      await configure(p, { commands: [["touch", "must-preserve"], sabotage, ["false"]] });
      await review(p);
      const message = { ids: [session!.id], text: "FAST retry" };
      await expect(p.pan.send(message)).rejects.toThrow("cleanup failed");
      expect(git(p.repo, "branch", "--list", branch)).toContain(branch);
      expect(existsSync(path.join(root, "must-preserve"))).toBe(true);
      await configure(p, {});
      await p.pan.dispose();
      hosts.splice(hosts.indexOf(p.pan), 1);
      const restarted = new Pan({ config: testConfig(p.home), drivers: p.drivers });
      hosts.push(restarted);
      await restarted.pruneWorktrees();
      await expect(restarted.send(message)).rejects.toThrow("incomplete");
      expect(p.world.opened).toHaveLength(1);
      expect(existsSync(path.join(root, "must-preserve"))).toBe(true);
    },
  );
}

test.skipIf(process.platform === "win32")(
  "a timed out setup stops its subprocess group and identifies the step",
  async () => {
    const p = await project();
    const tree = {
      repo: p.repo,
      path: p.repo,
      cwd: p.cwd,
      base: "main",
      branch: "worker",
      baseCommit: git(p.repo, "rev-parse", "HEAD"),
    };
    const commands = [["sh", "-c", "(sleep 0.6 && touch survived) & echo started > started; wait"]];
    const { signal } = new AbortController();
    await expect(initializeCheckout(tree, { copy: [], commands }, signal, 150)).rejects.toThrow(
      "command 1 (sh) timed out",
    );
    expect(existsSync(path.join(p.repo, "started"))).toBe(true);
    await Bun.sleep(700);
    expect(existsSync(path.join(p.repo, "survived"))).toBe(false);
  },
);

test.skipIf(process.platform === "win32")(
  "failed commands cannot leave a background process writing after rollback",
  async () => {
    const p = await project();
    const marker = path.join(p.home, "leaked");
    await configure(p, {
      commands: [["sh", "-c", '(sleep 0.4 && touch "$1") & exit 3', "sh", marker]],
    });
    await review(p);
    await expect(start(p)).rejects.toThrow("exit code 3");
    await Bun.sleep(550);
    expect(existsSync(marker)).toBe(false);
  },
);

test("only registered clients see a live review, disconnect cancels it without blocking unrelated worktrees", async () => {
  const p = await project();
  const server = serve(p.pan, 0, { token: "bootstrap-test" });
  const endpoint = { url: `ws://127.0.0.1:${server.port}/ws`, token: "bootstrap-test" };
  const reviewer = await connect(endpoint);
  const observer = await connect(endpoint);
  try {
    const seen: string[] = [];
    observer.subscribe((event) => seen.push(event.type));
    const requested = new Promise<string>((resolve) => {
      reviewer.subscribe((event) => {
        if (event.type === "bootstrap") resolve(event.id);
      });
    });
    await reviewer.bootstrap({ action: "watch" });
    const result = start(p);
    const id = await requested;
    await expect(observer.bootstrap({ action: "approve", id })).rejects.toThrow("expired");
    const other = await project();
    rmSync(other.config);
    const independent = await p.pan.start({
      cwd: other.repo,
      agents: [{ profile: "claude" }],
      text: "FAST",
    });
    expect(independent.sessions).toHaveLength(1);
    expect(seen).not.toContain("bootstrap");
    reviewer.close();
    await expect(result).rejects.toThrow("cancelled");
    await observer.bootstrap({ action: "watch" });
    await expect(observer.bootstrap({ action: "approve", id })).rejects.toThrow("expired");
    expect(p.world.opened).toHaveLength(1);
  } finally {
    observer.close();
    reviewer.close();
    await server.stop(true);
  }
});

test("failed setup preserves a newly created branch still registered at a moved checkout", async () => {
  const p = await project();
  const moved = path.join(p.home, "moved");
  await configure(p, { commands: [["git", "worktree", "move", ".", moved], ["false"]] });
  await review(p);
  await expect(start(p)).rejects.toThrow("cleanup failed");
  const branch = git(moved, "branch", "--show-current");
  expect(git(p.repo, "branch", "--list", branch)).toContain(branch);
  expect(git(moved, "rev-parse", "HEAD")).toBe(git(p.repo, "rev-parse", "HEAD"));
});

test("a locked detached registration under a symlinked home blocks rollback even when its directory is missing", async () => {
  const p = await project();
  const alias = path.join(tempHome(), "alias");
  symlinkSync(p.home, alias);
  const pan = new Pan({ config: testConfig(alias, { worktree: "worktree" }), drivers: p.drivers });
  hosts.push(pan);
  const moved = path.join(p.home, "moved");
  await configure(p, {
    commands: [
      ["git", "switch", "--detach"],
      ["git", "worktree", "lock", "."],
      ["sh", "-c", 'mv "$PWD" "$1"; exit 1', "sh", moved],
    ],
  });
  await review(p);
  await expect(start({ ...p, pan })).rejects.toThrow("cleanup failed");
  expect(git(p.repo, "worktree", "list")).toContain("detached HEAD");
  expect(git(p.repo, "branch", "--list", "pan/*")).toContain("pan/main/codex");
});

test("a replacement worktree at the failed setup path keeps its uncommitted work", async () => {
  const p = await project();
  await review(p);
  const [session] = (await start(p)).sessions;
  const root = path.dirname(session!.cwd);
  await p.pan.release(session!.id);
  const moved = path.join(p.home, "moved");
  const replace = [
    'git worktree move . "$1"',
    'git -C "$2" worktree add -qb replacement "$PWD"',
    'echo keep > "$PWD/draft"',
    "exit 1",
  ].join(" && ");
  await configure(p, { commands: [["sh", "-c", replace, "sh", moved, p.repo]] });
  await review(p);
  await expect(p.pan.send({ ids: [session!.id], text: "FAST" })).rejects.toThrow("cleanup failed");
  expect(git(root, "branch", "--show-current")).toBe("replacement");
  expect(await Bun.file(path.join(root, "draft")).text()).toBe("keep\n");
});

test("approval storage cannot be the project checkout itself", async () => {
  const p = await project(tempHome(), "bootstrap");
  await expect(start(p)).rejects.toThrow("outside the project");
});

for (const change of ["lock", "commit"]) {
  test(`failed restore keeps a new branch after setup runs ${change} but allows later pruning`, async () => {
    const p = await project();
    await review(p);
    const [session] = (await start(p)).sessions;
    const branch = git(session!.cwd, "branch", "--show-current");
    await p.pan.release(session!.id);
    const lockBranch =
      'touch "$(git rev-parse --git-common-dir)/$(git symbolic-ref HEAD).lock"; exit 1';
    const commit =
      "git -c commit.gpgsign=false -c user.name=t -c user.email=t@t commit -q --allow-empty -m saved; exit 1";
    await configure(p, { commands: [["sh", "-c", change === "lock" ? lockBranch : commit]] });
    await review(p);
    await expect(p.pan.send({ ids: [session!.id], text: "FAST" })).rejects.toThrow(
      "branch cleanup failed",
    );
    expect(git(p.repo, "branch", "--list", branch)).toContain(branch);
    expect(git(p.repo, "worktree", "list").split("\n")).toHaveLength(1);
    if (change === "lock") {
      rmSync(path.join(p.repo, ".git", "refs", "heads", branch + ".lock"));
    } else {
      expect(git(p.repo, "log", "-1", "--format=%s", branch)).toBe("saved");
      git(p.repo, "merge", "--ff-only", branch);
    }
    expect((await p.pan.pruneWorktrees()).removed).toEqual([branch]);
  });
}

test("CLI shows the host file and canonical project key to configure a new project", async () => {
  const p = await project();
  rmSync(p.config);
  const info = Bun.spawnSync(cli, { cwd: p.cwd, env: { ...process.env, PAN_HOME: p.home } });
  const output = info.stderr.toString();
  expect(output).toContain(p.config);
  expect(output).toContain(JSON.stringify(p.repo));
  expect(output).toContain("commands");
  expect(existsSync(path.join(p.home, "bootstrap"))).toBe(false);
});
