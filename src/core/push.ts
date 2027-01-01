import { stripTerminalEscapes } from "../shared/ansi.ts";
import { wire } from "../shared/wire.ts";
import type {
  CreatePullRequest,
  CreatePullRequestResult,
  PullRequestWriteResult,
  PushPlan,
  PushTarget,
} from "../types.ts";
import { git, type GitOptions } from "./files.ts";
import {
  type AccountBoard,
  activeLogin,
  GitHubError,
  gitUrl,
  graphql,
  type Operation,
  resultOf,
  signedIn,
} from "./github.ts";
import { Lanes } from "./proc.ts";
import { mutate } from "./pull-request-target.ts";
import { checkRepository } from "./pull-requests.ts";
import { BRANCH, existingFor, planPush, type RawBranch } from "./push-plan.ts";
import type { Workspace } from "./push-target.ts";

/** Hooks can run a project's tests. */
const PUSH_MS = 30 * 60 * 1000;
/** Whatever the user's settings add to a push, or sign with it, stays out of this one. */
const PUSH = ["push", "--porcelain", "--no-follow-tags", "--recurse-submodules=no", "--no-signed"];
/** No flag leaves these out; an empty one clears the list. */
const SETTINGS = ["push.pushOption="];

type Refusal = Extract<PullRequestWriteResult, { kind: "stale" | "failed" }>;

/** `--porcelain` marks a branch that wasn't updated with `!`. */
const NOT_UPDATED = /^!\t[^\t]*\t\[(?<how>[^\]]+)\](?: \((?<why>.*)\))?$/mu;

/** null when git doesn't say that the branch stayed as it was. */
function refusalIn(error: unknown): Refusal | null {
  const { stdout = "", stderr = "" } = wire<{ stdout?: string; stderr?: string }>(error);
  const { how, why = "" } = NOT_UPDATED.exec(stdout)?.groups ?? {};
  if (how === "rejected") {
    return { kind: "stale" };
  }
  if (how !== "remote rejected") {
    return null;
  }
  const said = [...stderr.matchAll(/^remote: ?(?<line>.*)$/gmu)].map((m) => m.groups?.["line"]);
  const text = stripTerminalEscapes([why, ...said].join("\n")).trim();
  return { kind: "failed", text: `GitHub refused the push: ${text}` };
}

function lane({ login, owner, repo, branch }: PushTarget) {
  return `${login} ${owner}/${repo} ${branch}`;
}

function sameTarget(a: PushTarget, b: PushTarget) {
  const keys = ["login", "owner", "repo", "branch", "commit", "remote", "forkHook"] as const;
  return keys.every((key) => a[key] === b[key]);
}

/** null when it went through, or would have. */
async function run(cwd: string, target: PushTarget, flag: string): Promise<Refusal | null> {
  const { login, owner, repo, branch, commit } = target;
  const name = `${owner}/${repo}`;
  const args = [...PUSH, flag, gitUrl(name), `${commit}:refs/heads/${branch}`];
  return signedIn({ login, repo: name }, async (signIn) => {
    const options: GitOptions = {
      ...signIn,
      config: [...(signIn.config ?? []), ...SETTINGS],
      timeout: PUSH_MS,
      maxBuffer: 16 * 1024 * 1024,
    };
    try {
      await git(cwd, args, options);
      return null;
    } catch (error) {
      const refusal = refusalIn(error);
      if (refusal) {
        return refusal;
      }
      throw error;
    }
  });
}

/** After a rehearsal, which ran the user's pre-push hook, a failure that git doesn't explain can have come late. */
async function send(cwd: string, target: PushTarget): Promise<PullRequestWriteResult> {
  try {
    return (await run(cwd, target, "--no-verify")) ?? { kind: "done" };
  } catch (error) {
    if (error instanceof GitHubError) {
      return { kind: "unknown" };
    }
    throw error;
  }
}

function refusedBy({ target: now, refused }: PushPlan, target: PushTarget): Refusal | null {
  if (!sameTarget(now, target)) {
    return { kind: "stale" };
  }
  return refused === null ? null : { kind: "failed", text: refused };
}

interface RawNew {
  head: { id: string; ref: RawBranch | null } | null;
  base: { id: string; nameWithOwner: string } | null;
}

type RawPair = { [Side in keyof RawNew]: NonNullable<RawNew[Side]> };

const NEW: Operation<RawNew, RawPair> = {
  document: `query NewPullRequest($owner:String!,$repo:String!,$branch:String!,$baseOwner:String!,
    $baseRepo:String!){head:repository(owner:$owner,name:$repo){id ref(qualifiedName:$branch){${BRANCH}}}
    base:repository(owner:$baseOwner,name:$baseRepo){id nameWithOwner}}`,
  find: ({ head, base }) => (head && base ? { head, base } : null),
};

async function pairOf({ target, base }: CreatePullRequest) {
  const { login, owner, repo, branch } = target;
  return graphql(login, NEW, {
    owner,
    repo,
    branch: `refs/heads/${branch}`,
    baseOwner: base.owner,
    baseRepo: base.repo,
  });
}

/** Why the pull request must not be made; null when it may. */
function createRefusal(
  { target, title }: CreatePullRequest,
  { head: { ref }, base }: RawPair,
): Exclude<PullRequestWriteResult, { kind: "done" }> | null {
  const oid = ref?.target?.oid;
  if (!oid) {
    return { kind: "failed", text: `${target.branch} is not on GitHub: push it first` };
  }
  if (oid !== target.commit) {
    return { kind: "headMoved", head: oid };
  }
  const open = existingFor(target.login, ref).find(
    ({ owner, repo }) => `${owner}/${repo}` === base.nameWithOwner,
  );
  if (open) {
    return { kind: "failed", text: `pull request #${open.number} is open for this branch already` };
  }
  return title.trim() ? null : { kind: "failed", text: "a pull request needs a title" };
}

async function create(request: CreatePullRequest, { head, base }: RawPair) {
  const { target, title, body, draft } = request;
  const { login } = target;
  const { owner, repo, branch } = request.base;
  const input = {
    repositoryId: base.id,
    headRepositoryId: head.id,
    headRefName: target.branch,
    baseRefName: branch,
    title,
    body,
    draft,
  };
  const { pullRequest } = await mutate<{ pullRequest: { number: number } | null }>(
    login,
    "createPullRequest",
    input,
    "pullRequest{number}",
  );
  return pullRequest && { login, owner, repo, number: pullRequest.number };
}

/** Puts a session's branch on GitHub, and opens pull requests for it. */
export class Pusher {
  private readonly board: AccountBoard;
  private readonly lanes = new Lanes();

  constructor(board: AccountBoard) {
    this.board = board;
  }

  async push(target: PushTarget, workspace: Workspace): Promise<PullRequestWriteResult> {
    return this.lanes.run(lane(target), async () => {
      const ready = await resultOf(async () => this.rehearse(target, workspace));
      if (ready.kind !== "ok") {
        return ready;
      }
      return ready.value ?? send(workspace.cwd, target);
    });
  }

  async create(request: CreatePullRequest): Promise<CreatePullRequestResult> {
    return this.lanes.run(lane(request.target), async () => {
      const ready = await resultOf(async () => this.prepare(request));
      if (ready.kind !== "ok") {
        return ready;
      }
      if ("kind" in ready.value) {
        return ready.value;
      }
      try {
        const pr = await create(request, ready.value);
        return pr ? { kind: "created", pr } : { kind: "unknown" };
      } catch (error) {
        if (error instanceof GitHubError) {
          return error.unsure ? { kind: "unknown" } : error.failure;
        }
        throw error;
      }
    });
  }

  private async switched(login: string) {
    return (await activeLogin()) === login
      ? null
      : { kind: "accountChanged" as const, accounts: await this.board.accounts() };
  }

  /** Everything but the push itself; null when that is all that is left. */
  private async rehearse(
    target: PushTarget,
    workspace: Workspace,
  ): Promise<PullRequestWriteResult | null> {
    const against = await this.against(target, workspace);
    if (against) {
      return against;
    }
    if (target.remote === target.commit) {
      return { kind: "done" };
    }
    const refused = await run(workspace.cwd, target, "--dry-run");
    return refused ?? this.against(target, workspace, "rehearsed");
  }

  /** What speaks against the push now. Once rehearsed, a newer commit here doesn't: it just isn't part of it. */
  private async against(target: PushTarget, workspace: Workspace, stage?: "rehearsed") {
    const switched = await this.switched(target.login);
    if (switched) {
      return switched;
    }
    const plan = await planPush(target.login, workspace);
    const commit = stage ? target.commit : plan.target.commit;
    return refusedBy({ ...plan, target: { ...plan.target, commit } }, target);
  }

  private async prepare(request: CreatePullRequest) {
    checkRepository(request.target);
    checkRepository({ ...request.base, login: request.target.login });
    const switched = await this.switched(request.target.login);
    if (switched) {
      return switched;
    }
    const pair = await pairOf(request);
    return createRefusal(request, pair) ?? pair;
  }
}
