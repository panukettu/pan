import { wire } from "../shared/wire.ts";
import type {
  CommentRef,
  LineAnchor,
  LinkedIssue,
  PendingReview,
  PullRequest,
  PullRequestComment,
  PullRequestDiscussion,
  PullFile,
  PullRequestEvent,
  PullRequestList,
  PullRequestQuery,
  PullRequestRef,
  PullRequestSummary,
  PullRequestThread,
  PullRequestVerdict,
  ReactionCount,
  RepositoryRef,
} from "../types.ts";
import { failed, graphql, resultOf } from "./github.ts";
import { mapConcurrent } from "./proc.ts";
import { check, statusState } from "./pull-request-checks.ts";
import { headRefOf, isWriter, reviewersOf, rightsOf } from "./pull-request-editing.ts";
import { mergingOf } from "./pull-request-merging.ts";
import {
  type Actor,
  allChecks,
  allComments,
  connection,
  DISCUSSION,
  PULL_REQUEST,
  type RawComment,
  type RawDiscussion,
  type RawEvent,
  type RawFile,
  type RawIssue,
  type RawPullRequest,
  type RawReactable,
  type RawSummary,
  type RawThread,
  type RawThreadComment,
  SEARCH,
} from "./pull-request-queries.ts";

const REPOSITORY_NAME = /^(?!\.{1,2}$)[\w.-]+$/u;
const THREADS_AT_ONCE = 8;
const LISTS = {
  reviewRequested: "review-requested:@me",
  assigned: "assignee:@me",
  created: "author:@me",
};

/** Names end up in web addresses and folder names. */
export function checkRepository({ owner, repo }: RepositoryRef) {
  if (![owner, repo].every((name) => REPOSITORY_NAME.test(name))) {
    throw failed("not a GitHub repository");
  }
}

export function checkRef(pr: PullRequestRef) {
  checkRepository(pr);
  if (!Number.isInteger(pr.number)) {
    throw failed("not a GitHub pull request");
  }
}

/** A deleted account has no login; GitHub shows this one. */
function name(actor: Actor | undefined) {
  return actor?.login ?? "ghost";
}

function reactions({ reactionGroups }: RawReactable): ReactionCount[] {
  return (reactionGroups ?? [])
    .map(({ content, viewerHasReacted, reactors }) => ({
      reaction: content,
      count: reactors.totalCount,
      mine: viewerHasReacted,
    }))
    .filter(({ count }) => count > 0);
}

interface CommentFacts {
  type: CommentRef["type"];
  at: string;
  canDelete: boolean;
  pending?: boolean;
}

function comment(raw: RawComment, facts: CommentFacts): PullRequestComment {
  const { type, at, canDelete, pending = false } = facts;
  return {
    ref: { type, id: raw.id },
    author: name(raw.author),
    body: raw.body,
    url: raw.url,
    at,
    edited: raw.lastEditedAt !== null,
    pending,
    reactions: reactions(raw),
    canEdit: type !== "description" && raw.viewerCanUpdate,
    canDelete,
    canReact: raw.viewerCanReact,
  };
}

const DECISIONS = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changesRequested",
  REVIEW_REQUIRED: "reviewRequired",
} as const;

function pullState({ state, isDraft }: RawSummary): PullRequestSummary["state"] {
  if (state === "OPEN") {
    return isDraft ? "draft" : "open";
  }
  return state === "MERGED" ? "merged" : "closed";
}

export function summary(login: string, raw: RawSummary): PullRequestSummary {
  const [owner = "", repo = ""] = raw.repository.nameWithOwner.split("/");
  return {
    pr: { login, owner, repo, number: raw.number },
    title: raw.title,
    url: raw.url,
    author: name(raw.author),
    updatedAt: raw.updatedAt,
    state: pullState(raw),
    additions: raw.additions,
    deletions: raw.deletions,
    decision: raw.reviewDecision && DECISIONS[raw.reviewDecision],
    checks: raw.statusCheckRollup && statusState(raw.statusCheckRollup.state),
  };
}

const REVIEW_STATES: Record<string, Extract<PullRequestEvent, { kind: "review" }>["state"]> = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changesRequested",
  COMMENTED: "commented",
  DISMISSED: "dismissed",
};

function eventText(raw: RawEvent) {
  const { beforeCommit, afterCommit, requestedReviewer: asked } = raw;
  const texts: Record<string, string> = {
    HeadRefForcePushedEvent:
      beforeCommit && afterCommit
        ? `force-pushed from ${beforeCommit.abbreviatedOid} to ${afterCommit.abbreviatedOid}`
        : "force-pushed",
    HeadRefDeletedEvent: "deleted the branch",
    BaseRefChangedEvent: `changed the base from ${raw.previousRefName} to ${raw.currentRefName}`,
    ReviewRequestedEvent: `requested a review from ${asked?.login ?? asked?.slug ?? "ghost"}`,
    ReviewDismissedEvent: "dismissed a review",
    ReadyForReviewEvent: "marked this ready for review",
    ConvertToDraftEvent: "made this a draft",
    ClosedEvent: "closed this",
    ReopenedEvent: "reopened this",
    MergedEvent: "merged this",
  };
  return texts[raw.__typename];
}

function reviewEvent(raw: RawEvent & RawComment): PullRequestEvent[] {
  const state = REVIEW_STATES[raw.state ?? ""];
  if (!state) {
    return [];
  }
  const at = raw.submittedAt ?? "";
  const shown = comment(raw, { type: "review", at, canDelete: false });
  return [{ kind: "review", comment: shown, state, head: raw.reviewed?.oid ?? null }];
}

function commentEvent(raw: RawEvent & RawComment): PullRequestEvent[] {
  const { createdAt: at = "", viewerCanDelete: canDelete = false } = raw;
  return [{ kind: "comment", comment: comment(raw, { type: "conversation", at, canDelete }) }];
}

function commitEvent({ commit }: RawEvent): PullRequestEvent[] {
  return commit
    ? [{ kind: "commit", commit: { id: commit.oid, subject: commit.messageHeadline } }]
    : [];
}

function otherEvent(raw: RawEvent): PullRequestEvent[] {
  const text = eventText(raw);
  return text ? [{ kind: "other", at: raw.createdAt ?? "", by: name(raw.actor), text }] : [];
}

/** The account's own pending review is part of the discussion instead. */
function event(raw: RawEvent): PullRequestEvent[] {
  switch (raw.__typename) {
    case "IssueComment": {
      return commentEvent(wire<RawEvent & RawComment>(raw));
    }
    case "PullRequestReview": {
      return reviewEvent(wire<RawEvent & RawComment>(raw));
    }
    case "PullRequestCommit": {
      return commitEvent(raw);
    }
    default: {
      return otherEvent(raw);
    }
  }
}

const MERGE_STATES: Record<string, PullRequest["merge"]> = {
  CLEAN: "clean",
  HAS_HOOKS: "clean",
  DIRTY: "conflicts",
  BLOCKED: "blocked",
  BEHIND: "behind",
  UNSTABLE: "unstable",
};

function writes({ repository: { isArchived, viewerPermission } }: RawPullRequest) {
  return !isArchived && isWriter(viewerPermission);
}

function rights(raw: RawPullRequest) {
  const { repository, locked, viewerDidAuthor } = raw;
  const canComment = locked ? writes(raw) : !repository.isArchived;
  const all: PullRequestVerdict[] = viewerDidAuthor
    ? ["comment"]
    : ["approve", "requestChanges", "comment"];
  return { canComment, verdicts: canComment ? all : [] };
}

function linkedIssues(raw: RawIssue[]): LinkedIssue[] {
  return raw.map(({ repository, number, title, url, state }) => ({
    repo: repository.nameWithOwner,
    number,
    title,
    url,
    open: state === "OPEN",
  }));
}

function headBranch(raw: RawPullRequest) {
  const { headRefName, headRepositoryOwner, isCrossRepository } = raw;
  return isCrossRepository ? `${name(headRepositoryOwner)}:${headRefName}` : headRefName;
}

/** What the account can do about it besides reviewing. */
function finishing(raw: RawPullRequest, writer: boolean) {
  return {
    labels: (raw.labels?.nodes ?? []).flatMap((label) => label?.name ?? []),
    reviewers: reviewersOf(raw),
    can: rightsOf(raw, writer),
    headRef: headRefOf(raw),
    deletesHead: raw.repository.deleteBranchOnMerge,
  };
}

async function loadPullRequest(ref: PullRequestRef): Promise<PullRequest> {
  checkRef(ref);
  const { login } = ref;
  const raw = await graphql(login, PULL_REQUEST, ref);
  const of = { login, id: raw.id };
  const [commits, issues, events, rawChecks, conversations] = await Promise.all([
    connection(of, "commits", raw.commits),
    connection(of, "issues", raw.closingIssuesReferences),
    connection(of, "events", raw.timelineItems),
    allChecks(of, raw),
    connection(of, "conversations", raw.conversations),
  ]);
  const writer = writes(raw);
  const checks = rawChecks.map((item) => check(item, writer));
  const unresolved = conversations.some(({ isResolved }) => !isResolved);
  return {
    ...summary(login, raw),
    ...rights(raw),
    head: raw.headRefOid,
    headBranch: headBranch(raw),
    baseBranch: raw.baseRefName,
    description: comment(raw, { type: "description", at: raw.createdAt, canDelete: false }),
    commits: commits.map(({ commit }) => ({ id: commit.oid, subject: commit.messageHeadline })),
    issues: linkedIssues(issues),
    checkList: checks,
    merging: mergingOf({ raw, checks, unresolved, writer }),
    ...finishing(raw, writer),
    merge:
      raw.mergeable === "CONFLICTING"
        ? "conflicts"
        : (MERGE_STATES[raw.mergeStateStatus] ?? "unknown"),
    timeline: events.flatMap(event),
  };
}

export async function pullRequest(ref: PullRequestRef) {
  return resultOf(async () => loadPullRequest(ref));
}

/** An outdated thread was written on an older diff. */
function anchorOf(raw: RawThread): LineAnchor | null {
  const { path, line, startLine, diffSide, startDiffSide, subjectType, isOutdated } = raw;
  if (line === null || subjectType === "FILE" || isOutdated) {
    return null;
  }
  const oneSided = startDiffSide === null || startDiffSide === diffSide;
  const side = diffSide === "LEFT" ? "old" : "new";
  return { path, side, startLine: oneSided ? (startLine ?? line) : line, line };
}

function thread(raw: RawThread, comments: RawThreadComment[]): PullRequestThread {
  return {
    id: raw.id,
    path: raw.path,
    target: raw.subjectType === "FILE" ? "file" : "lines",
    anchor: anchorOf(raw),
    outdated: raw.isOutdated,
    diffHunk: comments[0]?.diffHunk ?? "",
    resolved: raw.isResolved,
    canResolve: raw.isResolved ? raw.viewerCanUnresolve : raw.viewerCanResolve,
    canReply: raw.viewerCanReply,
    comments: comments.map((item) =>
      comment(item, {
        type: "line",
        at: item.createdAt,
        canDelete: item.viewerCanDelete,
        pending: item.state === "PENDING",
      }),
    ),
  };
}

function pendingReview({ reviews }: RawDiscussion): PendingReview | null {
  const [review] = reviews?.nodes ?? [];
  if (!review) {
    return null;
  }
  const { id, body, comments, commit } = review;
  return { id, body, comments: comments.totalCount, head: commit?.oid ?? null };
}

function changedFile({ path, changeType, additions, deletions }: RawFile): PullFile {
  const change = changeType.toLowerCase();
  const status =
    change === "added" || change === "deleted" || change === "renamed" ? change : "modified";
  return { path, status, additions, deletions };
}

async function loadDiscussion(ref: PullRequestRef): Promise<PullRequestDiscussion> {
  checkRef(ref);
  const { login } = ref;
  const raw = await graphql(login, DISCUSSION, ref);
  const of = { login, id: raw.id };
  const [threads, files] = await Promise.all([
    connection(of, "threads", raw.reviewThreads),
    connection(of, "files", raw.files),
  ]);
  const seen = files.filter((file) => file.viewerViewedState !== "UNVIEWED");
  return {
    head: raw.headRefOid,
    threads: await mapConcurrent(threads, THREADS_AT_ONCE, async (item) =>
      thread(item, await allComments(login, item)),
    ),
    pending: pendingReview(raw),
    files: files.map(changedFile),
    viewed: Object.fromEntries(
      seen.map((file) => [file.path, file.viewerViewedState === "VIEWED" ? "viewed" : "changed"]),
    ),
  };
}

export async function pullRequestDiscussion(ref: PullRequestRef) {
  return resultOf(async () => loadDiscussion(ref));
}

/** The user's text in parentheses, or an OR in it would let other things than pull requests through. */
function wantedBy(request: PullRequestQuery) {
  if ("list" in request) {
    return `is:open archived:false sort:updated-desc ${LISTS[request.list]}`;
  }
  const text = request.search.trim();
  return text && `(${text})`;
}

/** The search answers with an empty node for anything else. */
export function isPullRequest<T extends RawSummary>(
  node: T | Record<string, never> | null,
): node is T {
  return node !== null && "number" in node;
}

async function search(request: PullRequestQuery): Promise<PullRequestList> {
  const { login, after = null } = request;
  const variables = { query: `is:pr ${wantedBy(request)}`, after };
  const { issueCount, nodes, pageInfo } = await graphql(login, SEARCH, variables);
  return {
    items: nodes.filter(isPullRequest).map((node) => summary(login, node)),
    total: issueCount,
    next: pageInfo.hasNextPage ? pageInfo.endCursor : null,
  };
}

export async function pullRequests(query: PullRequestQuery) {
  return resultOf(async () => search(query));
}
