import type { ChoicesQuery } from "../types.ts";
import { GitHubError, graphql, type Operation, resultOf } from "./github.ts";
import { checkRepository } from "./pull-requests.ts";

interface Names {
  nodes: ({ name?: string; login?: string; combinedSlug?: string } | null)[];
}

interface Data {
  repository?: { found?: Names; owner?: { found?: Names } } | null;
}

function choices(name: string, fields: string): Operation<Data, Names> {
  return {
    document: `query ${name}($owner:String!,$repo:String!,$search:String){
      repository(owner:$owner,name:$repo){${fields}}}`,
    find: ({ repository }) => repository?.found,
  };
}

const CHOICES = {
  base: choices(
    "ChoicesBase",
    `found:refs(refPrefix:"refs/heads/",first:50,query:$search){nodes{name}}`,
  ),
  label: choices("ChoicesLabel", "found:labels(first:50,query:$search){nodes{name}}"),
  reviewer: choices(
    "ChoicesReviewer",
    "found:assignableUsers(first:50,query:$search){nodes{login}}",
  ),
};
/** Only an organization has teams. */
const TEAMS: Operation<Data, Names> = {
  ...choices(
    "ChoicesTeams",
    "owner{... on Organization{found:teams(first:50,query:$search){nodes{combinedSlug}}}}",
  ),
  find: ({ repository }) => repository && (repository.owner?.found ?? { nodes: [] }),
};

async function namesFrom(operation: Operation<Data, Names>, { repo, search }: ChoicesQuery) {
  const { nodes } = await graphql(repo.login, operation, { ...repo, search: search || null });
  return nodes.flatMap((node) => node?.name ?? node?.login ?? node?.combinedSlug ?? []);
}

/** None when the account's sign-in may not read teams. */
async function teams(query: ChoicesQuery) {
  try {
    return await namesFrom(TEAMS, query);
  } catch (error) {
    if (error instanceof GitHubError && error.failure.kind === "failed") {
      return [];
    }
    throw error;
  }
}

async function load(query: ChoicesQuery) {
  checkRepository(query.repo);
  const [names, more] = await Promise.all([
    namesFrom(CHOICES[query.field], query),
    query.field === "reviewer" ? teams(query) : [],
  ]);
  return [...names, ...more];
}

export async function pullRequestChoices(query: ChoicesQuery) {
  return resultOf(async () => load(query));
}
