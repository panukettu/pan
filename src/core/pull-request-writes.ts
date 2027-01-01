import { wire } from "../shared/wire.ts";
import type {
  CommentTarget,
  LineAnchor,
  PullRequestAction,
  PullRequestWrite,
  PullRequestWriteResult,
} from "../types.ts";
import {
  type AccountBoard,
  activeLogin,
  failed,
  GitHubError,
  graphql,
  type Operation,
  rest,
  resultOf,
} from "./github.ts";
import { Lanes } from "./proc.ts";
import { branchRefusal, EDITING, isTextStale } from "./pull-request-editing.ts";
import { MERGING, notMergeable } from "./pull-request-merging.ts";
import { type Action, apiPath, mutate, type Target, targetOf } from "./pull-request-target.ts";
import { checkRef } from "./pull-requests.ts";

interface RawReviewSize {
  body: string;
  comments: { totalCount: number };
}

const REVIEW_SIZE: Operation<{ node?: RawReviewSize | null }, RawReviewSize> = {
  document: `query ReviewSize($id:ID!){
    node(id:$id){... on PullRequestReview{body comments{totalCount}}}}`,
  find: (data) => data.node,
};

type Done = Extract<PullRequestWriteResult, { kind: "done" }>;

interface ReviewPayload {
  pullRequestReview: { id: string; commit: { oid: string } | null } | null;
}

const REVIEW = "pullRequestReview{id commit{oid}}";
const SIDES = { old: "LEFT", new: "RIGHT" } as const;
const EVENTS = { approve: "APPROVE", requestChanges: "REQUEST_CHANGES", comment: "COMMENT" };

/** Without the review in its answer, GitHub hasn't said that it took it. */
async function writeReview(at: Target, name: string, input: object) {
  const { pullRequestReview: review } = await mutate<ReviewPayload>(
    at.pr.login,
    name,
    input,
    REVIEW,
  );
  if (!review) {
    throw new GitHubError({ kind: "failed", text: "GitHub sent no review back" }, true);
  }
  return review;
}

async function startReview(at: Target) {
  const input = { pullRequestId: at.id, commitOID: at.head };
  const { id } = await writeReview(at, "addPullRequestReview", input);
  return id;
}

function isLines(on: CommentTarget): on is LineAnchor {
  return "line" in on;
}

function threadLines({ side, startLine, line }: LineAnchor) {
  const at = { line, side: SIDES[side], subjectType: "LINE" };
  return startLine < line ? { ...at, startLine, startSide: SIDES[side] } : at;
}

async function addToReview(at: Target, review: string, { on, body }: Action<"comment">) {
  if ("thread" in on) {
    const input = { pullRequestReviewId: review, pullRequestReviewThreadId: on.thread, body };
    await mutate(at.pr.login, "addPullRequestReviewThreadReply", input);
    return;
  }
  const lines = isLines(on) ? threadLines(on) : { subjectType: "FILE" };
  const input = { pullRequestReviewId: review, path: on.path, body, ...lines };
  const { thread } = await mutate<{ thread: object | null }>(
    at.pr.login,
    "addPullRequestReviewThread",
    input,
    "thread{id}",
  );
  if (!thread) {
    throw failed("GitHub didn't take the comment: its lines may not be part of the diff");
  }
}

/** A review started for a comment that GitHub then refuses, unless something was added to it elsewhere. */
async function dropIfEmpty(at: Target, pullRequestReviewId: string) {
  const { body, comments } = await graphql(at.pr.login, REVIEW_SIZE, { id: pullRequestReviewId });
  if (!body && comments.totalCount === 0) {
    await mutate(at.pr.login, "deletePullRequestReview", { pullRequestReviewId });
  }
}

async function addPending(at: Target, action: Action<"comment">) {
  const review = at.review ?? (await startReview(at));
  try {
    await addToReview(at, review, action);
  } catch (error) {
    if (at.review || !(error instanceof GitHubError) || error.unsure) {
      throw error;
    }
    const cleared = await resultOf(async () => dropIfEmpty(at, review));
    throw cleared.kind === "ok" ? error : new GitHubError(error.failure, true);
  }
}

function restLines({ side, startLine, line }: LineAnchor) {
  const at = { line, side: SIDES[side] };
  return startLine < line ? { ...at, start_line: startLine, start_side: SIDES[side] } : at;
}

async function publishComment(at: Target, { on, body }: Action<"comment">) {
  if ("thread" in on) {
    const input = { pullRequestReviewThreadId: on.thread, body };
    await mutate(at.pr.login, "addPullRequestReviewThreadReply", input);
    return;
  }
  const { login, number } = at.pr;
  const place = isLines(on) ? restLines(on) : { subject_type: "file" };
  await rest(login, {
    method: "POST",
    path: apiPath(at.pr, `pulls/${number}/comments`),
    body: { body, path: on.path, commit_id: at.head, ...place },
  });
}

async function editComment(at: Target, { comment, body }: Action<"edit">) {
  const { type, id } = comment;
  switch (type) {
    case "line": {
      const input = { pullRequestReviewCommentId: id, body };
      await mutate(at.pr.login, "updatePullRequestReviewComment", input);
      break;
    }
    case "conversation": {
      await mutate(at.pr.login, "updateIssueComment", { id, body });
      break;
    }
    case "review": {
      await mutate(at.pr.login, "updatePullRequestReview", { pullRequestReviewId: id, body });
      break;
    }
    default: {
      throw failed("the description can't be edited here");
    }
  }
}

const DELETIONS: Record<string, string> = {
  line: "deletePullRequestReviewComment",
  conversation: "deleteIssueComment",
};

async function deleteComment(at: Target, { comment }: Action<"delete">) {
  const name = DELETIONS[comment.type];
  if (!name) {
    throw failed(`a ${comment.type} can't be deleted`);
  }
  await mutate(at.pr.login, name, { id: comment.id });
}

/** Tells the commit GitHub filed the review under, if a push got in between. */
async function submitReview(at: Target, { verdict, body }: Action<"submit">): Promise<Done> {
  const input = { event: EVENTS[verdict], body };
  const [name, of] = at.review
    ? ["submitPullRequestReview", { pullRequestReviewId: at.review }]
    : ["addPullRequestReview", { pullRequestId: at.id, commitOID: at.head }];
  const { commit } = await writeReview(at, name, { ...input, ...of });
  const recordedOn = commit?.oid;
  return { kind: "done", ...(recordedOn && recordedOn !== at.head && { recordedOn }) };
}

const JOBS = { failed: "rerun-failed-jobs", all: "rerun" };

async function rerun(at: Target, { run, jobs }: Action<"rerun">) {
  await rest(at.pr.login, {
    method: "POST",
    path: apiPath(at.pr, `actions/runs/${run}/${JOBS[jobs]}`),
  });
}

type Kinds = Exclude<PullRequestAction["kind"], "submit">;
type Performers = { [Kind in Kinds]: (at: Target, action: Action<Kind>) => Promise<unknown> };

const PERFORM: Performers = {
  comment: async (at, action) =>
    action.pending ? addPending(at, action) : publishComment(at, action),
  conversation: async (at, { body }) =>
    mutate(at.pr.login, "addComment", { subjectId: at.id, body }),
  edit: editComment,
  delete: deleteComment,
  resolve: async (at, { thread, resolved }) =>
    mutate(at.pr.login, resolved ? "resolveReviewThread" : "unresolveReviewThread", {
      threadId: thread,
    }),
  react: async (at, { comment, reaction, on }) =>
    mutate(at.pr.login, on ? "addReaction" : "removeReaction", {
      subjectId: comment.id,
      content: reaction,
    }),
  viewed: async (at, { path, viewed }) =>
    mutate(at.pr.login, viewed ? "markFileAsViewed" : "unmarkFileAsViewed", {
      pullRequestId: at.id,
      path,
    }),
  discard: async (at, { review }) =>
    mutate(at.pr.login, "deletePullRequestReview", { pullRequestReviewId: review }),
  rerun,
  ...MERGING,
  ...EDITING,
};

async function perform(at: Target, action: PullRequestAction): Promise<Done> {
  if (action.kind === "submit") {
    return submitReview(at, action);
  }
  const run = wire<(at: Target, action: PullRequestAction) => Promise<unknown>>(
    PERFORM[action.kind],
  );
  await run(at, action);
  return { kind: "done" };
}

const WITH_BASE = new Set(["merge", "autoMerge", "queue", "updateBranch"]);

/** What brings the head and the base branch together, now or later. */
function dependsOnBase(
  action: PullRequestAction,
): action is Extract<PullRequestAction, { base: string }> {
  return WITH_BASE.has(action.kind) && !("on" in action && !action.on);
}

function isOtherBase(action: PullRequestAction, { raw }: Target) {
  return dependsOnBase(action) && action.base !== raw.baseRefName;
}

const ON_HEAD = new Set(["viewed", "submit", "headBranch", "rerun"]);

/** What the user judged by the commit on screen. A rerun can deploy the one it belongs to. */
function dependsOnHead(action: PullRequestAction) {
  if (action.kind === "comment") {
    return !("thread" in action.on);
  }
  return dependsOnBase(action) || ON_HEAD.has(action.kind);
}

function namesReview(action: PullRequestAction): action is Action<"submit" | "discard"> {
  return action.kind === "submit" || action.kind === "discard";
}

const IN_REVIEW =
  "you have a pending review on this pull request: add the comment to it, or submit it first";

function reasonAgainst(action: PullRequestAction, at: Target) {
  const joinsReview = action.kind === "comment" && !action.pending && at.review !== null;
  return joinsReview ? IN_REVIEW : (notMergeable(action, at) ?? branchRefusal(action, at));
}

/** Why a write must not be sent; null when it may. */
function refusal({ head, action }: PullRequestWrite, at: Target): PullRequestWriteResult | null {
  if (dependsOnHead(action) && head !== at.head) {
    return { kind: "headMoved", head: at.head };
  }
  if (namesReview(action) && action.review !== at.review) {
    return { kind: "reviewChanged" };
  }
  if (isOtherBase(action, at) || isTextStale(action, at)) {
    return { kind: "stale" };
  }
  const text = reasonAgainst(action, at);
  return text === null ? null : { kind: "failed", text };
}

function checkLines(action: PullRequestAction) {
  if (action.kind !== "comment" || !isLines(action.on)) {
    return;
  }
  const { startLine, line } = action.on;
  if (startLine > line) {
    throw failed(`a comment can't end before it starts: lines ${startLine}-${line}`);
  }
}

/** They come from clients, and end up in the address of a request. */
function checkRun(action: PullRequestAction) {
  if (action.kind !== "rerun") {
    return;
  }
  if (![action.run, action.attempt].every((n) => Number.isSafeInteger(n) && n > 0)) {
    throw failed("not a workflow run");
  }
}

/** Whether the run was started again since the user saw it. */
async function isRunStale({ pr, action }: PullRequestWrite) {
  if (action.kind !== "rerun") {
    return false;
  }
  const path = apiPath(pr, `actions/runs/${action.run}`);
  const { run_attempt: attempt } = await rest<{ run_attempt: number }>(pr.login, { path });
  return attempt !== action.attempt;
}

/** Writes to pull requests one at a time, each of them once. */
export class PullRequestWriter {
  private readonly board: AccountBoard;
  private readonly lanes = new Lanes();

  constructor(board: AccountBoard) {
    this.board = board;
  }

  async write(request: PullRequestWrite): Promise<PullRequestWriteResult> {
    const { login, owner, repo, number } = request.pr;
    const lane = `${login} ${owner}/${repo}#${number}`.toLowerCase();
    return this.lanes.run(lane, async () => this.attempt(request));
  }

  private async attempt(request: PullRequestWrite): Promise<PullRequestWriteResult> {
    const ready = await resultOf(async () => this.prepare(request));
    if (ready.kind !== "ok") {
      return ready;
    }
    if ("kind" in ready.value) {
      return ready.value;
    }
    try {
      return await perform(ready.value, request.action);
    } catch (error) {
      if (error instanceof GitHubError) {
        return error.unsure ? { kind: "unknown" } : error.failure;
      }
      throw error;
    }
  }

  /** Reads what the write depends on; nothing is sent when it isn't as the user saw it. */
  private async prepare(request: PullRequestWrite): Promise<Target | PullRequestWriteResult> {
    checkRef(request.pr);
    checkLines(request.action);
    checkRun(request.action);
    if ((await activeLogin()) !== request.pr.login) {
      return { kind: "accountChanged", accounts: await this.board.accounts() };
    }
    const target = await targetOf(request.pr);
    const refused = refusal(request, target);
    if (refused) {
      return refused;
    }
    return (await isRunStale(request)) ? { kind: "stale" } : target;
  }
}
