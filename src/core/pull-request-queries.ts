import type { Reaction } from "../types.ts";
import { graphql, type Operation } from "./github.ts";

export interface Page<T> {
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
  /** null where the account may not see one */
  nodes: (T | null)[];
}

export type Actor = { login: string } | null;

export interface RawReactable {
  reactionGroups:
    | { content: Reaction; viewerHasReacted: boolean; reactors: { totalCount: number } }[]
    | null;
}

export interface RawComment extends RawReactable {
  id: string;
  body: string;
  url: string;
  author: Actor;
  lastEditedAt: string | null;
  viewerCanUpdate: boolean;
  viewerCanReact: boolean;
}

export interface RawSummary {
  number: number;
  title: string;
  url: string;
  author: Actor;
  updatedAt: string;
  isDraft: boolean;
  state: "OPEN" | "CLOSED" | "MERGED";
  additions: number;
  deletions: number;
  reviewDecision: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null;
  repository: { nameWithOwner: string };
  statusCheckRollup: { state: string } | null;
}

export interface RawCheckSuite {
  status: string;
  app: { name: string } | null;
  workflowRun: {
    databaseId: number;
    runAttempt: number;
    createdAt: string;
    workflow: { name: string };
  } | null;
}

export type RawCheck = { id: string } & (
  | {
      __typename: "CheckRun";
      name: string;
      status: string;
      conclusion: string | null;
      detailsUrl: string | null;
      isRequired: boolean;
      checkSuite: RawCheckSuite | null;
    }
  | {
      __typename: "StatusContext";
      context: string;
      state: string;
      targetUrl: string | null;
      isRequired: boolean;
    }
);

export interface RawCommit {
  commit: { oid: string; messageHeadline: string };
}

export interface RawEvent extends Partial<RawComment> {
  __typename: string;
  createdAt?: string;
  submittedAt?: string | null;
  viewerCanDelete?: boolean;
  state?: string;
  actor?: Actor;
  commit?: RawCommit["commit"];
  reviewed?: { oid: string } | null;
  beforeCommit?: { abbreviatedOid: string } | null;
  afterCommit?: { abbreviatedOid: string } | null;
  requestedReviewer?: { login?: string; slug?: string } | null;
  previousRefName?: string;
  currentRefName?: string;
}

export interface RawIssue {
  number: number;
  title: string;
  url: string;
  state: string;
  repository: { nameWithOwner: string };
}

/** What decides whether a pull request can be merged. */
export interface RawMergeState {
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
  mergeable: string;
  mergeStateStatus: string;
  isMergeQueueEnabled: boolean;
  stack: object | null;
}

export type RawMergeMethod = "MERGE" | "SQUASH" | "REBASE";

interface RawRepository {
  nameWithOwner: string;
  isArchived: boolean;
  viewerPermission: string | null;
  mergeCommitAllowed: boolean;
  squashMergeAllowed: boolean;
  rebaseMergeAllowed: boolean;
  viewerDefaultMergeMethod: RawMergeMethod;
  deleteBranchOnMerge: boolean;
}

/** null where GitHub doesn't tell the account about it */
interface RawRule {
  requiredApprovingReviewCount: number | null;
  requiredStatusCheckContexts: string[] | null;
  requiresConversationResolution: boolean;
  requiresLinearHistory: boolean;
}

export interface RawPullRequest extends RawSummary, RawComment, RawMergeState {
  state: RawMergeState["state"];
  isDraft: boolean;
  mergeTitle: string;
  mergeBody: string;
  squashTitle: string;
  squashBody: string;
  autoMergeRequest: { mergeMethod: RawMergeMethod; enabledBy: Actor } | null;
  viewerCanEnableAutoMerge: boolean;
  viewerCanDisableAutoMerge: boolean;
  mergeQueueEntry: { position: number; state: string } | null;
  baseRef: { refUpdateRule: RawRule | null } | null;
  conversations: Page<{ isResolved: boolean }>;
  labels: Page<{ name: string }> | null;
  reviewRequests: Page<{
    requestedReviewer: { login?: string; combinedSlug?: string } | null;
  }> | null;
  viewerCanLabel: boolean;
  viewerCanClose: boolean;
  viewerCanReopen: boolean;
  viewerCanUpdateBranch: boolean;
  viewerCanDeleteHeadRef: boolean;
  maintainerCanModify: boolean;
  headRef: object | null;
  /** null once a fork is deleted */
  headRepository: { viewerPermission: string | null } | null;
  createdAt: string;
  locked: boolean;
  headRefOid: string;
  headRefName: string;
  headRepositoryOwner: Actor;
  isCrossRepository: boolean;
  baseRefName: string;
  viewerDidAuthor: boolean;
  repository: RawRepository;
  commits: Page<RawCommit>;
  closingIssuesReferences: Page<RawIssue> | null;
  statusCheckRollup: { state: string; contexts: Page<RawCheck> } | null;
  timelineItems: Page<RawEvent>;
}

export interface RawThreadComment extends RawComment {
  createdAt: string;
  state: string;
  diffHunk: string;
  viewerCanDelete: boolean;
}

export type DiffSide = "LEFT" | "RIGHT";

export interface RawThread {
  id: string;
  path: string;
  line: number | null;
  startLine: number | null;
  diffSide: DiffSide;
  startDiffSide: DiffSide | null;
  subjectType: "LINE" | "FILE";
  isResolved: boolean;
  isOutdated: boolean;
  viewerCanReply: boolean;
  viewerCanResolve: boolean;
  viewerCanUnresolve: boolean;
  comments: Page<RawThreadComment>;
}

export interface RawFile {
  path: string;
  additions: number;
  deletions: number;
  changeType: string;
  viewerViewedState: "VIEWED" | "DISMISSED" | "UNVIEWED";
}

export interface RawDiscussion {
  id: string;
  headRefOid: string;
  reviewThreads: Page<RawThread>;
  reviews: Page<{
    id: string;
    body: string;
    commit: { oid: string } | null;
    comments: { totalCount: number };
  }> | null;
  files: Page<RawFile> | null;
}

export const PAGE = "pageInfo{hasNextPage endCursor}";
const REACTIONS = "viewerCanReact reactionGroups{content viewerHasReacted reactors{totalCount}}";
const COMMENT = `id body url author{login} lastEditedAt viewerCanUpdate ${REACTIONS}`;
export const SUMMARY = `number title url author{login} updatedAt isDraft state additions deletions
  reviewDecision repository{nameWithOwner} statusCheckRollup{state}`;
const COMMITS = `{${PAGE} nodes{commit{oid messageHeadline}}}`;
const ISSUES = `{${PAGE} nodes{number title url state repository{nameWithOwner}}}`;
const CHECKS = `{${PAGE} nodes{__typename
  ... on CheckRun{id name status conclusion detailsUrl isRequired(pullRequestNumber:$number)
    checkSuite{status app{name} workflowRun{databaseId runAttempt createdAt workflow{name}}}}
  ... on StatusContext{id context state targetUrl isRequired(pullRequestNumber:$number)}}}`;
const EVENT_TYPES = [
  "ISSUE_COMMENT",
  "PULL_REQUEST_REVIEW",
  "PULL_REQUEST_COMMIT",
  "HEAD_REF_FORCE_PUSHED_EVENT",
  "HEAD_REF_DELETED_EVENT",
  "BASE_REF_CHANGED_EVENT",
  "REVIEW_REQUESTED_EVENT",
  "REVIEW_DISMISSED_EVENT",
  "READY_FOR_REVIEW_EVENT",
  "CONVERT_TO_DRAFT_EVENT",
  "CLOSED_EVENT",
  "REOPENED_EVENT",
  "MERGED_EVENT",
];
const EVENTS = `{${PAGE} nodes{__typename
  ... on IssueComment{createdAt viewerCanDelete ${COMMENT}}
  ... on PullRequestReview{submittedAt state reviewed:commit{oid} ${COMMENT}}
  ... on PullRequestCommit{commit{oid messageHeadline}}
  ... on HeadRefForcePushedEvent{createdAt actor{login}
    beforeCommit{abbreviatedOid} afterCommit{abbreviatedOid}}
  ... on HeadRefDeletedEvent{createdAt actor{login}}
  ... on BaseRefChangedEvent{createdAt actor{login} previousRefName currentRefName}
  ... on ReviewRequestedEvent{createdAt actor{login}
    requestedReviewer{... on User{login} ... on Bot{login} ... on Mannequin{login} ... on Team{slug}}}
  ... on ReviewDismissedEvent{createdAt actor{login}}
  ... on ReadyForReviewEvent{createdAt actor{login}}
  ... on ConvertToDraftEvent{createdAt actor{login}}
  ... on ClosedEvent{createdAt actor{login}}
  ... on ReopenedEvent{createdAt actor{login}}
  ... on MergedEvent{createdAt actor{login}}}}`;
const THREAD_COMMENTS = `{${PAGE} nodes{createdAt state diffHunk viewerCanDelete ${COMMENT}}}`;
const THREADS = `{${PAGE} nodes{id path line startLine diffSide startDiffSide subjectType isResolved
  isOutdated viewerCanReply viewerCanResolve viewerCanUnresolve
  comments(first:50)${THREAD_COMMENTS}}}`;
const FILES = `{${PAGE} nodes{path changeType additions deletions viewerViewedState}}`;

const MERGING = `mergeable mergeStateStatus isMergeQueueEnabled stack{number}
  mergeTitle:viewerMergeHeadlineText(mergeType:MERGE) mergeBody:viewerMergeBodyText(mergeType:MERGE)
  squashTitle:viewerMergeHeadlineText(mergeType:SQUASH)
  squashBody:viewerMergeBodyText(mergeType:SQUASH)
  autoMergeRequest{mergeMethod enabledBy{login}} viewerCanEnableAutoMerge viewerCanDisableAutoMerge
  mergeQueueEntry{position state} baseRef{refUpdateRule{requiredApprovingReviewCount
    requiredStatusCheckContexts requiresConversationResolution requiresLinearHistory}}`;

const EDITING = `labels(first:100){${PAGE} nodes{name}}
  reviewRequests(first:100){${PAGE} nodes{requestedReviewer{... on User{login} ... on Bot{login}
    ... on Mannequin{login} ... on Team{combinedSlug}}}}
  viewerCanLabel viewerCanClose viewerCanReopen viewerCanUpdateBranch viewerCanDeleteHeadRef
  maintainerCanModify headRef{name} headRepository{viewerPermission}`;

/** The connections of a pull request that can take more than one page. */
const CONNECTIONS = {
  commits: ["commits(first:100", COMMITS],
  issues: ["closingIssuesReferences(first:100", ISSUES],
  events: [`timelineItems(first:100,itemTypes:[${EVENT_TYPES.join(",")}]`, EVENTS],
  threads: ["reviewThreads(first:50", THREADS],
  conversations: ["reviewThreads(first:100", `{${PAGE} nodes{isResolved}}`],
  files: ["files(first:100", FILES],
} as const;

function firstPage(name: keyof typeof CONNECTIONS) {
  const [field, nodes] = CONNECTIONS[name];
  return `${field})${nodes}`;
}

const PAGE_DOCUMENT = `query PullRequest($owner:String!,$repo:String!,$number:Int!){
  repository(owner:$owner,name:$repo){pullRequest(number:$number){
    ${SUMMARY} createdAt locked headRefOid headRefName headRepositoryOwner{login} isCrossRepository
    baseRefName viewerDidAuthor ${COMMENT} ${MERGING} ${EDITING}
    repository{nameWithOwner isArchived viewerPermission mergeCommitAllowed squashMergeAllowed
      rebaseMergeAllowed viewerDefaultMergeMethod deleteBranchOnMerge}
    conversations:${firstPage("conversations")}
    statusCheckRollup{state contexts(first:100)${CHECKS}}
    ${firstPage("commits")} ${firstPage("issues")} ${firstPage("events")}}}}`;

const DISCUSSION_DOCUMENT = `query Discussion($owner:String!,$repo:String!,$number:Int!,$login:String!){
  repository(owner:$owner,name:$repo){pullRequest(number:$number){id headRefOid
    ${firstPage("threads")} ${firstPage("files")}
    reviews(first:1,states:[PENDING],author:$login){${PAGE}
      nodes{id body commit{oid} comments{totalCount}}}}}}`;

const SEARCH_DOCUMENT = `query PullRequests($query:String!,$after:String){
  search(query:$query,type:ISSUE_ADVANCED,first:50,after:$after){issueCount ${PAGE}
    nodes{... on PullRequest{${SUMMARY}}}}}`;

export interface InRepository<T> {
  repository?: { pullRequest?: T | null } | null;
}

interface RawSearch {
  search?: ({ issueCount: number } & Page<RawSummary | Record<string, never>>) | null;
}

export const PULL_REQUEST: Operation<InRepository<RawPullRequest>, RawPullRequest> = {
  document: PAGE_DOCUMENT,
  find: (data) => data.repository?.pullRequest,
};

export const DISCUSSION: Operation<InRepository<RawDiscussion>, RawDiscussion> = {
  document: DISCUSSION_DOCUMENT,
  find: (data) => data.repository?.pullRequest,
};

export const SEARCH: Operation<RawSearch, NonNullable<RawSearch["search"]>> = {
  document: SEARCH_DOCUMENT,
  find: (data) => data.search,
};

/** Reads the pages after `first`, each with `next`. */
export async function allOf<T>(first: Page<T>, next: (after: string) => Promise<Page<T>>) {
  const found = [...first.nodes];
  let { hasNextPage, endCursor } = first.pageInfo;
  while (hasNextPage && endCursor) {
    const page = await next(endCursor);
    found.push(...page.nodes);
    ({ hasNextPage, endCursor } = page.pageInfo);
  }
  return found.filter((node) => node !== null);
}

export interface PageOf {
  login: string;
  /** node id of what has the connection */
  id: string;
}

async function morePages<T>(
  { login, id }: PageOf,
  name: keyof typeof CONNECTIONS,
  after: string,
): Promise<Page<T>> {
  const [field, nodes] = CONNECTIONS[name];
  const document = `query More_${name}($id:ID!,$after:String!){
    node(id:$id){... on PullRequest{page:${field},after:$after)${nodes}}}}`;
  const find = (data: { node?: { page?: Page<T> | null } | null }) => data.node?.page;
  return graphql(login, { document, find }, { id, after });
}

export async function connection<T>(
  of: PageOf,
  name: keyof typeof CONNECTIONS,
  first: Page<T> | null,
) {
  return first ? allOf(first, async (after) => morePages<T>(of, name, after)) : [];
}

async function moreChecks({ login, id }: PageOf, number: number, after: string) {
  const document = `query More_checks($id:ID!,$number:Int!,$after:String!){
    node(id:$id){... on PullRequest{statusCheckRollup{contexts(first:100,after:$after)${CHECKS}}}}}`;
  interface Found {
    node?: { statusCheckRollup?: { contexts: Page<RawCheck> } | null } | null;
  }
  const find = (data: Found) => data.node?.statusCheckRollup?.contexts;
  return graphql(login, { document, find }, { id, number, after });
}

async function moreComments({ login, id }: PageOf, after: string) {
  const document = `query More_comments($id:ID!,$after:String!){
    node(id:$id){... on PullRequestReviewThread{comments(first:50,after:$after)${THREAD_COMMENTS}}}}`;
  interface Found {
    node?: { comments?: Page<RawThreadComment> | null } | null;
  }
  const find = (data: Found) => data.node?.comments;
  return graphql(login, { document, find }, { id, after });
}

export async function allChecks(of: PageOf, { number, statusCheckRollup }: RawPullRequest) {
  const first = statusCheckRollup?.contexts;
  return first ? allOf(first, async (after) => moreChecks(of, number, after)) : [];
}

export async function allComments(login: string, { id, comments }: RawThread) {
  return allOf(comments, async (after) => moreComments({ login, id }, after));
}
