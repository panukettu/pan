import { constants, lstatSync, mkdirSync } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";

import { headlessEnv } from "../shared/env.ts";
import type { BootstrapSetup, Worktree } from "../types.ts";
import { DETACHED, terminate } from "./proc.ts";

function directory(root: string, relative: string, create: boolean) {
  let dir = root;
  for (const part of relative.split("/")) {
    if (part === "..") {
      throw new Error("Directory outside worktree");
    }
    dir = path.join(dir, part);
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (create && !stat) {
      mkdirSync(dir, { mode: 0o700 });
    } else if (!stat?.isDirectory()) {
      throw new Error("Expected a directory without symlinks");
    }
  }
  return dir;
}

async function copyFile(tree: Worktree, relative: string) {
  const parent = path.dirname(relative);
  const name = path.basename(relative);
  const source = path.join(directory(tree.repo, parent, false), name);
  if (!lstatSync(source).isFile()) {
    throw new Error("Expected a regular file");
  }
  const target = path.join(directory(tree.path, parent, true), name);
  await using input = await open(source, constants.O_RDONLY + constants.O_NOFOLLOW);
  await using output = await open(target, "wx", 0o600);
  await output.writeFile(input.createReadStream({ autoClose: false }));
}

function spawnCommand(cwd: string, argv: string[], number: number) {
  try {
    return Bun.spawn(argv, {
      cwd,
      env: headlessEnv(process.env),
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      detached: DETACHED,
    });
  } catch {
    throw new Error(`Worktree setup command ${number} failed to start`);
  }
}

async function runCommand(cwd: string, argv: string[], number: number, timeoutMs: number) {
  const child = spawnCommand(cwd, argv, number);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    terminate(child, "SIGKILL");
  }, timeoutMs);
  const code = await child.exited;
  clearTimeout(timer);
  if (timedOut) {
    throw new Error(`Worktree setup command ${number} timed out`);
  }
  terminate(child, "SIGKILL");
  if (code !== 0) {
    throw new Error(`Worktree setup command ${number} failed with exit code ${code}`);
  }
}

export function prepareDestination(home: string, tree: Worktree) {
  const parent = path.relative(home, path.dirname(tree.path));
  directory(home, parent, true);
  if (lstatSync(tree.path, { throwIfNoEntry: false })) {
    throw new Error("Worktree destination already exists");
  }
}

export async function initializeCheckout(
  tree: Worktree,
  setup: BootstrapSetup | null,
  timeoutMs = 300_000,
) {
  if (!setup) {
    mkdirSync(tree.cwd, { recursive: true });
    return;
  }
  directory(tree.path, path.relative(tree.path, tree.cwd), true);
  for (const [i, file] of setup.copy.entries()) {
    try {
      await copyFile(tree, file);
    } catch {
      throw new Error(
        `Worktree setup could not copy file ${i + 1}. Check for missing files, symlinks or existing destinations.`,
      );
    }
  }
  for (const [i, argv] of setup.commands.entries()) {
    await runCommand(tree.path, argv, i + 1, timeoutMs);
  }
}
