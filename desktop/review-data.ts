import { processFile, type FileDiffMetadata } from "@pierre/diffs";
import { useContext, useEffect, useState, type ContextType } from "react";

import { errorText } from "../src/shared/errors.ts";
import type { BranchCommit, LineAnchor, Review, ReviewFile, ReviewPatch } from "../src/types.ts";
import type { Workspace, ReviewTarget } from "./desk.ts";
import { PullContext } from "./pull-session.ts";
import { language } from "./review-languages.ts";

function emptyLabel(file: ReviewFile, ignore: boolean) {
  if (file.oldPath && !file.additions && !file.deletions) {
    return "";
  }
  return ignore ? "only whitespace changed" : "empty";
}

export const direction = /[\u061c\u200f\u202a-\u202e\u2066-\u2069]/u;
function parse(file: ReviewFile, patch: ReviewPatch, key: string, ignore: boolean) {
  if (patch.kind !== "text") {
    return { file, label: patch.kind === "large" ? "large file" : "binary", diff: undefined };
  }
  const empty = emptyLabel(file, ignore);
  if (!patch.patch) {
    return { file, label: empty, diff: undefined };
  }
  const diff = processFile(patch.patch, {
    isGitDiff: true,
    throwOnError: true,
    disableLineMatching: true,
    cacheKey: key,
  });
  if (!diff) {
    throw new Error("invalid patch");
  }
  diff.name = file.path;
  diff.prevName = file.oldPath;
  diff.lang = language(file.path);
  return {
    file,
    label: diff.hunks.length ? "" : empty,
    diff,
    warning: direction.test(patch.patch),
  };
}

export function code(diff: FileDiffMetadata | undefined, anchor: LineAnchor) {
  if (!diff) {
    return undefined;
  }
  const { startLine, line, side } = anchor;
  const prefix = side === "old" ? "deletion" : "addition";
  for (const hunk of diff.hunks) {
    const first = hunk[`${prefix}Start`];
    const count = hunk[`${prefix}Count`];
    if (startLine >= first && line < first + count) {
      const offset = hunk[`${prefix}LineIndex`] - first;
      const lines = diff[`${prefix}Lines`];
      return lines
        .slice(offset + startLine, offset + line + 1)
        .join("")
        .replace(/\r?\n$/u, "");
    }
  }
  return undefined;
}

export function useCommits(desk: Workspace, session: string) {
  const [commits, setCommits] = useState<BranchCommit[]>([]);
  const [problem, setProblem] = useState("");
  useEffect(() => {
    if (!session || !desk.snapshot().host?.capabilities.includes("branchReview")) {
      return undefined;
    }
    let active = true;
    const read = async () => {
      try {
        const branch = await desk.api.branchReview(session);
        if (active) {
          setCommits(branch?.commits ?? []);
        }
      } catch (error) {
        if (active) {
          setProblem(errorText(error));
        }
      }
    };
    void read();
    return () => {
      active = false;
    };
  }, [desk, session]);
  return { commits, problem };
}

const fileLists = new WeakMap<ReviewTarget, ReviewFile[]>();

interface Snapshot {
  revision: number;
  review?: Review;
  error?: string;
}

function pathOrder(a: Pick<ReviewFile, "path">, b: Pick<ReviewFile, "path">) {
  if (a.path === b.path) {
    return 0;
  }
  return a.path < b.path ? -1 : 1;
}

export function chosenFiles<T extends Pick<ReviewFile, "path">>(files: T[], paths: string[]) {
  const chosen = new Set(paths);
  return files.filter((file) => !chosen.size || chosen.has(file.path)).toSorted(pathOrder);
}

async function readSnapshot(
  desk: Workspace,
  source: ReviewTarget["source"],
  paths: string[],
  revision: number,
): Promise<Snapshot> {
  try {
    const data = await desk.api.review(source);
    const mixed = data.mixed?.filter((path) => !paths.length || paths.includes(path));
    return { revision, review: { ...data, mixed, files: chosenFiles(data.files, paths) } };
  } catch (error) {
    return { revision, error: errorText(error) };
  }
}

type PullState = NonNullable<ContextType<typeof PullContext>>["session"];
async function accept(target: ReviewTarget, { review }: Snapshot, session?: PullState) {
  const valid = !session || (await session.checkSnapshot(review?.version));
  if (valid && review) {
    fileLists.set(target, review.files);
  }
  return valid;
}

/** The files of a range outside its diff, without reading again what the diff has loaded. */
export function useFiles(desk: Workspace, target: ReviewTarget) {
  const session = useContext(PullContext)?.session;
  const [files, setFiles] = useState(() => fileLists.get(target) ?? []);
  useEffect(() => {
    if (fileLists.has(target)) {
      return undefined;
    }
    let active = true;
    const read = async () => {
      const result = await readSnapshot(desk, target.source, target.files, 0);
      if (active && (await accept(target, result, session)) && active) {
        setFiles(result.review?.files ?? []);
      }
    };
    void read();
    return () => {
      active = false;
    };
  }, [desk, target, session]);
  return files;
}

function useSnapshot(desk: Workspace, target: ReviewTarget) {
  const session = useContext(PullContext)?.session;
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [request, setRequest] = useState({ source: target.source, revision: 0 });
  const { revision, source } = request;
  useEffect(() => {
    let active = true;
    const read = async () => {
      const result = await readSnapshot(desk, source, target.files, revision);
      if (!active) {
        return;
      }
      const valid = await accept(target, result, session);
      if (active) {
        setSnapshot((previous) =>
          valid ? { ...previous, error: undefined, ...result } : { ...previous, revision },
        );
      }
    };
    void read();
    return () => {
      active = false;
    };
  }, [desk, target, revision, source, session]);
  const busy = snapshot?.revision !== revision;
  return {
    review: snapshot?.review,
    error: snapshot?.error,
    busy,
    reload:
      session?.reload ??
      (() => setRequest({ source: snapshot?.review?.source ?? source, revision: revision + 1 })),
  };
}

interface VersionCheck {
  review: Review;
  stale: boolean;
  error?: string;
}

async function versionCheck(desk: Workspace, review: Review): Promise<VersionCheck> {
  try {
    const current = await desk.api.reviewVersion(review.source);
    return { review, stale: current !== review.version };
  } catch (error) {
    return { review, stale: false, error: errorText(error) };
  }
}

function useStale(desk: Workspace, review?: Review) {
  const [result, setResult] = useState<VersionCheck>();
  const session = desk.snapshot().selected;
  useEffect(() => {
    if (!review || review.source.kind === "pr") {
      return undefined;
    }
    let latest = 0;
    const check = async () => {
      latest += 1;
      const ticket = latest;
      const result = await versionCheck(desk, review);
      if (ticket === latest) {
        setResult(result);
      }
    };
    globalThis.addEventListener("focus", check);
    globalThis.addEventListener("pan-shell-ended", check);
    const stop = desk.api.subscribe((event) => {
      if (event.type === "turn" && event.phase === "ended" && event.sessionId === session) {
        void check();
      }
    });
    return () => {
      latest += 1;
      stop();
      globalThis.removeEventListener("pan-shell-ended", check);
      globalThis.removeEventListener("focus", check);
    };
  }, [desk, review, session]);
  return result?.review === review ? result : undefined;
}

type Change = ReturnType<typeof parse>;

export async function readPatch(
  desk: Workspace,
  review: Review,
  file: ReviewFile,
  ignoreWhitespace: boolean,
): Promise<Change> {
  const { root, range } = review;
  const { path, oldPath } = file;
  try {
    const patch = await desk.api.reviewPatch({ root, range, path, oldPath, ignoreWhitespace });
    return parse(
      file,
      patch,
      JSON.stringify([root, range, path, ignoreWhitespace]),
      ignoreWhitespace,
    );
  } catch (error) {
    return { file, label: `failed · ${errorText(error)}`, diff: undefined };
  }
}

interface Loaded {
  review: Review;
  ignore: boolean;
  entries: Change[];
}

function useChanges(desk: Workspace, ignore: boolean, review?: Review) {
  const [loaded, setLoaded] = useState<Loaded>();
  useEffect(() => {
    if (!review) {
      return undefined;
    }
    let active = true;
    const queue = review.files.entries();
    const entries: Change[] = [];
    let frame = 0;
    const publish = () => {
      frame = 0;
      setLoaded({ review, ignore, entries: entries.filter(Boolean) });
    };
    const read = async () => {
      for (const [index, file] of queue) {
        entries[index] = await readPatch(desk, review, file, ignore);
        if (!active) {
          return;
        }
        frame ||= requestAnimationFrame(publish);
      }
    };
    for (let i = 0; i < 6; i += 1) {
      void read();
    }
    return () => {
      active = false;
      cancelAnimationFrame(frame);
    };
  }, [review, desk, ignore]);
  return loaded && loaded.review === review && loaded.ignore === ignore ? loaded.entries : [];
}

function emptyReview({ files, unreadable, mixed = [] }: Review) {
  return files.length + unreadable.length + mixed.length === 0;
}

export function useReview(desk: Workspace, target: ReviewTarget, ignore: boolean) {
  const snapshot = useSnapshot(desk, target);
  const check = useStale(desk, snapshot.review);
  const changes = useChanges(desk, ignore, snapshot.review);
  const pending = snapshot.busy || changes.length !== (snapshot.review?.files.length ?? 0);
  return {
    ...snapshot,
    empty: snapshot.review && emptyReview(snapshot.review),
    stale: check?.stale,
    error: snapshot.error ?? check?.error,
    changes,
    pending,
  };
}

export function fileLabel({ path, oldPath }: Pick<ReviewFile, "path" | "oldPath">) {
  return oldPath ? `${oldPath} → ${path}` : path;
}

export function sideOf(anchor: LineAnchor) {
  return anchor.side === "old" ? "deletions" : "additions";
}
