import { createContext, useContext, useEffect, useMemo, useState } from "react";

import { isLogin } from "../src/shared/pull-request-news.ts";
import type { LineAnchor, PullRequest, PullRequestEvent } from "../src/types.ts";
import type { Workspace } from "./desk.ts";
import { usePR } from "./pull-session.ts";
import { code, readPatch } from "./review-data.ts";

type Submitted = Extract<PullRequestEvent, { kind: "review" }>;
function mine(pull: PullRequest) {
  return pull.timeline
    .filter((e): e is Submitted => e.kind === "review" && isLogin(e.comment.author, pull.pr.login))
    .toReversed();
}
function substantive(r: Submitted) {
  return r.state === "approved" || r.state === "changesRequested" || Boolean(r.comment.body.trim());
}
export function useSince(pull: PullRequest, id = "") {
  const reviews = useMemo(() => mine(pull), [pull]);
  const [choice, setChoice] = useState({ id, path: "" });
  const select = (id: string, path = "") => setChoice({ id, path });
  useEffect(() => {
    if (choice.path) {
      queueMicrotask(() =>
        setChoice((current) => (current === choice ? { ...current, path: "" } : current)),
      );
    }
  }, [choice]);
  const selected = reviews.find((r) => r.comment.ref.id === choice.id);
  const start = () => select((reviews.find(substantive) ?? reviews[0])?.comment.ref.id ?? "");
  return { id: choice.id, reviews, selected, select, start, path: choice.path };
}

async function fullReview(desk: Workspace, pr: PullRequest["pr"], version: string) {
  try {
    const review = await desk.api.review({ kind: "pr", pr });
    return review.version === version ? review : undefined;
  } catch {
    return undefined;
  }
}
function comparison(desk: Workspace, pr: PullRequest["pr"], version: string) {
  let snapshot: ReturnType<typeof fullReview> | undefined;
  const full = async () => (snapshot ??= fullReview(desk, pr, version));
  const patches = new Map<string, ReturnType<typeof readPatch>>();
  const check = async (line: LineAnchor) => {
    const review = await full();
    const file = review?.files.find((f) => f.path === line.path);
    if (!review || !file) {
      return false;
    }
    const patch = patches.get(line.path) ?? readPatch(desk, review, file, false);
    patches.set(line.path, patch);
    const { diff } = await patch;
    return code(diff, line) !== undefined;
  };
  return { full, check };
}
export function useComparison(enabled: boolean) {
  const { pull, session } = usePR();
  return useMemo(
    () =>
      enabled ? comparison(session.desk, session.pr, `${pull.baseBranch}@${pull.head}`) : null,
    [pull, session, enabled],
  );
}
interface Comparison extends ReturnType<typeof comparison> {
  openFile: (path: string) => void;
}
export const SinceContext = createContext<Comparison | null>(null);
interface Verified {
  line: LineAnchor;
  check: Comparison["check"];
}
export function useCommentable(target: LineAnchor | null) {
  const check = useContext(SinceContext)?.check;
  const [verified, setVerified] = useState<Verified>();
  useEffect(() => {
    if (!check || target?.side !== "new") {
      return undefined;
    }
    let live = true;
    const verify = async () => {
      if ((await check(target)) && live) {
        setVerified({ line: target, check });
      }
    };
    void verify();
    return () => {
      live = false;
    };
  }, [check, target]);
  return !check || Boolean(verified && verified.check === check && verified.line === target);
}
