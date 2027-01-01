export interface FakeAccount {
  login: string;
  token: string;
  /** as `gh auth status` says it; none for a working sign-in */
  state?: "error" | "timeout" | "refresh_expired";
  error?: string;
}

export interface FakeComment {
  id: string;
  author: string | null;
  body: string;
  pending?: boolean;
  edited?: boolean;
  /** logins by reaction */
  reactions?: Record<string, string[]>;
}

export interface FakeThread {
  id: string;
  path: string;
  line: number | null;
  startLine?: number | null;
  side: "LEFT" | "RIGHT";
  startSide?: "LEFT" | "RIGHT" | null;
  file?: boolean;
  resolved?: boolean;
  outdated?: boolean;
  comments: FakeComment[];
}

export interface FakeReview {
  id: string;
  author: string;
  body: string;
  state: "PENDING" | "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED";
  commit: string | null;
  reactions?: Record<string, string[]>;
}

export interface FakePull {
  owner: string;
  repo: string;
  number: number;
  title: string;
  author: string;
  body: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  draft?: boolean;
  updatedAt?: string;
  /** logins with an unread notification about it */
  unread?: string[];
  /** what GitHub answers instead of the last submitted review */
  lastSubmitted?: { nodes: null[] | null } | null;
  locked?: boolean;
  head: string;
  headRef: string;
  /** null once the fork is deleted */
  headOwner: string | null;
  base: string;
  baseRef: string;
  mergeBase: string;
  /** commits that were its head once, or anything else GitHub still has, by where they left the base */
  otherCommits?: Record<string, string | null>;
  mergeState?: string;
  mergeable?: string;
  decision?: string;
  /** the rules of the base branch, as `refUpdateRule` */
  rule?: object;
  /** merge methods the repository allows; all without it */
  methods?: string[];
  preferred?: string;
  stacked?: boolean;
  /** the base branch has a merge queue */
  queue?: { entry: { position: number; state: string } | null };
  auto?: { by: string; method: string };
  labels?: string[];
  /** its head branch is deleted */
  headDeleted?: boolean;
  /** who may push to the fork it comes from, apart from the fork's owner */
  maintainersPush?: boolean;
  /** GitHub refuses to delete the head branch, as another pull request needs it */
  headNeeded?: boolean;
  deletesHead?: boolean;
  /** what each login may do here; the others can't see it */
  permissions: Record<string, string>;
  requested: string[];
  assigned: string[];
  commits: { oid: string; subject: string; parent: string | null }[];
  issues: number[];
  checks: object[];
  events: object[];
  comments: FakeComment[];
  threads: FakeThread[];
  reviews: FakeReview[];
  files: string[];
  /** per login, by path */
  viewed: Record<string, Record<string, "VIEWED" | "DISMISSED">>;
  /** a comment written elsewhere joins the pending review when a line is refused */
  commentedElsewhere?: boolean;
  /** a push that lands while a review is submitted */
  pushedDuringSubmit?: string;
}

export interface Fault {
  /** the operation's name, `rest`, `POST owner/repo/…`, or `every` for all calls until it is taken away */
  on: string;
  /** the process dies as `run` kills one that takes too long, before or after GitHub saved the change */
  fault?: "lost" | "saved, then lost";
  answer?: { status: number; headers?: Record<string, string>; body?: unknown; raw?: string };
}

export interface FakeState {
  accounts: FakeAccount[];
  active: string;
  pulls: FakePull[];
  next?: Fault;
  /** `gh` has no token when git asks for one */
  noTokenForGit?: boolean;
  /** `gh auth status` of an old version */
  status?: "old";
  /** every `gh auth` says something and then takes this long */
  authMs?: number;
  ids: number;
  /** those with branches to push to; their commits are in the git server's folder */
  repos?: FakeRepo[];
  /** the git server's connection fails before or after it takes a push */
  push?: "lost" | "saved, then lost";
  /** of every repository */
  labels?: string[];
  branches?: string[];
  teams?: string[];
  /** GitHub Actions behind the checks of the same id */
  jobs?: FakeJob[];
  runs?: { id: number; attempt: number }[];
  /** a `gh` from before `--allow-escape-sequences` */
  plainGh?: boolean;
}

export interface FakeRepo {
  /** `owner/repo` */
  name: string;
  permissions: Record<string, string>;
  parent?: string;
  archived?: boolean;
  templates?: { filename: string; body: string }[];
}

export interface FakeJob {
  check: string;
  id: number;
  run: number;
  status?: string;
  steps?: object[];
  /** what its log answers in place of text */
  log?: string;
  logStatus?: number;
}

export interface FakeCall {
  args: string[];
  stdin: string;
  /** whose token it was given */
  account: string | null;
  sawToken: boolean;
}

export interface World {
  state: FakeState;
  account: FakeAccount;
}

/** An open pull request without content; `oid`s don't exist in any repository. */
export function pull(number: number, extra: Partial<FakePull> = {}): FakePull {
  return {
    owner: "acme",
    repo: "app",
    number,
    title: `Pull ${number}`,
    author: "ada",
    body: "",
    state: "OPEN",
    head: "a".repeat(40),
    headRef: "feat/one",
    headOwner: "acme",
    base: "b".repeat(40),
    baseRef: "main",
    mergeBase: "b".repeat(40),
    permissions: { ada: "WRITE", bob: "READ" },
    requested: [],
    assigned: [],
    commits: [],
    issues: [],
    checks: [],
    events: [],
    comments: [],
    threads: [],
    reviews: [],
    files: [],
    viewed: {},
    ...extra,
  };
}
