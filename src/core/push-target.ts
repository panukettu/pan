import type { BranchCommit, PullRequestRef, RepositoryRef, Worktree } from "../types.ts";
import { commitId } from "./branch-review.ts";
import { git } from "./files.ts";
import { failed, graphql, type Operation } from "./github.ts";
import { isWriter } from "./pull-request-editing.ts";
import type { InRepository } from "./pull-request-queries.ts";

/** Where a session works. */
export interface Workspace {
  cwd: string;
  /** null for one in the user's own folder */
  tree: Worktree | null;
  /** it is in a worktree with a fork's code, its own or another session's */
  isFork: boolean;
}

export interface LocalBranch {
  cwd: string;
  name: string;
  commit: string;
}

/** Where a branch goes, and the names of git's remotes that show what is there already. */
export interface Destination {
  repo: RepositoryRef;
  branch: string;
  pr: PullRequestRef | null;
  /** the pull request isn't open, or its author doesn't let maintainers push */
  refused: string | null;
  /** the account may push though the repository isn't its own to write to */
  asMaintainer: boolean;
}

/** What a git command prints; null when it fails or has nothing to tell. */
async function ask(cwd: string, ...args: string[]) {
  try {
    const output = await git(cwd, args);
    return output.trim() || null;
  } catch {
    return null;
  }
}

export async function localBranch(cwd: string): Promise<LocalBranch> {
  const [name, commit] = await Promise.all([
    ask(cwd, "symbolic-ref", "--quiet", "--short", "HEAD"),
    commitId(cwd, "HEAD"),
  ]);
  if (!commit) {
    throw failed("the session's folder has no commits to push");
  }
  if (!name) {
    throw failed("the session's folder has no branch checked out");
  }
  return { cwd, name, commit };
}

const ADDRESS =
  /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|ssh:\/\/(?:[^@/]+@)?(?:ssh\.)?github\.com(?::\d+)?\/|(?:[^@/]+@)?github\.com:)(?<owner>[^/]+)\/(?<repo>[^/]+?)(?:\.git)?\/?$/iu;

interface Remote {
  name: string;
  owner: string;
  repo: string;
}

/** null for a remote that isn't on github.com. */
async function remoteAt(cwd: string, name: string): Promise<Remote | null> {
  const address = await ask(cwd, "remote", "get-url", "--push", name);
  const { owner, repo } = ADDRESS.exec(address ?? name)?.groups ?? {};
  return owner && repo ? { name, owner, repo } : null;
}

async function remoteNames(cwd: string) {
  const names = await ask(cwd, "remote");
  return names?.split("\n") ?? [];
}

export async function githubRemotes(cwd: string) {
  const names = await remoteNames(cwd);
  const remotes = await Promise.all(names.map(async (name) => remoteAt(cwd, name)));
  return remotes.filter((remote) => remote !== null);
}

/** The remote that `git push` would take. */
async function pushRemote({ cwd, name }: LocalBranch) {
  const keys = [`branch.${name}.pushRemote`, "remote.pushDefault", `branch.${name}.remote`];
  const settings = await Promise.all(keys.map(async (key) => ask(cwd, "config", "--get", key)));
  const set = settings.find((value) => value !== null && value !== ".");
  if (set) {
    return set;
  }
  const names = await remoteNames(cwd);
  return names.includes("origin") || names.length !== 1 ? "origin" : (names[0] ?? "origin");
}

interface RawHead {
  state: string;
  headRefName: string;
  headRepository: { name: string; owner: { login: string } } | null;
  maintainerCanModify: boolean;
  repository: { viewerPermission: string | null };
}

const HEAD: Operation<InRepository<RawHead>, RawHead> = {
  document: `query PushHead($owner:String!,$repo:String!,$number:Int!){
    repository(owner:$owner,name:$repo){pullRequest(number:$number){state headRefName
      headRepository{name owner{login}} maintainerCanModify repository{viewerPermission}}}}`,
  find: (data) => data.repository?.pullRequest,
};

async function headOf(login: string, on: PullRequestRef): Promise<Destination> {
  const pr = { ...on, login };
  const raw = await graphql(login, HEAD, pr);
  if (!raw.headRepository) {
    throw failed("the repository this pull request comes from no longer exists");
  }
  const { name, owner } = raw.headRepository;
  return {
    repo: { login, owner: owner.login, repo: name },
    branch: raw.headRefName,
    pr,
    refused: raw.state === "OPEN" ? null : `pull request #${pr.number} is not open`,
    asMaintainer: raw.maintainerCanModify && isWriter(raw.repository.viewerPermission),
  };
}

/** The pull request a session was started on, while it is still on that branch; else the user's own remote. */
export async function destination(
  login: string,
  { tree }: Workspace,
  local: LocalBranch,
): Promise<Destination> {
  if (tree?.pr && tree.branch === local.name) {
    return headOf(login, tree.pr);
  }
  const name = await pushRemote(local);
  const remote = await remoteAt(local.cwd, name);
  if (!remote) {
    throw failed(`the remote ${JSON.stringify(name)} is missing or not on github.com`);
  }
  const { owner, repo } = remote;
  const none = { pr: null, refused: null, asMaintainer: false };
  return { repo: { login, owner, repo }, branch: local.name, ...none };
}

export interface CommitFacts extends BranchCommit {
  people: string[];
}

/** Commits of `head` that none of `known` has, newest first; `known` are revisions and `--remotes=…`. */
export async function commitsSince(cwd: string, head: string, known: string[]) {
  const format = "--format=%H%x00%s%x00%an <%ae>%x00%cn <%ce>";
  const log = await git(cwd, ["log", "--no-show-signature", format, head, "--not", ...known], {
    maxBuffer: 64 * 1024 * 1024,
  });
  return log
    .split("\n")
    .filter(Boolean)
    .map((line): CommitFacts => {
      const [id = "", subject = "", ...people] = line.split("\0");
      return { id, subject, people };
    });
}
