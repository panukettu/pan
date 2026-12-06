import type { GitInfo } from "./state.ts";

const STATUS = ["--no-optional-locks", "status", "--porcelain=v2", "--branch"];
const HEADER = /^# branch\.(?<key>\S+) (?<value>.*)$/u;
const AHEAD_BEHIND = /^\+(?<ahead>\d+) -(?<behind>\d+)$/u;
const DETACHED = "(detached)";
const SHORT_ID = 7;

function branchName(headers: Map<string, string>) {
  const head = headers.get("head") ?? "";
  return head === DETACHED ? (headers.get("oid") ?? "").slice(0, SHORT_ID) : head;
}

/** `git status --porcelain=v2 --branch` as the status line shows it. */
export function parseStatus(text: string): GitInfo {
  const lines = text.split("\n").filter(Boolean);
  const headers = new Map(
    lines.flatMap((line): [string, string][] => {
      const header = HEADER.exec(line)?.groups;
      return header?.["key"] ? [[header["key"], header["value"] ?? ""]] : [];
    }),
  );
  const counts = AHEAD_BEHIND.exec(headers.get("ab") ?? "")?.groups;
  return {
    branch: branchName(headers),
    dirty: lines.some((line) => !line.startsWith("#")),
    upstream: headers.has("upstream"),
    ahead: Number(counts?.["ahead"] ?? 0),
    behind: Number(counts?.["behind"] ?? 0),
  };
}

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
