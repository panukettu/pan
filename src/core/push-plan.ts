import { access, constants } from "node:fs/promises";
import nodePath from "node:path";

import { wire } from "../shared/wire.ts";
import type {
  BaseBranch,
  PullRequestDraft,
  PullRequestRef,
  PushPlan,
  PushTarget,
} from "../types.ts";
import { commitId, isAncestor } from "./branch-review.ts";
import { git } from "./files.ts";
import { failed, graphql, type Operation, signedIn } from "./github.ts";
import { isWriter } from "./pull-request-editing.ts";
import {
  commitsSince,
  type Destination,
  destination,
  githubRemotes,
  localBranch,
  type LocalBranch,
  type Workspace,
} from "./push-target.ts";

interface RawName {
  name: string;
}

interface RawBase {
  nameWithOwner: string;
  defaultBranchRef: RawName | null;
  /** the branch the session was started from, if GitHub has it */
  base: RawName | null;
  pullRequestTemplates: { filename: string | null; body: string | null }[] | null;
}

export interface RawBranch {
  target: { oid: string } | null;
  associatedPullRequests: {
    nodes: ({
      number: number;
      baseRefName: string;
      repository: { nameWithOwner: string };
    } | null)[];
  };
}

interface RawRepository extends RawBase {
  isArchived: boolean;
  viewerPermission: string | null;
  parent: RawBase | null;
  ref: RawBranch | null;
}

const BASE = `nameWithOwner defaultBranchRef{name} base:ref(qualifiedName:$base){name}
  pullRequestTemplates{filename body}`;
export const BRANCH = `target{oid} associatedPullRequests(first:20,states:[OPEN]){
  nodes{number baseRefName repository{nameWithOwner}}}`;

const REPOSITORY: Operation<{ repository?: RawRepository | null }, RawRepository> = {
  document: `query PushRepository($owner:String!,$repo:String!,$branch:String!,$base:String!){
    repository(owner:$owner,name:$repo){${BASE} isArchived viewerPermission parent{${BASE}}
      ref(qualifiedName:$branch){${BRANCH}}}}`,
  find: (data) => data.repository,
};

interface Found {
  local: LocalBranch;
  to: Destination;
  raw: RawRepository;
  /** where the branch is on GitHub */
  remote: string | null;
}

function splitName(nameWithOwner: string) {
  const [owner = "", repo = ""] = nameWithOwner.split("/");
  return { owner, repo };
}

function placeOf({ owner, repo }: Pick<BaseBranch, "owner" | "repo">) {
  return `${owner}/${repo}`.toLowerCase();
}

/** Why the account may not push there at all. */
function rightsRefusal({ raw, to }: Found) {
  const { nameWithOwner: repo, isArchived, viewerPermission, defaultBranchRef } = raw;
  if (isArchived) {
    return `${repo} is archived`;
  }
  if (!isWriter(viewerPermission) && !to.asMaintainer) {
    return `${to.repo.login} may not push to ${repo}`;
  }
  return to.branch === defaultBranchRef?.name
    ? `${to.branch} is the default branch of ${repo}: work on another branch`
    : to.refused;
}

/** GitHub takes a push without force only when it adds to what is there. */
async function historyRefusal({ local, remote, to }: Found) {
  if (!remote) {
    return null;
  }
  const { cwd, commit } = local;
  const adds = (await commitId(cwd, remote)) && (await isAncestor(cwd, remote, commit));
  return adds ? null : `${to.branch} has commits on GitHub that are not here: pull them first`;
}

/** Those that neither the branch nor the last known state of its repository on GitHub has. */
async function newCommits({ local, raw, remote }: Found) {
  const { cwd, commit } = local;
  const places = [raw, raw.parent].map((repo) => repo?.nameWithOwner.toLowerCase());
  const remotes = await githubRemotes(cwd);
  const known = remotes
    .filter((remote) => places.includes(placeOf(remote)))
    .map(({ name }) => `--remotes=${name}`);
  const there = remote && (await commitId(cwd, remote)) ? [remote] : [];
  return commitsSince(cwd, commit, [...there, ...known]);
}

function basesOf({ raw, to }: Found): BaseBranch[] {
  const repos = [raw.parent, raw].filter((repo) => repo !== null);
  const named = [
    ...repos.map(({ nameWithOwner, base }) => ({ nameWithOwner, ref: base })),
    ...repos.map(({ nameWithOwner, defaultBranchRef: ref }) => ({ nameWithOwner, ref })),
  ];
  const bases = named.flatMap(({ nameWithOwner, ref }) =>
    ref && !(nameWithOwner === raw.nameWithOwner && ref.name === to.branch)
      ? [{ ...splitName(nameWithOwner), branch: ref.name }]
      : [],
  );
  const keys = bases.map(({ owner, repo, branch }) => `${owner}/${repo} ${branch}`);
  return bases.filter((_, i) => keys.indexOf(keys[i] ?? "") === i);
}

export function existingFor(login: string, ref: RawBranch | null): PullRequestRef[] {
  const pulls = ref?.associatedPullRequests.nodes ?? [];
  return pulls.flatMap((pull) =>
    pull ? [{ login, ...splitName(pull.repository.nameWithOwner), number: pull.number }] : [],
  );
}

/** Where the branch left its base, as far as this repository knows. */
async function startOf(
  { cwd, name }: LocalBranch,
  tree: Workspace["tree"],
  bases: BaseBranch[],
): Promise<string[]> {
  if (tree?.branch === name) {
    return [tree.baseCommit];
  }
  const remotes = await githubRemotes(cwd);
  const refs = bases.flatMap((base) =>
    remotes
      .filter((remote) => placeOf(remote) === placeOf(base))
      .map((remote) => `refs/remotes/${remote.name}/${base.branch}`),
  );
  const commits = await Promise.all(refs.map(async (ref) => commitId(cwd, ref)));
  return commits.filter((commit) => commit !== null);
}

/** A branch with one commit is about that commit. */
async function wording({ cwd, commit }: LocalBranch, start: string[]) {
  const own = start.length > 0 ? await commitsSince(cwd, commit, start) : [];
  if (own.length !== 1) {
    return { title: "", body: "" };
  }
  const message = await git(cwd, ["log", "-1", "--no-show-signature", "--format=%B", commit]);
  const [title = "", ...body] = message.trim().split("\n");
  return { title, body: body.join("\n").trim() };
}

async function draftOf(found: Found, tree: Workspace["tree"]): Promise<PullRequestDraft> {
  const { raw, to, local } = found;
  const bases = basesOf(found);
  const { title, body } = await wording(local, await startOf(local, tree, bases));
  const all = (raw.parent ?? raw).pullRequestTemplates ?? [];
  const templates = all.map((t) => ({ name: t.filename ?? "", body: t.body ?? "" }));
  const [only, ...others] = templates;
  return {
    bases,
    title,
    body: only && others.length === 0 ? only.body : body,
    templates,
    existing: existingFor(to.repo.login, raw.ref)[0] ?? null,
  };
}

async function uncommitted(cwd: string) {
  const root = await git(cwd, ["rev-parse", "--show-toplevel"]);
  const args = ["status", "--porcelain=v1", "-z", "--no-renames", "-uall"];
  const status = await git(root.replace(/\n$/u, ""), args, { maxBuffer: 16 * 1024 * 1024 });
  return status.split("\0").filter(Boolean).length;
}

async function find(login: string, workspace: Workspace): Promise<Found> {
  const local = await localBranch(workspace.cwd);
  const to = await destination(login, workspace, local);
  const [branch, base] = [to.branch, workspace.tree?.base ?? to.branch];
  const raw = await graphql(login, REPOSITORY, {
    ...to.repo,
    branch: `refs/heads/${branch}`,
    base: `refs/heads/${base}`,
  });
  return { local, to, raw, remote: raw.ref?.target?.oid ?? null };
}

/** As git does, for one that isn't there or isn't executable. */
const NO_HOOK = new Set(["ENOENT", "ENOTDIR", "EACCES"]);

/** The hook as the push will find it, with the same settings. Only git can follow the links on the way there. */
async function prePushHook(cwd: string, { login, owner, repo }: PushTarget) {
  const found = await signedIn({ login, repo: `${owner}/${repo}` }, async (signIn) =>
    git(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "hooks/pre-push"], signIn),
  );
  const hook = found.replace(/\n$/u, "");
  if (!nodePath.isAbsolute(hook)) {
    throw failed("git doesn't say which pre-push hook would run: Pan needs git 2.31 or later");
  }
  try {
    await access(hook, constants.X_OK);
    return hook;
  } catch (error) {
    if (NO_HOOK.has(wire<{ code: string }>(error).code)) {
      return null;
    }
    throw error;
  }
}

/** What pushing the workspace's branch as `login` would do; reads only. */
export async function planPush(login: string, workspace: Workspace): Promise<PushPlan> {
  if (!login) {
    throw failed("no GitHub account given");
  }
  const found = await find(login, workspace);
  const { local, to, raw, remote } = found;
  const { cwd, commit } = local;
  const facts = await newCommits(found);
  const target: PushTarget = {
    login,
    ...splitName(raw.nameWithOwner),
    branch: to.branch,
    commit,
    remote,
  };
  const forkHook = workspace.isFork && remote !== commit ? await prePushHook(cwd, target) : null;
  return {
    target: { ...target, ...(forkHook !== null && { forkHook }) },
    pr: to.pr,
    commits: facts.map(({ id, subject }) => ({ id, subject })),
    authors: [...new Set(facts.flatMap(({ people }) => people))],
    uncommitted: await uncommitted(cwd),
    refused: rightsRefusal(found) ?? (await historyRefusal(found)),
    create: to.pr ? null : await draftOf(found, workspace.tree),
  };
}
