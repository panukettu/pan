import type { PullRequest, PullRequestAction, PullRequestRights } from "../types.ts";
import { failed, graphql, type Operation, rest } from "./github.ts";
import type { RawPullRequest } from "./pull-request-queries.ts";
import { type Action, apiPath, beforeWrite, mutate, type Target } from "./pull-request-target.ts";

const WRITERS = new Set(["ADMIN", "MAINTAIN", "WRITE"]);
/** Stands for a branch that isn't there. */
const NO_COMMIT = "0".repeat(40);

export function isWriter(permission: string | null | undefined) {
  return WRITERS.has(permission ?? "");
}

function headRights(raw: RawPullRequest, writer: boolean) {
  const { headRef, headRepository, maintainerCanModify, state, viewerCanDeleteHeadRef } = raw;
  const ownsHead = isWriter(headRepository?.viewerPermission);
  const present = headRef !== null;
  return {
    push: present && (ownsHead || (writer && maintainerCanModify)),
    deleteHead: state !== "OPEN" && ownsHead && (viewerCanDeleteHeadRef || !present),
  };
}

/** `writer`: the account may write to the repository. */
export function rightsOf(raw: RawPullRequest, writer: boolean): PullRequestRights {
  const { isArchived, viewerPermission } = raw.repository;
  const open = raw.state === "OPEN";
  return {
    edit: raw.viewerCanUpdate && !isArchived,
    label: raw.viewerCanLabel,
    reviewers: writer || viewerPermission === "TRIAGE",
    draft: open && raw.viewerCanUpdate && !isArchived,
    close: open && raw.viewerCanClose,
    reopen: raw.state === "CLOSED" && raw.viewerCanReopen,
    updateBranch: open && raw.viewerCanUpdateBranch,
    ...headRights(raw, writer),
  };
}

export function headRefOf({ headRef, headRepository }: RawPullRequest): PullRequest["headRef"] {
  if (!headRepository) {
    return "gone";
  }
  return headRef ? "present" : "deleted";
}

export function reviewersOf(raw: RawPullRequest) {
  return (raw.reviewRequests?.nodes ?? []).flatMap((request) => {
    const { login, combinedSlug } = request?.requestedReviewer ?? {};
    return login ?? combinedSlug ?? [];
  });
}

/** Whether what the user changed is no longer what they saw. */
export function isTextStale(action: PullRequestAction, { raw }: Target) {
  if (action.kind !== "change") {
    return false;
  }
  const now = { title: raw.title, body: raw.body, base: raw.baseRefName };
  return now[action.field] !== action.from;
}

/** Why Pan leaves the head branch alone; null when it doesn't. */
export function branchRefusal(action: PullRequestAction, { raw }: Target) {
  if (action.kind !== "headBranch") {
    return null;
  }
  if (raw.state === "OPEN") {
    return "the pull request is open and needs its branch";
  }
  if (!raw.headRepository) {
    return "the branch's repository no longer exists";
  }
  return action.exists || raw.viewerCanDeleteHeadRef
    ? null
    : "this branch can't be deleted: it is protected or in use, or not this account's to delete";
}

const FIELDS = { title: "title", body: "body", base: "baseRefName" };

async function change(at: Target, { field, to }: Action<"change">) {
  await mutate(at.pr.login, "updatePullRequest", { pullRequestId: at.id, [FIELDS[field]]: to });
}

interface RawLabel {
  label: { id: string } | null;
}

const LABEL: Operation<{ repository?: RawLabel | null }, RawLabel> = {
  document: `query Label($owner:String!,$repo:String!,$name:String!){
    repository(owner:$owner,name:$repo){label(name:$name){id}}}`,
  find: (data) => data.repository,
};

async function label(at: Target, { name, on }: Action<"label">) {
  const { label: found } = await beforeWrite(async () =>
    graphql(at.pr.login, LABEL, { ...at.pr, name }),
  );
  if (!found) {
    throw failed(`no label ${name}`);
  }
  const mutation = on ? "addLabelsToLabelable" : "removeLabelsFromLabelable";
  await mutate(at.pr.login, mutation, { labelableId: at.id, labelIds: [found.id] });
}

async function reviewer(at: Target, { name, on }: Action<"reviewer">) {
  const { pr, id: pullRequestId } = at;
  const [, team] = name.split("/");
  if (on) {
    const who = team ? { teamSlugs: [name] } : { userLogins: [name] };
    await mutate(at.pr.login, "requestReviewsByLogin", { pullRequestId, union: true, ...who });
    return;
  }
  await rest(pr.login, {
    method: "DELETE",
    path: apiPath(pr, `pulls/${pr.number}/requested_reviewers`),
    body: team ? { reviewers: [], team_reviewers: [team] } : { reviewers: [name] },
  });
}

async function draft(at: Target, action: Action<"draft">) {
  const name = action.draft ? "convertPullRequestToDraft" : "markPullRequestReadyForReview";
  await mutate(at.pr.login, name, { pullRequestId: at.id });
}

async function open(at: Target, action: Action<"open">) {
  await mutate(at.pr.login, action.open ? "reopenPullRequest" : "closePullRequest", {
    pullRequestId: at.id,
  });
}

/** GitHub refuses when the branch isn't where `beforeOid` says. */
async function headBranch(at: Target, { exists }: Action<"headBranch">) {
  const { headRefName, headRepository } = at.raw;
  const [beforeOid, afterOid] = exists ? [NO_COMMIT, at.head] : [at.head, NO_COMMIT];
  await mutate(at.pr.login, "updateRefs", {
    repositoryId: headRepository?.id,
    refUpdates: [{ name: `refs/heads/${headRefName}`, beforeOid, afterOid }],
  });
}

export const EDITING = { change, label, reviewer, draft, open, headBranch };
