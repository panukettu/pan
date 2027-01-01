import { existsSync, lstatSync } from "node:fs";
import { chmod, mkdir, readdir, rename, rm, rmdir, writeFile } from "node:fs/promises";
import nodePath from "node:path";

import { wire } from "../shared/wire.ts";
import type { PullRequestRef, Review, ReviewPatchRequest, ReviewSource } from "../types.ts";
import { commitId, NAMES_LIMIT, OBJECT_ID } from "./branch-review.ts";
import { git, type GitOptions } from "./files.ts";
import { GitHubError, gitUrl, graphql, type Operation, rest, signedIn } from "./github.ts";
import { Lanes } from "./proc.ts";
import { fetchBothSides, onNewBase, type Stand } from "./pull-request-since.ts";
import { checkRef } from "./pull-requests.ts";
import { type Comparison, emptyTree, listChanged } from "./review.ts";

export type PullRequestSource = Extract<ReviewSource, { kind: "pr" }>;

/** Marks a repository as Pan's own; its modification time is when it was made. */
const MARKER = "pan-pull-request-cache";
const KEPT_MS = 14 * 24 * 60 * 60 * 1000;
const FETCH_MS = 5 * 60 * 1000;
const FETCH = [
  "fetch",
  "-q",
  "--depth=1",
  "--filter=blob:none",
  "--no-tags",
  "--no-write-fetch-head",
];

interface RawTarget {
  nameWithOwner: string;
  object?: { oid?: string; parents?: { nodes: { oid: string }[] } } | null;
  pullRequest: { headRefOid: string; baseRefOid: string; baseRefName: string };
}

const TARGET: Operation<{ repository?: Partial<RawTarget> | null }, RawTarget> = {
  document: `query ReviewTarget($owner:String!,$repo:String!,$number:Int!,$commit:GitObjectID,$one:Boolean!){
    repository(owner:$owner,name:$repo){nameWithOwner
      object(oid:$commit)@include(if:$one){... on Commit{oid parents(first:1){nodes{oid}}}}
      pullRequest(number:$number){headRefOid baseRefOid baseRefName}}}`,
  find: ({ repository }) => (repository?.pullRequest ? wire<RawTarget>(repository) : null),
};

/** Two states of a repository; `from` is null before a root commit. */
interface Span {
  repo: string;
  from: string | null;
  to: string;
  /** those of the two that come from GitHub */
  commits: string[];
}

/** What a pull request was at an earlier commit, and what it is now. */
interface Since {
  repo: string;
  was: Stand;
  now: Stand;
}

/** The account may be another one than the reader expects. */
async function read<Data, Found>(
  { login, owner, repo, number }: PullRequestRef,
  operation: Operation<Data, Found>,
  variables: object,
) {
  try {
    return await graphql(login, operation, variables);
  } catch (error) {
    if (error instanceof GitHubError && error.failure.kind === "notFound") {
      const name = `${owner}/${repo}#${number}`;
      throw new Error(`${name} was not found on GitHub, or ${login} may not see it`, {
        cause: error,
      });
    }
    throw error;
  }
}

function commitOf(source: PullRequestSource) {
  return "commit" in source ? source.commit : undefined;
}

function sinceOf(source: PullRequestSource) {
  return "since" in source ? source.since : undefined;
}

async function target(source: PullRequestSource) {
  const { pr } = source;
  checkRef(pr);
  if (commitOf(source) !== undefined && sinceOf(source) !== undefined) {
    throw new Error("a pull request review takes commit or since, not both");
  }
  const commit = commitOf(source) ?? sinceOf(source);
  if (commit !== undefined && !OBJECT_ID.test(commit)) {
    throw new Error("a pull request review takes a full commit id");
  }
  return read(pr, TARGET, { ...pr, commit, one: commit !== undefined });
}

/** GitHub compares a pull request from where its head left the base, as `merge-base` finds it. */
async function mergeBase({ login }: PullRequestRef, repo: string, range: string) {
  const path = `repos/${repo}/compare/${range}?per_page=1`;
  const found = await rest<{ merge_base_commit: { sha: string } }>(login, { path });
  return found.merge_base_commit.sha;
}

function commitSpan({ nameWithOwner: repo, object }: RawTarget, commit: string): Span {
  if (!object?.oid) {
    throw new Error(`unknown commit ${commit}`);
  }
  const from = object.parents?.nodes[0]?.oid ?? null;
  return { repo, from, to: commit, commits: from ? [from, commit] : [commit] };
}

async function spanOf({ pr }: PullRequestSource, { nameWithOwner: repo, pullRequest }: RawTarget) {
  const { baseRefOid, headRefOid: to } = pullRequest;
  const from = await mergeBase(pr, repo, `${baseRefOid}...${to}`);
  return { repo, from, to, commits: [from, to] };
}

/** Where a commit the pull request had once left the base; a force push doesn't make GitHub forget it. */
async function earlierBase(
  pr: PullRequestRef,
  { nameWithOwner, ...raw }: RawTarget,
  since: string,
) {
  if (!raw.object?.oid) {
    throw new Error(`GitHub no longer has ${since.slice(0, 10)}: review the whole pull request`);
  }
  try {
    return await mergeBase(pr, nameWithOwner, `${raw.pullRequest.baseRefOid}...${since}`);
  } catch (error) {
    if (error instanceof GitHubError && error.failure.kind === "notFound") {
      const text = `${since.slice(0, 10)} shares no history with the base branch`;
      throw new Error(text, { cause: error });
    }
    throw error;
  }
}

/** Any commit of the repository will do: the account may read it, and it is only compared. */
async function sinceSpan(pr: PullRequestRef, raw: RawTarget, since: string): Promise<Since> {
  const { nameWithOwner: repo, pullRequest } = raw;
  const { baseRefOid, headRefOid: commit } = pullRequest;
  const [was, now] = await Promise.all([
    earlierBase(pr, raw, since),
    mergeBase(pr, repo, `${baseRefOid}...${commit}`),
  ]);
  return { repo, was: { base: was, commit: since }, now: { base: now, commit } };
}

function versionOf({ pullRequest }: RawTarget) {
  return `${pullRequest.baseRefName}@${pullRequest.headRefOid}`;
}

/** A push or another base makes a review out of date; a single commit never changes. */
export async function pullRequestVersion(source: PullRequestSource) {
  return commitOf(source) ?? versionOf(await target(source));
}

function isOwnCache(root: string) {
  const [folder, marker] = [root, nodePath.join(root, MARKER)].map((path) =>
    lstatSync(path, { throwIfNoEntry: false }),
  );
  return folder?.isDirectory() === true && marker?.isFile() === true ? marker : null;
}

async function createCache(root: string, repo: string) {
  const fresh = `${root}.new-${crypto.randomUUID()}`;
  await mkdir(fresh, { recursive: true });
  // First, so that what a crash leaves behind is recognized.
  await writeFile(nodePath.join(fresh, MARKER), "Pan's copy of pull requests\n");
  await git(fresh, ["-c", "core.hooksPath=/dev/null", "init", "-q", "--template="]);
  const settings = {
    "core.hooksPath": "/dev/null",
    "gc.auto": "0",
    "remote.origin.url": gitUrl(repo),
    "remote.origin.promisor": "true",
    "remote.origin.partialclonefilter": "blob:none",
  };
  for (const [key, value] of Object.entries(settings)) {
    await git(fresh, ["config", key, value]);
  }
  await rename(fresh, root);
}

/** Fetches the two commits, then the files that differ, so that patches need no network. */
async function fetchSpan(root: string, { from, to, commits }: Span, signIn: GitOptions) {
  const options: GitOptions = { ...signIn, timeout: FETCH_MS, maxBuffer: NAMES_LIMIT };
  await git(root, [...FETCH, "origin", ...commits], options);
  await listChanged(root, { from: from ?? (await emptyTree(root)), to }, options);
}

/** Fetches the three commits, then the files that the merge reads. */
async function fetchSince(root: string, { was, now }: Since, signIn: GitOptions) {
  const options: GitOptions = { ...signIn, timeout: FETCH_MS, maxBuffer: NAMES_LIMIT };
  const commits = new Set([was.base, was.commit, now.base]);
  await git(root, [...FETCH, "origin", ...commits], options);
  await fetchBothSides(root, was, now.base, options);
}

/** Set once everything between the two is there. */
function fetchedRef({ from, to }: Review["range"]) {
  return `refs/pan/${from}-${to}`;
}

/** Repositories without checked-out files that hold the commits of reviewed pull requests, under the host's home. */
export class PullRequestCache {
  private readonly folder: string;
  private readonly lanes = new Lanes();
  /** settles once old caches are gone */
  readonly pruned: Promise<void>;

  constructor(home: string) {
    this.folder = nodePath.join(home, "github");
    this.pruned = this.prune();
  }

  async compare(source: PullRequestSource): Promise<Comparison> {
    const { pr } = source;
    const commit = commitOf(source);
    const found = await target(source);
    const version = commit ?? versionOf(found);
    const since = sinceOf(source);
    if (since) {
      const all = await sinceSpan(pr, found, since);
      const moved = await this.lanes.run(all.repo, async () => this.loadSince(pr.login, all));
      return { source, ...moved, version };
    }
    const span = commit ? commitSpan(found, commit) : await spanOf(source, found);
    const loaded = await this.lanes.run(span.repo, async () => this.load(pr.login, span));
    return { source, ...loaded, version };
  }

  /** A client can still show a review whose copy this host has removed since. */
  async checkPatch({ root, range }: Pick<ReviewPatchRequest, "root" | "range">) {
    if (!root.startsWith(this.folder + nodePath.sep)) {
      return;
    }
    await this.pruned;
    if (!existsSync(root) || !(await commitId(root, fetchedRef(range)))) {
      throw new Error("Pan no longer has a copy of this pull request: load the review again");
    }
  }

  private async loadSince(login: string, since: Since) {
    const { repo, was, now } = since;
    const span = { repo, to: now.commit };
    if (was.base === now.base) {
      const commits = [was.commit, now.commit];
      return { ...(await this.load(login, { ...span, from: was.commit, commits })), mixed: [] };
    }
    const root = await this.open(repo);
    const ref = `refs/pan/since-${was.commit}-${was.base}-${now.base}`;
    const { tree: from, mixed } = await signedIn({ login, repo }, async (signIn) => {
      if (!(await commitId(root, ref))) {
        await fetchSince(root, since, signIn);
        await git(root, ["update-ref", ref, was.commit]);
      }
      return onNewBase(root, was, now.base, signIn);
    });
    return { ...(await this.load(login, { ...span, from, commits: [now.commit] })), mixed };
  }

  private async load(login: string, span: Span) {
    const { repo, to } = span;
    const root = await this.open(repo);
    const range = { from: span.from ?? (await emptyTree(root)), to };
    const ref = fetchedRef(range);
    if (!(await commitId(root, ref))) {
      await signedIn({ login, repo }, async (signIn) => fetchSpan(root, span, signIn));
      await git(root, ["update-ref", ref, to]);
    }
    return { root, ...range };
  }

  private async open(repo: string) {
    await this.pruned;
    const root = nodePath.join(this.folder, `${repo}.git`);
    if (!existsSync(root)) {
      await mkdir(this.folder, { recursive: true, mode: 0o700 });
      await chmod(this.folder, 0o700);
      await createCache(root, repo);
    }
    if (!isOwnCache(root)) {
      throw new Error(`not a Pan cache: ${root}`);
    }
    return root;
  }

  private async prune() {
    const owners = existsSync(this.folder) ? await readdir(this.folder) : [];
    await Promise.allSettled(owners.map(async (owner) => this.pruneOwner(owner)));
  }

  private async pruneOwner(owner: string) {
    const folder = nodePath.join(this.folder, owner);
    if (!lstatSync(folder).isDirectory()) {
      return;
    }
    for (const repo of await readdir(folder)) {
      const root = nodePath.join(folder, repo);
      const marker = isOwnCache(root);
      if (marker && marker.mtimeMs < Date.now() - KEPT_MS) {
        await rm(root, { recursive: true, force: true });
      }
    }
    // Fails, as it should, while anything is left in it.
    await rmdir(folder);
  }
}
