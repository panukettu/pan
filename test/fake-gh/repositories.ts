import path from "node:path";

import type { World } from "./state.ts";

const ROOT = path.join(path.dirname(process.env["FAKE_GH_STATE"] ?? ""), "repos");

/** Where the git server has a ref now. */
function oidOf(repo: string, ref: string) {
  const args = ["-C", path.join(ROOT, `${repo}.git`), "rev-parse", "--verify", "--quiet", ref];
  return Bun.spawnSync(["git", ...args])
    .stdout.toString()
    .trim();
}

interface Names {
  branch: string;
  base: string;
}

function branchNode({ state }: World, name: string, ref: string) {
  const oid = ref && oidOf(name, ref);
  const [owner, repo] = name.split("/");
  const pulls = state.pulls.filter(
    (p) => p.state === "OPEN" && p.headOwner === owner && p.repo === repo,
  );
  const nodes = pulls
    .filter((p) => `refs/heads/${p.headRef}` === ref)
    .map((p) => ({
      number: p.number,
      baseRefName: p.baseRef,
      repository: { nameWithOwner: `${p.owner}/${p.repo}` },
    }));
  return oid
    ? { name: ref.replace("refs/heads/", ""), target: { oid }, associatedPullRequests: { nodes } }
    : null;
}

/** null when the account can't see it. */
export function repoNode(world: World, name: string, names: Names): object | null {
  const { state, account } = world;
  const repo = state.repos?.find((r) => r.name === name);
  if (!repo || !(account.login in repo.permissions)) {
    return null;
  }
  return {
    id: name,
    nameWithOwner: name,
    isArchived: repo.archived ?? false,
    viewerPermission: repo.permissions[account.login],
    defaultBranchRef: { name: "main" },
    pullRequestTemplates: repo.templates ?? [],
    base: branchNode(world, name, names.base),
    ref: branchNode(world, name, names.branch),
    parent: repo.parent ? repoNode(world, repo.parent, names) : null,
  };
}
