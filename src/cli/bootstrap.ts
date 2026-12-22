import { createInterface } from "node:readline/promises";

import { BOOTSTRAP_FILE, readBootstrap, setBootstrapApproval } from "../core/bootstrap.ts";
import { panHome } from "../core/config.ts";
import { run } from "../core/proc.ts";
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

async function projectRoot() {
  const { code, stdout } = await run(["git", "rev-parse", "--show-toplevel"]);
  if (code !== 0) {
    throw new Error("Run pan bootstrap inside the source Git project");
  }
  return stdout.replace(/\n$/u, "");
}

async function review(repo: string) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error("Review worktree setup in an interactive terminal");
  }
  const setup = await readBootstrap(repo);
  if (!setup) {
    throw new Error(
      `No worktree setup. Add copy or commands to ${BOOTSTRAP_FILE} in the project root.`,
    );
  }
  out(`Worktree setup for ${JSON.stringify(repo)}`);
  out(JSON.stringify(setup, null, 2));
  out(
    "Copied files are visible to agents. Commands run as you and can execute code in future checkouts.",
  );
  return (await confirmSetup()) ? setup : null;
}

export async function reviewBootstrap(revoke: boolean) {
  const repo = await projectRoot();
  const setup = revoke ? null : await review(repo);
  setBootstrapApproval(panHome(), repo, setup);
  if (!revoke && !setup) {
    throw new Error("Worktree setup declined");
  }
  out(revoke ? "Worktree setup approval revoked" : "Worktree setup approved");
}
