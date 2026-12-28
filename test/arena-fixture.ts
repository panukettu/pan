import { tempHome } from "./fake-driver.ts";

export function git(cwd: string, ...args: string[]) {
  const run = Bun.spawnSync([
    "git",
    "-C",
    cwd,
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@t",
    ...args,
  ]);
  if (run.exitCode) throw new Error(run.stderr.toString());
  return run.stdout.toString().trim();
}

export async function arenaRepo() {
  const cwd = tempHome();
  git(cwd, "init", "-q", "-b", "main");
  git(cwd, "config", "commit.gpgsign", "false");
  await Bun.write(cwd + "/original", "base\n");
  git(cwd, "add", "original");
  git(cwd, "commit", "-qm", "base");
  return cwd;
}
