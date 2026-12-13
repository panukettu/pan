import { parseStatus } from "../shared/git.ts";
import type { GitInfo } from "../types.ts";

export { parseStatus } from "../shared/git.ts";

const STATUS = ["--no-optional-locks", "status", "--porcelain=v2", "--branch"];

/** The working tree `cwd` is in; null outside a repository or without git. */
export async function gitInfo(cwd: string): Promise<GitInfo | null> {
  try {
    const proc = Bun.spawn(["git", "-C", cwd, ...STATUS], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    const text = await proc.stdout.text();
    return (await proc.exited) === 0 ? parseStatus(text) : null;
  } catch {
    return null;
  }
}
