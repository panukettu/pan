import { type Answer, json, refused } from "./reply.ts";
import {
  type FakeComment,
  type FakePull,
  type FakeReview,
  type FakeThread,
  pull,
  type World,
} from "./state.ts";

type Input = Record<string, unknown>;

interface Change extends World {
  input: Input;
}

type Payload = Record<string, unknown> | string;

function text(input: Input, key: string) {
  const value = input[key];
  return typeof value === "string" ? value : "";
}

function pullOf({ state, input }: Change) {
  return state.pulls.find((pull) => `PR${pull.number}` === input["pullRequestId"]);
}

function reviewIn({ state, input }: Change): [FakePull, FakeReview] | null {
  for (const pull of state.pulls) {
    const review = pull.reviews.find((r) => r.id === input["pullRequestReviewId"]);
    if (review) {
      return [pull, review];
    }
  }
  return null;
}

function newId(change: Change, letter: string) {
  change.state.ids += 1;
  return `${letter}${change.state.ids}`;
}

function commentsOf({ state }: World) {
  return state.pulls.flatMap((pull) => [
    ...pull.comments,
    ...pull.reviews,
    ...pull.threads.flatMap((thread) => thread.comments),
  ]);
}

const VERDICTS = {
  APPROVE: "APPROVED",
  REQUEST_CHANGES: "CHANGES_REQUESTED",
  COMMENT: "COMMENTED",
} as const;

function publish(pull: FakePull, review: FakeReview, { input, account }: Change): Payload {
  const event = input["event"] as keyof typeof VERDICTS;
  if (pull.author === account.login && event !== "COMMENT") {
    return "Can not approve your own pull request";
  }
  review.state = VERDICTS[event];
  review.body = text(input, "body");
  for (const comment of pull.threads.flatMap((thread) => thread.comments)) {
    if (comment.author === account.login) {
      delete comment.pending;
    }
  }
  if (pull.pushedDuringSubmit) {
    pull.head = pull.pushedDuringSubmit;
    review.commit = pull.head;
  }
  return { pullRequestReview: { commit: { oid: review.commit } } };
}

function addReview(change: Change): Payload {
  const { input, account } = change;
  const pull = pullOf(change);
  if (!pull) {
    return "no such pull request";
  }
  if (pull.reviews.some((r) => r.state === "PENDING" && r.author === account.login)) {
    return "User can only have one pending review per pull request";
  }
  const review: FakeReview = {
    id: newId(change, "R"),
    author: account.login,
    body: "",
    state: "PENDING",
    commit: text(input, "commitOID"),
  };
  const payload = input["event"]
    ? publish(pull, review, change)
    : { pullRequestReview: { id: review.id } };
  if (typeof payload !== "string") {
    pull.reviews.push(review);
  }
  return payload;
}

function addThread(change: Change): Payload {
  const { input, account } = change;
  const [pull] = reviewIn(change) ?? [];
  if (pull?.commentedElsewhere) {
    const comments = [{ id: "elsewhere", author: account.login, body: "mine", pending: true }];
    pull.threads.push({ id: "e1", path: "a.txt", line: 1, side: "RIGHT", comments });
  }
  if (!pull || input["line"] === 999) {
    return "line must be part of the diff";
  }
  const thread: FakeThread = {
    id: newId(change, "T"),
    path: text(input, "path"),
    line: (input["line"] as number | undefined) ?? null,
    startLine: (input["startLine"] as number | undefined) ?? null,
    side: (input["side"] as FakeThread["side"] | undefined) ?? "RIGHT",
    file: input["subjectType"] === "FILE",
    comments: [
      { id: newId(change, "C"), author: account.login, body: text(input, "body"), pending: true },
    ],
  };
  pull.threads.push(thread);
  return { thread: { id: thread.id } };
}

function threadOf({ state }: World, id: unknown) {
  return state.pulls.flatMap((pull) => pull.threads).find((thread) => thread.id === id);
}

function reply(change: Change): Payload {
  const { input, account } = change;
  const id = newId(change, "C");
  const pending = input["pullRequestReviewId"] ? { pending: true } : {};
  threadOf(change, input["pullRequestReviewThreadId"])?.comments.push({
    id,
    author: account.login,
    body: text(input, "body"),
    ...pending,
  });
  return { comment: { id } };
}

function edit(change: Change, key: string, payload: string): Payload {
  const comment: FakeComment | undefined = commentsOf(change).find(
    (c) => c.id === change.input[key],
  );
  if (!comment) {
    return "Could not resolve to a node";
  }
  comment.body = text(change.input, "body");
  comment.edited = true;
  return { [payload]: { id: comment.id } };
}

function remove(change: Change): Payload {
  const { id } = change.input;
  for (const pull of change.state.pulls) {
    pull.comments = pull.comments.filter((c) => c.id !== id);
    for (const thread of pull.threads) {
      thread.comments = thread.comments.filter((c) => c.id !== id);
    }
  }
  return { clientMutationId: null };
}

function resolve(change: Change, resolved: boolean): Payload {
  const thread = threadOf(change, change.input["threadId"]);
  Object.assign(thread ?? {}, { resolved });
  return { thread: { id: thread?.id } };
}

function react({ state, account, input }: Change, on: boolean): Payload {
  const comment = commentsOf({ state, account }).find((c) => c.id === input["subjectId"]);
  const content = text(input, "content");
  if (comment) {
    const others = (comment.reactions?.[content] ?? []).filter((login) => login !== account.login);
    comment.reactions = { [content]: on ? [...others, account.login] : others };
  }
  return { subject: { id: comment?.id } };
}

function view(change: Change, viewed: boolean): Payload {
  const pull = pullOf(change);
  const files = (pull?.viewed ?? {})[change.account.login] ?? {};
  const { [text(change.input, "path")]: _, ...others } = files;
  Object.assign(pull?.viewed ?? {}, {
    [change.account.login]: viewed ? { ...others, [text(change.input, "path")]: "VIEWED" } : others,
  });
  return { pullRequest: { id: change.input["pullRequestId"] } };
}

function discard(change: Change): Payload {
  const [pull, review] = reviewIn(change) ?? [];
  if (pull && review) {
    pull.reviews = pull.reviews.filter((r) => r !== review);
    pull.threads = pull.threads.filter((thread) => !thread.comments.every((c) => c.pending));
  }
  return { pullRequestReview: { id: review?.id } };
}

function submit(change: Change): Payload {
  const [pull, review] = reviewIn(change) ?? [];
  return pull && review ? publish(pull, review, change) : "no pending review";
}

function converse(change: Change): Payload {
  const pull = change.state.pulls.find((p) => `PR${p.number}` === change.input["subjectId"]);
  const id = newId(change, "C");
  pull?.comments.push({ id, author: change.account.login, body: text(change.input, "body") });
  return { subject: { id: change.input["subjectId"] } };
}

/** Refuses what names a head other than the current one. */
function atHead(change: Change, apply: (pull: FakePull) => void): Payload {
  const pull = pullOf(change);
  if (!pull || change.input["expectedHeadOid"] !== pull.head) {
    return "Head branch was modified";
  }
  apply(pull);
  return { clientMutationId: null };
}

function enableAuto(change: Change) {
  return atHead(change, (pull) => {
    pull.auto = { by: change.account.login, method: text(change.input, "mergeMethod") };
  });
}

function disableAuto(change: Change): Payload {
  delete pullOf(change)?.auto;
  return { clientMutationId: null };
}

function dequeue({ state, input }: Change): Payload {
  const pull = state.pulls.find((p) => `PR${p.number}` === input["id"]);
  if (!pull?.queue?.entry) {
    return "not in the queue";
  }
  pull.queue.entry = null;
  return { clientMutationId: null };
}

const DONE = { clientMutationId: null };

function change(at: Change, id: unknown, apply: (pull: FakePull) => void): Payload {
  const pull = at.state.pulls.find((p) => `PR${p.number}` === id);
  if (!pull) {
    return "Could not resolve to a node";
  }
  apply(pull);
  return DONE;
}

function update(at: Change) {
  const { pullRequestId, title, body, baseRefName } = at.input;
  return change(at, pullRequestId, (pull) => {
    const changed = { title, body, baseRef: baseRefName };
    const given = Object.entries(changed).filter(([, value]) => value !== undefined);
    Object.assign(pull, Object.fromEntries(given));
  });
}

function label(at: Change, on: boolean) {
  const names = (at.input["labelIds"] as string[]).map((id) => id.replace("L-", ""));
  return change(at, at.input["labelableId"], (pull) => {
    const others = (pull.labels ?? []).filter((name) => !names.includes(name));
    pull.labels = on ? [...others, ...names] : others;
  });
}

function ask(at: Change) {
  const { pullRequestId, union, userLogins = [], teamSlugs = [] } = at.input;
  const names = [...(userLogins as string[]), ...(teamSlugs as string[])];
  return change(at, pullRequestId, (pull) => {
    pull.requested = [...(union ? pull.requested : []), ...names];
  });
}

function set(at: Change, values: Partial<FakePull>) {
  return change(at, at.input["pullRequestId"], (pull) => Object.assign(pull, values));
}

interface RefUpdate {
  name: string;
  beforeOid: string;
  afterOid: string;
}

const NO_COMMIT = "0".repeat(40);

function updateRefs({ state, input }: Change): Payload {
  const [update] = input["refUpdates"] as RefUpdate[];
  const pull = state.pulls.find((p) => `H${p.number}` === input["repositoryId"]);
  const now = pull?.headDeleted ? NO_COMMIT : pull?.head;
  if (!pull || update?.name !== `refs/heads/${pull.headRef}` || update.beforeOid !== now) {
    return "Reference cannot be updated";
  }
  pull.headDeleted = update.afterOid === NO_COMMIT;
  return DONE;
}

function createPull(at: Change): Payload {
  const { state, input, account } = at;
  const [owner = "", repo = ""] = text(input, "repositoryId").split("/");
  const [headOwner = ""] = text(input, "headRepositoryId").split("/");
  const number = Math.max(0, ...state.pulls.map((p) => p.number)) + 1;
  state.pulls.push(
    pull(number, {
      owner,
      repo,
      headOwner,
      headRef: text(input, "headRefName"),
      baseRef: text(input, "baseRefName"),
      title: text(input, "title"),
      body: text(input, "body"),
      draft: input["draft"] === true,
      author: account.login,
    }),
  );
  return { pullRequest: { number } };
}

const MUTATIONS: Record<string, (change: Change) => Payload> = {
  addPullRequestReview: addReview,
  addPullRequestReviewThread: addThread,
  addPullRequestReviewThreadReply: reply,
  addComment: converse,
  updateIssueComment: (change) => edit(change, "id", "issueComment"),
  updatePullRequestReviewComment: (change) =>
    edit(change, "pullRequestReviewCommentId", "pullRequestReviewComment"),
  updatePullRequestReview: (change) => edit(change, "pullRequestReviewId", "pullRequestReview"),
  deleteIssueComment: remove,
  deletePullRequestReviewComment: remove,
  resolveReviewThread: (change) => resolve(change, true),
  unresolveReviewThread: (change) => resolve(change, false),
  addReaction: (change) => react(change, true),
  removeReaction: (change) => react(change, false),
  markFileAsViewed: (change) => view(change, true),
  unmarkFileAsViewed: (change) => view(change, false),
  submitPullRequestReview: submit,
  enablePullRequestAutoMerge: enableAuto,
  disablePullRequestAutoMerge: disableAuto,
  enqueuePullRequest: (change) =>
    atHead(change, (pull) => {
      pull.queue = { entry: { position: 1, state: "QUEUED" } };
    }),
  dequeuePullRequest: dequeue,
  updatePullRequest: update,
  addLabelsToLabelable: (at) => label(at, true),
  removeLabelsFromLabelable: (at) => label(at, false),
  requestReviewsByLogin: ask,
  convertPullRequestToDraft: (at) => set(at, { draft: true }),
  markPullRequestReadyForReview: (at) => set(at, { draft: false }),
  closePullRequest: (at) => set(at, { state: "CLOSED" }),
  reopenPullRequest: (at) => set(at, { state: "OPEN" }),
  updateRefs,
  createPullRequest: createPull,
  updatePullRequestBranch: (change) =>
    atHead(change, (pull) => {
      pull.head = "f".repeat(40);
    }),
  deletePullRequestReview: discard,
};

export function mutate(world: World, name: string, input: Input): Answer {
  const payload = MUTATIONS[name]?.({ ...world, input }) ?? `no mutation ${name}`;
  return typeof payload === "string"
    ? refused("UNPROCESSABLE", payload)
    : json(200, { data: { result: payload } });
}
