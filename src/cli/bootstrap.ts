import { createInterface } from "node:readline/promises";

import {
  bootstrapProject,
  bootstrapRoot,
  BootstrapRequiredError,
  revokeBootstrap,
} from "../core/bootstrap.ts";
import { panHome } from "../core/config.ts";
import { out } from "./watch.ts";

async function confirmSetup() {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await terminal.question("Approve this setup for future worktrees? [y/N] ");
    return /^(?:y|yes)$/iu.test(answer.trim());
  } finally {
    terminal.close();
  }
}

async function review(home: string) {
  const project = await bootstrapProject(home, process.cwd());
  const { repo, path, setup } = project;
  if (!setup.copy.length && !setup.commands.length) {
    throw new Error(
      `Add a project entry to ${path}, for example\n${JSON.stringify({ [repo]: { copy: [".env.local"], commands: [["bun", "install"]] } }, null, 2)}`,
    );
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error("Review worktree setup in an interactive terminal");
  }
  const review = new BootstrapRequiredError(project);
  out(`Worktree setup for ${JSON.stringify(repo)} in ${path}`);
  out(JSON.stringify(setup, null, 2));
  out(
    "Copied files are visible to agents. Commands run as you and can execute code in future checkouts.",
  );
  return review;
}

export async function reviewBootstrap(revoke: boolean) {
  const home = panHome();
  if (revoke) {
    revokeBootstrap(home, await bootstrapRoot(process.cwd()));
    out("Worktree setup approval revoked");
    return;
  }
  const request = await review(home);
  if (!(await confirmSetup())) {
    revokeBootstrap(home, request.project.repo);
    throw new Error("Worktree setup declined");
  }
  if (!request.approve(home)) {
    throw new Error("Setup changed. Run pan bootstrap again.");
  }
  out("Worktree setup approved");
}
