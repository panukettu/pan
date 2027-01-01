import { type Answer, json } from "./reply.ts";
import type { FakePull, World } from "./state.ts";

interface CommentInput {
  body: string;
  commit_id: string;
  path: string;
  line?: number;
  side?: "LEFT" | "RIGHT";
  start_line?: number;
  subject_type?: string;
  sha?: string;
  reviewers?: string[];
  team_reviewers?: string[];
}

export interface RestRequest {
  method: string;
  path: string;
  input: CommentInput;
}

function actions({ state }: World, { method, path }: RestRequest): Answer | null {
  const [, kind, id = "", what] = /\/actions\/(jobs|runs)\/(\d+)(?:\/([\w-]+))?$/u.exec(path) ?? [];
  if (kind === "jobs") {
    const job = state.jobs?.find((j) => j.id === Number(id));
    const status = job?.logStatus ?? (job?.log === undefined ? 404 : 200);
    return status === 200
      ? { status, raw: job?.log ?? "" }
      : json(status, { message: "Server Error" });
  }
  const run = state.runs?.find((r) => r.id === Number(id));
  if (!kind || !run) {
    return null;
  }
  if (method === "GET") {
    return json(200, { run_attempt: run.attempt });
  }
  run.attempt += 1;
  return json(201, { rerun: what });
}

function merge(pull: FakePull, { sha }: CommentInput): Answer {
  if (sha !== pull.head) {
    return json(409, { message: "Head branch was modified. Review and try the merge again." });
  }
  if (pull.state !== "OPEN") {
    return json(405, { message: "Pull Request is not mergeable" });
  }
  pull.state = "MERGED";
  return json(200, { sha: "e".repeat(40), merged: true, message: "Pull Request merged" });
}

export function rest(world: World, request: RestRequest): Answer {
  const { state, account } = world;
  const { path, input } = request;
  const [, owner, repo, kind, what = ""] =
    /^repos\/([^/]+)\/([^/]+)\/(\w+)\/([^/?]+)/u.exec(path) ?? [];
  const pulls = state.pulls.filter(
    (pull) => pull.owner === owner && pull.repo === repo && account.login in pull.permissions,
  );
  if (kind === "actions") {
    return (pulls[0] && actions(world, request)) ?? json(404, { message: "Not Found" });
  }
  if (kind === "compare") {
    const bases = pulls.flatMap((p) =>
      Object.entries({ ...p.otherCommits, [p.head]: p.mergeBase })
        .filter(([commit]) => what === `${p.base}...${commit}`)
        .map(([, base]) => base),
    );
    return bases[0]
      ? json(200, { merge_base_commit: { sha: bases[0] } })
      : json(404, { message: "Not Found" });
  }
  const pull = pulls.find((p) => p.number === Number(what));
  if (!pull) {
    return json(404, { message: "Not Found" });
  }
  if (path.endsWith("/requested_reviewers")) {
    const teams = (input.team_reviewers ?? []).map((slug) => `${owner}/${slug}`);
    const names = [...(input.reviewers ?? []), ...teams];
    pull.requested = pull.requested.filter((item) => !names.includes(item));
    return json(200, {});
  }
  if (path.endsWith("/merge")) {
    return merge(pull, input);
  }
  if (input.commit_id !== pull.head) {
    return json(422, { message: "Validation Failed", errors: ["commit_id is not the head"] });
  }
  state.ids += 1;
  pull.threads.push({
    id: `T${state.ids}`,
    path: input.path,
    line: input.line ?? null,
    startLine: input.start_line ?? null,
    side: input.side ?? "RIGHT",
    file: input.subject_type === "file",
    comments: [{ id: `C${state.ids}`, author: account.login, body: input.body }],
  });
  return json(201, { id: state.ids });
}
