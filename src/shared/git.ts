import type { GitInfo } from "../types.ts";

const HEADER = /^# branch\.(?<key>\S+) (?<value>.*)$/u;
const AHEAD_BEHIND = /^\+(?<ahead>\d+) -(?<behind>\d+)$/u;
const DETACHED = "(detached)";
const SHORT_ID = 7;

export function shortCommit(id: string) {
  return id.slice(0, SHORT_ID);
}

function branchName(headers: Map<string, string>) {
  const head = headers.get("head") ?? "";
  return head === DETACHED ? shortCommit(headers.get("oid") ?? "") : head;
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
