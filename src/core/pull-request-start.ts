import type { PullRequestHead, PullRequestRef, Worktree } from "../types.ts";
import { commitId } from "./branch-review.ts";
import { git, hooksWith } from "./files.ts";
import { gitUrl, graphql, type Operation, signedIn } from "./github.ts";
import type { InRepository } from "./pull-request-queries.ts";
import { checkRef } from "./pull-requests.ts";
import { githubRemotes } from "./push-target.ts";

const FETCH_MS = 10 * 60 * 1000;
const FETCH = ["fetch", "-q", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules"];

/** The clone to start from. */
interface Source {
  cwd: string;
  /** of the worktree that `cwd` is in */
  fork: Worktree["fork"];
}

/** Where a worktree on a pull request starts. */
export interface PullRequestStart extends PullRequestHead {
  /** its commits come from another repository, whose owner the project may not trust */
  fork: Worktree["fork"];
}

interface RawStart {
  headRefOid: string;
  headRefName: string;
  repository: { nameWithOwner: string };
  /** null once a fork is deleted */
  headRepository: { nameWithOwner: string } | null;
}

const START: Operation<InRepository<RawStart>, RawStart> = {
  document: `query StartTarget($owner:String!,$repo:String!,$number:Int!){
    repository(owner:$owner,name:$repo){pullRequest(number:$number){headRefOid headRefName
      repository{nameWithOwner} headRepository{nameWithOwner}}}}`,
  find: (data) => data.repository?.pullRequest,
};

async function checkClone(cwd: string, { repository, headRepository }: RawStart) {
  const places = [repository, headRepository].map((repo) => repo?.nameWithOwner.toLowerCase());
  const remotes = await githubRemotes(cwd);
  if (!remotes.some(({ owner, repo }) => places.includes(`${owner}/${repo}`.toLowerCase()))) {
    throw new Error(`the folder is not in a clone of ${repository.nameWithOwner}`);
  }
}

/** Adds the commits to the repository, and nothing that a git command would show. */
async function fetchHead({ cwd, fork }: Source, repo: string, { login, number }: PullRequestRef) {
  const args = [...hooksWith(fork), ...FETCH, gitUrl(repo), `refs/pull/${number}/head`];
  await signedIn({ login, repo }, async (signIn) =>
    git(cwd, args, { ...signIn, timeout: FETCH_MS }),
  );
}

function forkOf(pr: PullRequestRef, { repository, headRepository, headRefName }: RawStart) {
  if (headRepository?.nameWithOwner === repository.nameWithOwner) {
    return undefined;
  }
  const [owner = "", repo = ""] = headRepository?.nameWithOwner.split("/") ?? [];
  return { pr, from: headRepository && { owner, repo, branch: headRefName } };
}

/** Brings the head on screen into the clone. */
export async function startOn(
  { pr, head }: PullRequestHead,
  source: Source,
): Promise<PullRequestStart> {
  const { cwd } = source;
  checkRef(pr);
  const raw = await graphql(pr.login, START, pr);
  const { nameWithOwner } = raw.repository;
  await checkClone(cwd, raw);
  if (raw.headRefOid !== head) {
    throw new Error("the pull request has new commits: load it again");
  }
  if (!(await commitId(cwd, head))) {
    await fetchHead(source, nameWithOwner, pr);
  }
  if (!(await commitId(cwd, head))) {
    throw new Error("the pull request has new commits: load it again");
  }
  return { pr, head, fork: forkOf(pr, raw) };
}
