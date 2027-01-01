import type {
  MergeBlocker,
  MergeMethod,
  PullRequestAction,
  PullRequestCheck,
  PullRequestMerging,
} from "../types.ts";
import { GitHubError, rest } from "./github.ts";
import type { RawMergeMethod, RawMergeState, RawPullRequest } from "./pull-request-queries.ts";
import { type Action, apiPath, mutate, type Target } from "./pull-request-target.ts";

const METHODS = { MERGE: "merge", SQUASH: "squash", REBASE: "rebase" } as const;
const RAW_METHODS = { merge: "MERGE", squash: "SQUASH", rebase: "REBASE" } as const;
/** GitHub would merge it, whatever else there is to say about it. */
const MERGEABLE = new Set(["CLEAN", "HAS_HOOKS", "UNSTABLE"]);

/** What reading a pull request takes apart from the pull request itself. */
export interface MergeFacts {
  raw: RawPullRequest;
  checks: PullRequestCheck[];
  /** a conversation is not resolved */
  unresolved: boolean;
  /** the account may write to the repository */
  writer: boolean;
}

type PlainKind = Exclude<MergeBlocker["kind"], "reviews" | "checks">;

function when(holds: boolean | undefined, kind: PlainKind): MergeBlocker[] {
  return holds ? [{ kind }] : [];
}

function unmetChecks({ raw, checks }: MergeFacts): MergeBlocker[] {
  const known = new Set(checks.map(({ name }) => name));
  const expected = raw.baseRef?.refUpdateRule?.requiredStatusCheckContexts ?? [];
  const missing = expected.filter((name) => !known.has(name));
  const unmet = checks.filter(
    ({ required, state }) => required && (state === "failing" || state === "pending"),
  );
  const names = [...new Set([...unmet.map(({ name }) => name), ...missing])];
  return names.length > 0 ? [{ kind: "checks", names }] : [];
}

function reviewBlocker({ reviewDecision, baseRef }: RawPullRequest): MergeBlocker[] {
  if (reviewDecision === "CHANGES_REQUESTED") {
    return [{ kind: "changesRequested" }];
  }
  const required = baseRef?.refUpdateRule?.requiredApprovingReviewCount ?? 1;
  return reviewDecision === "REVIEW_REQUIRED"
    ? [{ kind: "reviews", required: Math.max(1, required) }]
    : [];
}

/** Why GitHub's rules keep it from being merged; empty when they don't. */
function rulesInTheWay(facts: MergeFacts): MergeBlocker[] {
  const { raw, unresolved } = facts;
  const { mergeStateStatus: state, baseRef } = raw;
  if (MERGEABLE.has(state)) {
    return [];
  }
  const known = [
    ...when(state === "BEHIND", "behind"),
    ...reviewBlocker(raw),
    ...unmetChecks(facts),
    ...when(unresolved && baseRef?.refUpdateRule?.requiresConversationResolution, "conversations"),
  ];
  return known.length > 0 ? known : when(state === "BLOCKED", "other");
}

function conflicts({ mergeable, mergeStateStatus }: RawMergeState) {
  return mergeable === "CONFLICTING" || mergeStateStatus === "DIRTY";
}

function blockersOf(facts: MergeFacts): MergeBlocker[] {
  const { raw } = facts;
  return [
    ...when(raw.stack !== null, "stack"),
    ...when(raw.isDraft, "draft"),
    ...when(conflicts(raw), "conflicts"),
    ...rulesInTheWay(facts),
  ];
}

function methodsOf(raw: RawPullRequest): PullRequestMerging["methods"] {
  const { repository, baseRef } = raw;
  const linear = baseRef?.refUpdateRule?.requiresLinearHistory ?? false;
  const all = [
    [repository.mergeCommitAllowed && !linear, "merge", raw.mergeTitle, raw.mergeBody],
    [repository.squashMergeAllowed, "squash", raw.squashTitle, raw.squashBody],
    [repository.rebaseMergeAllowed, "rebase", "", ""],
  ] as const;
  return all
    .filter(([allowed]) => allowed)
    .map(([, method, title, body]) => ({ method, title, body }));
}

function autoOf(raw: RawPullRequest): PullRequestMerging["auto"] {
  const { autoMergeRequest: auto, viewerCanDisableAutoMerge: canCancel } = raw;
  return (
    auto && {
      by: auto.enabledBy?.login ?? "ghost",
      method: METHODS[auto.mergeMethod],
      canCancel,
    }
  );
}

function preferredOf(raw: RawPullRequest, methods: PullRequestMerging["methods"]): MergeMethod {
  const preferred = METHODS[raw.repository.viewerDefaultMergeMethod];
  const usable = methods.some(({ method }) => method === preferred);
  return usable ? preferred : (methods[0]?.method ?? preferred);
}

function queueOf(raw: RawPullRequest, ready: boolean): PullRequestMerging["queue"] {
  const { isMergeQueueEnabled, mergeQueueEntry: entry, mergeStateStatus: state } = raw;
  return isMergeQueueEnabled ? { entry, canJoin: ready && !entry && MERGEABLE.has(state) } : null;
}

export function mergingOf(facts: MergeFacts): PullRequestMerging {
  const { raw, writer } = facts;
  const isOpen = raw.state === "OPEN";
  const mayMerge = writer && isOpen;
  const blockers = isOpen ? blockersOf(facts) : [];
  const methods = mayMerge && !raw.isMergeQueueEnabled ? methodsOf(raw) : [];
  return {
    methods,
    preferred: preferredOf(raw, methods),
    blockers,
    auto: autoOf(raw),
    canAuto: isOpen && raw.viewerCanEnableAutoMerge && !raw.stack,
    queue: queueOf(raw, mayMerge && blockers.length === 0),
  };
}

/** GitHub lets an admin merge past the rules without asking, so a merge that breaks them stops here. */
function mergeRefusal(state: RawMergeState, queued: boolean) {
  if (state.isDraft) {
    return "this pull request is a draft";
  }
  if (conflicts(state)) {
    return "this pull request conflicts with its base branch";
  }
  if (state.isMergeQueueEnabled && !queued) {
    return "the base branch takes pull requests through its merge queue";
  }
  if (MERGEABLE.has(state.mergeStateStatus)) {
    return null;
  }
  return state.mergeStateStatus === "UNKNOWN"
    ? "GitHub is still working out whether this can be merged: try again"
    : "the rules of the base branch block this merge";
}

/** Why Pan doesn't ask GitHub for a merge now or later; null when it does. */
export function notMergeable(action: PullRequestAction, { raw: state }: Target) {
  const { kind } = action;
  const joins = (kind === "autoMerge" || kind === "queue") && action.on;
  if (kind !== "merge" && !joins) {
    return null;
  }
  if (state.state !== "OPEN") {
    return "this pull request is not open";
  }
  if (state.stack) {
    return "this pull request is part of a stack, which Pan doesn't merge";
  }
  return kind === "autoMerge" ? null : mergeRefusal(state, kind === "queue");
}

async function merge({ pr, head }: Target, { method, title, body }: Action<"merge">) {
  const texts = method === "rebase" ? {} : { commit_title: title, commit_message: body };
  const answer = await rest<{ merged?: boolean } | null>(pr.login, {
    method: "PUT",
    path: apiPath(pr, `pulls/${pr.number}/merge`),
    body: { sha: head, merge_method: method, ...texts },
  });
  if (!answer?.merged) {
    throw new GitHubError({ kind: "failed", text: "GitHub didn't say that it merged" }, true);
  }
}

async function autoMerge(at: Target, action: Action<"autoMerge">) {
  const pullRequestId = at.id;
  if (!action.on) {
    await mutate(at.pr.login, "disablePullRequestAutoMerge", { pullRequestId });
    return;
  }
  const { method, title, body } = action;
  const mergeMethod: RawMergeMethod = RAW_METHODS[method];
  const texts = method === "rebase" ? {} : { commitHeadline: title, commitBody: body };
  const input = { pullRequestId, expectedHeadOid: at.head, mergeMethod, ...texts };
  await mutate(at.pr.login, "enablePullRequestAutoMerge", input);
}

async function queue(at: Target, { on }: Action<"queue">) {
  await (on
    ? mutate(at.pr.login, "enqueuePullRequest", { pullRequestId: at.id, expectedHeadOid: at.head })
    : mutate(at.pr.login, "dequeuePullRequest", { id: at.id }));
}

async function updateBranch(at: Target, { method }: Action<"updateBranch">) {
  const updateMethod = RAW_METHODS[method];
  const input = { pullRequestId: at.id, expectedHeadOid: at.head, updateMethod };
  await mutate(at.pr.login, "updatePullRequestBranch", input);
}

export const MERGING = { merge, autoMerge, queue, updateBranch };
