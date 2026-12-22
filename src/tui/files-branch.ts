import { shortCommit } from "../shared/git.ts";
import type { BranchFile, BranchReview } from "../types.ts";

/** A commit of the reviewed branch: `path` is its id, `name` its subject. */
export interface CommitEntry {
  kind: "commit";
  path: string;
  name: string;
}

export interface BranchFileEntry extends BranchFile {
  kind: "branch";
}

export type BranchEntry = CommitEntry | BranchFileEntry;
type BranchRow = BranchEntry | { kind: "heading"; text: string };

function group(label: string, entries: BranchEntry[]): BranchRow[] {
  return entries.length
    ? [{ kind: "heading", text: `${label} · ${entries.length}` }, ...entries]
    : [];
}

export function branchRows({ commits, files }: BranchReview): BranchRow[] {
  return [
    ...group(
      "commits",
      commits.map(({ id, subject }) => ({ kind: "commit", path: id, name: subject })),
    ),
    ...group(
      "files",
      files.map((file) => ({ ...file, kind: "branch" })),
    ),
  ];
}

/** `pan/main/claude/01-02/03-04 · main@1a2b3c4` */
export function branchName({ branch, base, baseCommit }: BranchReview) {
  return `${branch} · ${base}@${shortCommit(baseCommit)}`;
}
