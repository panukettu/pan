import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, statSync, symlinkSync } from "node:fs";
import path from "node:path";

import { Pan } from "../src/core/pan.ts";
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
  const config = path.join(repo, ".pan-worktree.json");
  await Bun.write(config, JSON.stringify(setup));
  await Bun.write(path.join(repo, "local/key"), secret);
  const { world, drivers } = fakeDrivers();
  const pan = new Pan({
    drivers,
    config: testConfig(home, {
      worktree: "worktree",
      worktreeCleanup: "delete",
      permissions: "full",
    }),
  });
  hosts.push(pan);
  return { repo, home, cwd, config, pan, world };
}

type Project = Awaited<ReturnType<typeof project>>;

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

test("unapproved and denied setup blocks even full-permission starts without creating a checkout", async () => {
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
  expect(screen).toContain("local/key");
  expect(screen).toContain("echo done >> ready");
  await expect(start(p)).rejects.toThrow("pan bootstrap");
  expect(p.world.opened).toHaveLength(0);
  expect(git(p.repo, "branch", "--list", "pan/*")).toBe("");
  expect(git(p.repo, "worktree", "list").split("\n")).toHaveLength(1);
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
  await Bun.write(p.config, JSON.stringify({ ...setup, copy: [] }));
  await expect(start(p)).rejects.toThrow("pan bootstrap");
  await Bun.write(
    p.config,
    JSON.stringify({
      ...setup,
      commands: [
        ["cp", "local/key", "ready"],
        ["sh", "-c", "echo changed >> ready"],
      ],
    }),
  );
  await expect(start(p)).rejects.toThrow("pan bootstrap");
  await review(p);
  const revoke = Bun.spawnSync([...cli, "--revoke"], {
    cwd: p.cwd,
    env: { ...process.env, PAN_HOME: p.home },
  });
  expect(revoke.success).toBe(true);
  await expect(start(p)).rejects.toThrow("pan bootstrap");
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
  await Bun.write(
    p.config,
    JSON.stringify({ ...setup, commands: [["sh", "-c", "cat local/key >&2; exit 7"]] }),
  );
  const message = { ids: [session!.id], text: "FAST" };
  await expect(p.pan.send(message)).rejects.toThrow("pan bootstrap");
  await review(p);
  await expect(p.pan.send(message)).rejects.toEqual(
    new Error(`${session!.id}: Worktree setup command 1 failed with exit code 7`),
  );
  expect(existsSync(root)).toBe(false);
  expect(git(p.repo, "rev-parse", branch)).toBe(saved);
  expect(git(p.repo, "worktree", "list").split("\n")).toHaveLength(1);
  await Bun.write(p.config, JSON.stringify(setup));
  await expect(p.pan.send(message)).rejects.toThrow("pan bootstrap");
  await review(p);
  await p.pan.send(message);
  expect(await Bun.file(path.join(root, "ready")).text()).toBe(secret + "done\n");
  expect(git(root, "rev-parse", "HEAD")).toBe(saved);
});

test("setup failures on creation stop later commands and remove the new branch and checkout", async () => {
  const p = await project();
  const marker = path.join(p.home, "ran");
  await Bun.write(
    p.config,
    JSON.stringify({ commands: [["git", "switch", "--detach"], ["false"], ["touch", marker]] }),
  );
  await review(p);
  await expect(start(p)).rejects.toThrow("command 2 failed");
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
    await Bun.write(p.config, JSON.stringify({ copy: [copy] }));
    await expect(start(p)).rejects.toThrow("copy");
  }
  for (const invalid of [
    { commands: [["echo", "\x1b[2J"]] },
    { commands: ["echo unsafe"] },
    { ...setup, approved: true },
  ]) {
    await Bun.write(p.config, JSON.stringify(invalid));
    await expect(start(p)).rejects.toThrow(".pan-worktree.json");
  }
  await Bun.write(p.config, "{bad-json-" + secret);
  await expect(start(p)).rejects.toEqual(new Error("Cannot read .pan-worktree.json as JSON"));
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
  await Bun.write(p.config, JSON.stringify({ commands: [["false"]] }));
  await p.pan.send({ ids: [session!.id], text: "FAST" });
  expect(await Bun.file(path.join(root, "ready")).text()).toBe("edited");
});
