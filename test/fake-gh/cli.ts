import { appendFileSync, existsSync } from "node:fs";

const args = process.argv.slice(2);
const home = process.env["HOME"];
const token = process.env["GH_TOKEN"];
const merged = home + "/merged";
const { head, base } = await Bun.file(home + "/refs.json").json();
const repository = {
  nameWithOwner: "acme/app",
  viewerPermission: "WRITE",
  squashMergeAllowed: true,
};
const owner = { login: "bob" };
const pageInfo = { hasNextPage: false };
const file = { path: "entry.ts", changeType: "MODIFIED", viewerViewedState: "UNVIEWED" };
const commit = { oid: head, messageHeadline: "Publish the editor" };
const ready = {
  __typename: "ReadyForReviewEvent",
  actor: owner,
  createdAt: "2026-12-31T10:00:00Z",
};
const pullRequest = {
  id: "PR7",
  number: 7,
  author: owner,
  title: "Improve the editor",
  url: "https://github.com/acme/app/pull/7",
  body: "",
  createdAt: "2026-12-31T09:00:00Z",
  additions: 1,
  deletions: 1,
  commits: { nodes: [{ commit }], pageInfo },
  timelineItems: { nodes: [{ __typename: "PullRequestCommit", commit }, ready], pageInfo },
  updatedAt: "2026-12-31T10:00:00Z",
  state: existsSync(merged) ? "MERGED" : "OPEN",
  repository,
  headRepository: { nameWithOwner: "bob/app", owner, name: "app" },
  headRefName: "fix",
  headRefOid: head,
  baseRefName: "main",
  baseRefOid: base,
  maintainerCanModify: true,
  mergeStateStatus: existsSync(home + "/blocked") ? "BLOCKED" : "CLEAN",
  stack: null,
  squashTitle: "Ship",
  squashBody: "",
  files: { nodes: [file], pageInfo },
};

function write(...call: unknown[]) {
  const login = token?.replace(/^gho_/u, "");
  appendFileSync(home + "/writes", JSON.stringify([login, ...call]) + "\n");
}

async function api() {
  const path = args.at(-1)!;
  const body = args.includes("--input") ? await Bun.stdin.json() : {};
  const { query, variables } = body;
  if (variables?.input) write(/mutation (\w+)/u.exec(query)?.[1], variables.input);
  if (args.includes("--method")) write(args[args.indexOf("--method") + 1], path, body);
  if (token === "gho_bob") return { errors: [{ message: "denied " + token }] };
  if (token !== "gho_ada") process.exit(1);
  if (path.includes("/compare/")) return { merge_base_commit: { sha: base } };
  if (path.endsWith("/comments")) process.exit(1);
  if (path.endsWith("/merge")) {
    await Bun.write(merged, "");
    return { merged: true };
  }
  if (variables.input) {
    const pullRequestReview = { id: "review", commit: { oid: head } };
    return { data: { result: { pullRequestReview } } };
  }
  if (variables.query) {
    return { data: { search: { nodes: [pullRequest], pageInfo, issueCount: 1 } } };
  }
  const { owner, repo, number, branch } = variables;
  if (owner === "bob" && repo === "app" && branch === "refs/heads/fix") {
    const ref = { target: { oid: head } };
    return { data: { repository: { nameWithOwner: "bob/app", viewerPermission: "READ", ref } } };
  }
  if (owner !== "acme" || repo !== "app" || number !== 7) process.exit(1);
  return { data: { repository: { ...repository, pullRequest } } };
}

if (process.env["GITHUB_TOKEN"] || args.join(" ").includes("gho_")) process.exit(1);
if (args[0] === "api") {
  console.log("HTTP/1.1 200 OK\r\n\r\n" + JSON.stringify(await api()));
} else if (token) {
  process.exit(1);
} else if (args[0] === "config") {
  console.log("ada");
} else if (args[1] === "token") {
  console.log("gho_" + args.at(-1)!.replace("--user=", ""));
} else if (args[1] === "status") {
  const accounts = ["ada", "bob"].map((login) => ({
    login,
    active: login === "ada",
    state: "success",
  }));
  console.log(JSON.stringify({ hosts: { "github.com": accounts } }));
}
