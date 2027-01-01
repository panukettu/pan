import { mutate } from "./mutations.ts";
import { type Answer, json, refused } from "./reply.ts";
import { repoNode } from "./repositories.ts";
import type { FakeComment, FakePull, FakeThread, World } from "./state.ts";

const AT = "2026-12-31T10:00:00Z";

export interface Variables {
  owner: string;
  repo: string;
  number: number;
  login: string;
  id: string;
  after: string | null;
  query: string;
  document: string;
  commit?: string;
  name?: string;
  search?: string | null;
  branch?: string;
  base?: string;
  baseOwner?: string;
  baseRepo?: string;
  input: Record<string, unknown>;
}

function page<T>(nodes: T[], size: number, after: string | null = null) {
  const start = after ? Number(after) : 0;
  const end = start + size;
  return {
    pageInfo: { hasNextPage: end < nodes.length, endCursor: String(end) },
    totalCount: nodes.length,
    nodes: nodes.slice(start, end),
  };
}

const actor = (login: string | null) => login && { login };

function commentNode(viewer: string, item: FakeComment) {
  return {
    id: item.id,
    body: item.body,
    url: `https://github.com/c/${item.id}`,
    author: actor(item.author),
    createdAt: AT,
    submittedAt: AT,
    lastEditedAt: item.edited ? AT : null,
    diffHunk: "@@ -1 +1 @@",
    state: item.pending ? "PENDING" : "SUBMITTED",
    viewerCanUpdate: item.author === viewer,
    viewerCanDelete: item.author === viewer,
    viewerCanReact: true,
    reactionGroups: ["THUMBS_UP", "ROCKET"].map((content) => {
      const logins = item.reactions?.[content] ?? [];
      return {
        content,
        viewerHasReacted: logins.includes(viewer),
        reactors: { totalCount: logins.length },
      };
    }),
  };
}

function visible(viewer: string, comments: FakeComment[]) {
  return comments.filter((c) => !c.pending || c.author === viewer);
}

function threadNode(viewer: string, item: FakeThread) {
  const comments = visible(viewer, item.comments).map((c) => commentNode(viewer, c));
  return {
    id: item.id,
    path: item.path,
    line: item.line,
    startLine: item.startLine ?? null,
    diffSide: item.side,
    startDiffSide: item.startSide ?? null,
    subjectType: item.file ? "FILE" : "LINE",
    isResolved: item.resolved ?? false,
    isOutdated: item.outdated ?? false,
    viewerCanReply: true,
    viewerCanResolve: !item.resolved,
    viewerCanUnresolve: item.resolved ?? false,
    comments: page(comments, 50),
  };
}

function eventNodes(viewer: string, pull: FakePull) {
  return [
    ...pull.commits.map(({ oid, subject }) => ({
      __typename: "PullRequestCommit",
      commit: { oid, messageHeadline: subject },
    })),
    ...pull.comments.map((c) => ({ __typename: "IssueComment", ...commentNode(viewer, c) })),
    ...pull.reviews
      .filter((review) => review.state !== "PENDING" || review.author === viewer)
      .map((review) => ({
        __typename: "PullRequestReview",
        ...commentNode(viewer, review),
        state: review.state,
        reviewed: review.commit && { oid: review.commit },
      })),
    ...pull.events,
  ];
}

function connections(viewer: string, pull: FakePull) {
  const viewed = pull.viewed[viewer] ?? {};
  return {
    commits: pull.commits.map((c) => ({ commit: { oid: c.oid, messageHeadline: c.subject } })),
    issues: pull.issues.map((number) => ({
      number,
      title: `Issue ${number}`,
      url: `https://github.com/${pull.owner}/${pull.repo}/issues/${number}`,
      state: "OPEN",
      repository: { nameWithOwner: `${pull.owner}/${pull.repo}` },
    })),
    events: eventNodes(viewer, pull),
    threads: pull.threads
      .filter((thread) => visible(viewer, thread.comments).length > 0)
      .map((thread) => threadNode(viewer, thread)),
    conversations: pull.threads.map(({ resolved = false }) => ({ isResolved: resolved })),
    files: pull.files.map((path) => ({
      path,
      changeType: "MODIFIED",
      additions: 2,
      deletions: 1,
      viewerViewedState: viewed[path] ?? "UNVIEWED",
    })),
  };
}

const SIZES = {
  conversations: 100,
  commits: 100,
  issues: 100,
  events: 100,
  threads: 50,
  files: 100,
};

function checkResult(checks: object[]) {
  const failed = checks.some(
    (c) =>
      ("conclusion" in c && c.conclusion === "FAILURE") || ("state" in c && c.state === "FAILURE"),
  );
  if (failed) {
    return "FAILURE";
  }
  return checks.some((c) => "state" in c && c.state === "PENDING") ? "PENDING" : "SUCCESS";
}

function checksOf(pull: FakePull, after: string | null = null) {
  const nodes = pull.checks.map((check, i) => ({ id: `check${i}`, checkSuite: null, ...check }));
  return nodes.length
    ? { state: checkResult(pull.checks), contexts: page(nodes, 100, after) }
    : null;
}

function allows({ methods }: FakePull, method: string) {
  return methods?.includes(method) ?? true;
}

function mergingNode(viewer: string, pull: FakePull) {
  const writer = pull.permissions[viewer] !== "READ";
  return {
    mergeTitle: `Merge pull request #${pull.number}`,
    mergeBody: pull.title,
    squashTitle: `${pull.title} (#${pull.number})`,
    squashBody: "* one\n* two",
    autoMergeRequest: pull.auto
      ? { mergeMethod: pull.auto.method, enabledBy: actor(pull.auto.by) }
      : null,
    viewerCanEnableAutoMerge: writer && !pull.auto,
    viewerCanDisableAutoMerge: writer && Boolean(pull.auto),
    isMergeQueueEnabled: Boolean(pull.queue),
    mergeQueueEntry: pull.queue?.entry ?? null,
    baseRef: { refUpdateRule: pull.rule ?? null },
    stack: pull.stacked ? { number: 1 } : null,
    conversations: page(
      pull.threads.map((thread) => ({ isResolved: thread.resolved ?? false })),
      SIZES.conversations,
    ),
  };
}

function editingNode(viewer: string, pull: FakePull) {
  const [permission, open] = [pull.permissions[viewer] ?? "READ", pull.state === "OPEN"];
  const fork = pull.headOwner !== pull.owner;
  const ownsHead = fork ? viewer === pull.headOwner : permission !== "READ";
  const reviewer = (name: string) =>
    name.includes("/") ? { combinedSlug: name } : { login: name };
  const may = permission !== "READ" || pull.author === viewer;
  return {
    labels: page(
      (pull.labels ?? []).map((name) => ({ name })),
      100,
    ),
    reviewRequests: page(
      pull.requested.map((name) => ({ requestedReviewer: reviewer(name) })),
      100,
    ),
    viewerCanUpdate: may,
    viewerCanLabel: permission !== "READ",
    viewerCanClose: may && open,
    viewerCanReopen: may && pull.state === "CLOSED",
    viewerCanUpdateBranch: may && pull.mergeState === "BEHIND",
    viewerCanDeleteHeadRef: ownsHead && !open && !pull.headNeeded,
    maintainerCanModify: pull.maintainersPush ?? false,
    headRef: pull.headDeleted ? null : { name: pull.headRef },
    headRepository: pull.headOwner && {
      name: pull.repo,
      nameWithOwner: `${pull.headOwner}/${pull.repo}`,
      owner: { login: pull.headOwner },
      id: `H${pull.number}`,
      viewerPermission: ownsHead ? "WRITE" : "READ",
    },
  };
}

function lastSubmitted(viewer: string, { reviews }: FakePull) {
  const last = reviews.findLast((r) => r.author === viewer && r.state !== "PENDING");
  return { nodes: last ? [{ commit: last.commit && { oid: last.commit } }] : [] };
}

function pullNode(viewer: string, pull: FakePull) {
  const all = connections(viewer, pull);
  const pending = pull.reviews.filter((r) => r.state === "PENDING" && r.author === viewer);
  return {
    ...commentNode(viewer, { id: `PR${pull.number}`, author: pull.author, body: pull.body }),
    number: pull.number,
    title: pull.title,
    updatedAt: pull.updatedAt ?? AT,
    isReadByViewer: !pull.unread?.includes(viewer),
    lastSubmitted:
      pull.lastSubmitted === undefined ? lastSubmitted(viewer, pull) : pull.lastSubmitted,
    isDraft: pull.draft ?? false,
    state: pull.state,
    additions: 1,
    deletions: 0,
    reviewDecision: pull.decision ?? null,
    locked: pull.locked ?? false,
    headRefOid: pull.head,
    headRefName: pull.headRef,
    headRepositoryOwner: actor(pull.headOwner),
    isCrossRepository: pull.headOwner !== pull.owner,
    baseRefName: pull.baseRef,
    baseRefOid: pull.base,
    viewerDidAuthor: pull.author === viewer,
    mergeable: pull.mergeable ?? "MERGEABLE",
    ...mergingNode(viewer, pull),
    ...editingNode(viewer, pull),
    mergeStateStatus: pull.mergeState ?? "CLEAN",
    repository: {
      nameWithOwner: `${pull.owner}/${pull.repo}`,
      isArchived: false,
      viewerPermission: pull.permissions[viewer],
      mergeCommitAllowed: allows(pull, "MERGE"),
      squashMergeAllowed: allows(pull, "SQUASH"),
      rebaseMergeAllowed: allows(pull, "REBASE"),
      deleteBranchOnMerge: pull.deletesHead ?? false,
      viewerDefaultMergeMethod: pull.preferred ?? "MERGE",
    },
    statusCheckRollup: checksOf(pull),
    commits: page(all.commits, SIZES.commits),
    closingIssuesReferences: page(all.issues, SIZES.issues),
    timelineItems: page(all.events, SIZES.events),
    reviewThreads: page(all.threads, SIZES.threads),
    files: page(all.files, SIZES.files),
    reviews: page(
      pending.map(({ id, body, commit }) => ({
        id,
        body,
        commit: commit && { oid: commit },
        comments: {
          totalCount: pull.threads.flatMap((t) => t.comments).filter((c) => c.pending).length,
        },
      })),
      1,
    ),
  };
}

/** Not a GitHub Actions job: an empty node, as for a type the query doesn't name. */
function checkNode({ state }: World, { id, after }: Variables) {
  const job = state.jobs?.find((j) => j.check === id);
  if (!job) {
    const known = state.pulls.some((p) => p.checks.some((c) => "id" in c && c.id === id));
    return known ? {} : null;
  }
  return {
    databaseId: job.id,
    status: job.status ?? "COMPLETED",
    repository: { nameWithOwner: "acme/app" },
    checkSuite: { workflowRun: { databaseId: job.run } },
    steps: page(job.steps ?? [], 100, after),
  };
}

/** Only the advanced search knows OR, and keeps to pull requests when the text asks for issues. */
function authorsIn({ query, document }: Variables) {
  const authors = [...query.matchAll(/author:(\w+)/gu)].map(([, author = ""]) => author);
  const advanced =
    document.includes("type:ISSUE_ADVANCED") && /^is:pr( [^()]*)?( \(.+\))?$/u.test(query);
  return advanced || authors.length < 2 ? authors : ["nobody"];
}

function concerns(login: string, pull: FakePull) {
  const reviewed = pull.reviews.some(({ author }) => author === login);
  return pull.author === login || reviewed || pull.requested.includes(login);
}

const INVOLVED = "(involves:@me OR review-requested:@me OR reviewed-by:@me)";

function search({ state, account: { login } }: World, variables: Variables) {
  const { query, after } = variables;
  const authors = authorsIn(variables);
  const found = state.pulls.filter((pull) => {
    if (authors.length > 0 && !authors.includes(pull.author)) {
      return false;
    }
    const wanted = [
      [" review-requested:@me", pull.requested.includes(login)],
      [" assignee:@me", pull.assigned.includes(login)],
      [" author:@me", pull.author === login],
      [" is:open", pull.state === "OPEN"],
    ] as const;
    const terms = query.replace(INVOLVED, "");
    const matches =
      wanted.every(([term, holds]) => !terms.includes(term) || holds) &&
      (terms === query || concerns(login, pull));
    const [, repo] = /repo:([^\s()]+)/u.exec(query) ?? [];
    return login in pull.permissions && matches && (!repo || repo === `${pull.owner}/${pull.repo}`);
  });
  const nodes = found.map((pull) => pullNode(login, pull));
  if (query.includes("sort:updated-desc")) {
    nodes.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
  return { search: { ...page(nodes, 50, after), issueCount: nodes.length } };
}

function morePages({ state, account: { login } }: World, name: string, { id, after }: Variables) {
  const kind = name.replace("More_", "");
  if (kind === "comments") {
    const thread = state.pulls.flatMap((pull) => pull.threads).find((t) => t.id === id);
    const comments = visible(login, thread?.comments ?? []).map((c) => commentNode(login, c));
    return { node: { comments: page(comments, 50, after) } };
  }
  const pull = state.pulls.find((p) => `PR${p.number}` === id);
  if (!pull) {
    return { node: null };
  }
  if (kind === "checks") {
    return { node: { statusCheckRollup: checksOf(pull, after) } };
  }
  const of = kind as keyof typeof SIZES;
  const nodes: object[] = connections(login, pull)[of];
  return { node: { page: page(nodes, SIZES[of], after) } };
}

function pushing(world: World, name: string, variables: Variables): Answer {
  const { owner, repo, branch = "", base = "", baseOwner, baseRepo } = variables;
  const found = repoNode(world, `${owner}/${repo}`, { branch, base });
  if (!found) {
    return refused("NOT_FOUND", `Could not resolve to a Repository '${owner}/${repo}'.`);
  }
  const data =
    name === "PushRepository"
      ? { repository: found }
      : { head: found, base: repoNode(world, `${baseOwner}/${baseRepo}`, { branch, base }) };
  return json(200, { data });
}

function choices({ state }: World, kind: string, { name, search }: Variables) {
  if (kind === "Label") {
    return { label: state.labels?.includes(name ?? "") ? { id: `L-${name}` } : null };
  }
  const found = (key: string, all: string[] = []) => ({
    nodes: all.filter((item) => !search || item.includes(search)).map((item) => ({ [key]: item })),
  });
  const all: Record<string, object> = {
    ChoicesLabel: { found: found("name", state.labels) },
    ChoicesBase: { found: found("name", state.branches) },
    ChoicesReviewer: {
      found: found(
        "login",
        state.accounts.map((a) => a.login),
      ),
    },
    ChoicesTeams: { owner: { found: found("combinedSlug", state.teams) } },
  };
  return all[kind];
}

export function graphql(world: World, name: string, variables: Variables): Answer {
  const { state, account } = world;
  if (name === "PullRequests" || name === "News") {
    return json(200, { data: search(world, variables) });
  }
  if (name === "Check" || name === "More_steps") {
    const node = checkNode(world, variables);
    return node
      ? json(200, { data: { node } })
      : refused("NOT_FOUND", "Could not resolve to a node");
  }
  if (name === "ReviewSize") {
    const pull = state.pulls.find((p) => p.reviews.some((r) => r.id === variables.id));
    const pending = pull?.threads.flatMap((t) => t.comments).filter((c) => c.pending) ?? [];
    return json(200, { data: { node: { body: "", comments: { totalCount: pending.length } } } });
  }
  if (name.startsWith("More_")) {
    return json(200, { data: morePages(world, name, variables) });
  }
  if (variables.input) {
    return mutate(world, name, variables.input);
  }
  const { owner, repo, number, commit } = variables;
  if (name === "PushRepository" || name === "NewPullRequest") {
    return pushing(world, name, variables);
  }
  if (name === "Label" || name.startsWith("Choices")) {
    return json(200, { data: { repository: choices(world, name, variables) } });
  }
  const address = `${owner}/${repo}`.toLowerCase();
  const pull = state.pulls.find(
    (p) =>
      `${p.owner}/${p.repo}`.toLowerCase() === address &&
      p.number === number &&
      account.login in p.permissions,
  );
  if (!pull) {
    return refused(
      "NOT_FOUND",
      `Could not resolve to a Repository with the name '${owner}/${repo}'.`,
    );
  }
  const found = pull.commits.find((c) => c.oid === commit);
  const parents = { nodes: found?.parent ? [{ oid: found.parent }] : [] };
  const known =
    found !== undefined || commit === pull.head || (commit ?? "") in (pull.otherCommits ?? {});
  const object = known ? { oid: commit, parents } : null;
  const data = {
    viewer: { login: account.login },
    repository: {
      nameWithOwner: `${pull.owner}/${pull.repo}`,
      object,
      pullRequest: pullNode(account.login, pull),
    },
  };
  return json(200, { data });
}
