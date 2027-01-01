import type { PullRequestAction, PullRequestRef, RepositoryRef } from "../types.ts";
import { GitHubError, graphql, mutation, type Operation } from "./github.ts";
import type { InRepository, RawMergeState } from "./pull-request-queries.ts";

interface RawTarget extends RawMergeState {
  id: string;
  headRefOid: string;
  title: string;
  body: string;
  baseRefName: string;
  headRefName: string;
  /** null once a fork is deleted */
  headRepository: { id: string } | null;
  viewerCanDeleteHeadRef: boolean;
  reviews: { nodes: { id: string }[] } | null;
}

const TARGET: Operation<InRepository<RawTarget>, RawTarget> = {
  document: `query WriteTarget($owner:String!,$repo:String!,$number:Int!,$login:String!){
    repository(owner:$owner,name:$repo){pullRequest(number:$number){id headRefOid
      state isDraft mergeable mergeStateStatus isMergeQueueEnabled stack{number}
      title body baseRefName headRefName headRepository{id} viewerCanDeleteHeadRef
      reviews(first:1,states:[PENDING],author:$login){nodes{id}}}}}`,
  find: (data) => data.repository?.pullRequest,
};

/** The pull request as GitHub has it right before a write. */
export interface Target {
  pr: PullRequestRef;
  id: string;
  head: string;
  /** the account's pending review */
  review: string | null;
  raw: RawTarget;
}

export type Action<Kind> = Extract<PullRequestAction, { kind: Kind }>;

export async function targetOf(pr: PullRequestRef): Promise<Target> {
  const raw = await graphql(pr.login, TARGET, pr);
  const { id, headRefOid: head, reviews } = raw;
  return { pr, id, head, review: reviews?.nodes[0]?.id ?? null, raw };
}

/** For what a write reads first: when that gets no answer, nothing has been sent. */
export async function beforeWrite<T>(work: () => Promise<T>) {
  try {
    return await work();
  } catch (error) {
    throw error instanceof GitHubError ? new GitHubError(error.failure) : error;
  }
}

/** Sends one mutation, once. `T` is what `select` asks for. */
export async function mutate<T extends object>(
  login: string,
  name: string,
  input: object,
  select = "clientMutationId",
) {
  const type = `${name.charAt(0).toUpperCase()}${name.slice(1)}Input`;
  const document = `mutation ${name}($input:${type}!){result:${name}(input:$input){${select}}}`;
  const operation: Operation<{ result?: T | null }, T> = { document, find: (data) => data.result };
  return mutation(login, operation, input);
}

export function apiPath({ owner, repo }: RepositoryRef, rest: string) {
  return `repos/${owner}/${repo}/${rest}`;
}
