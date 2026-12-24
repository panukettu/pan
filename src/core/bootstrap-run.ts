import { addAbortListener } from "node:events";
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

interface SetupLimits {
  signal: AbortSignal;
  timeoutMs: number;
}

function spawnCommand(cwd: string, argv: string[], step: string) {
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
    throw new Error(`${step} failed to start`);
  }
}

async function runCommand(cwd: string, argv: string[], step: string, limits: SetupLimits) {
  const { signal, timeoutMs } = limits;
  signal.throwIfAborted();
  const child = spawnCommand(cwd, argv, step);
  const stop = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  using _stop = addAbortListener(stop, () => terminate(child, "SIGKILL"));
  const code = await child.exited;
  terminate(child, "SIGKILL");
  signal.throwIfAborted();
  if (stop.aborted) {
    throw new Error(`${step} timed out`);
  }
  if (code !== 0) {
    throw new Error(`${step} failed with exit code ${code}`);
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
  setup: BootstrapSetup,
  signal: AbortSignal,
  timeoutMs = 300_000,
) {
  directory(tree.path, path.relative(tree.path, tree.cwd), true);
  for (const [i, file] of setup.copy.entries()) {
    signal.throwIfAborted();
    try {
      await copyFile(tree, file);
    } catch {
      throw new Error(
        `Worktree setup could not copy file ${i + 1}. Check for missing files, symlinks or existing destinations.`,
      );
    }
  }
  for (const [i, argv] of setup.commands.entries()) {
    const step = `Worktree setup command ${i + 1} (${path.basename(argv[0] ?? "")})`;
    await runCommand(tree.path, argv, step, { signal, timeoutMs });
  }
}
