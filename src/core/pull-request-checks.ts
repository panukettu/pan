import { stripTerminalEscapes } from "../shared/ansi.ts";
import type {
  CheckDetail,
  CheckDetailRequest,
  CheckLog,
  CheckRunRef,
  CheckStep,
  PullRequestCheck,
} from "../types.ts";
import { graphql, type Operation, restTail, resultOf } from "./github.ts";
import {
  allOf,
  type Page,
  PAGE,
  type RawCheck,
  type RawCheckSuite,
} from "./pull-request-queries.ts";

const LOG_BYTES = 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
/** GitHub's own limits for running something again. */
const RERUN_DAYS = 30;
const RERUN_ATTEMPTS = 50;

const CONCLUSIONS: Record<string, PullRequestCheck["state"]> = {
  SUCCESS: "passing",
  NEUTRAL: "skipped",
  SKIPPED: "skipped",
  STALE: "pending",
};

interface RawOutcome {
  status: string;
  conclusion: string | null;
}

function outcome({ status, conclusion }: RawOutcome) {
  return status === "COMPLETED" ? (CONCLUSIONS[conclusion ?? ""] ?? "failing") : "pending";
}

export function statusState(state: string) {
  if (state === "SUCCESS") {
    return "passing" as const;
  }
  return state === "PENDING" || state === "EXPECTED" ? ("pending" as const) : ("failing" as const);
}

function runOf(suite: RawCheckSuite | null, writer: boolean): CheckRunRef | null {
  const run = suite?.workflowRun;
  if (!suite || !run) {
    return null;
  }
  const { databaseId: id, runAttempt: attempt, createdAt, workflow } = run;
  const recent = Date.now() - Date.parse(createdAt) < RERUN_DAYS * DAY_MS;
  const over = suite.status === "COMPLETED" && recent && attempt < RERUN_ATTEMPTS;
  return { id, attempt, workflow: workflow.name, canRerun: writer && over };
}

/** `writer`: the account may write to the repository. */
export function check(raw: RawCheck, writer: boolean): PullRequestCheck {
  const { id, isRequired: required } = raw;
  if (raw.__typename === "StatusContext") {
    const { context: name, targetUrl: url } = raw;
    return { id, name, state: statusState(raw.state), required, url, app: null, run: null };
  }
  const { name, detailsUrl: url, checkSuite } = raw;
  const app = checkSuite?.app?.name ?? null;
  return { id, name, state: outcome(raw), required, url, app, run: runOf(checkSuite, writer) };
}

interface RawStep extends RawOutcome {
  number: number;
  name: string;
}

/** Empty for a commit status. */
type RawJob =
  | Record<string, never>
  | {
      databaseId: number;
      repository: { nameWithOwner: string };
      checkSuite: { workflowRun: object | null } | null;
      steps: Page<RawStep> | null;
    };

const STEPS = `{${PAGE} nodes{number name status conclusion}}`;

const CHECK: Operation<{ node?: RawJob | null }, RawJob> = {
  document: `query Check($id:ID!){node(id:$id){... on CheckRun{databaseId repository{nameWithOwner}
    checkSuite{workflowRun{databaseId}} steps(first:100)${STEPS}}}}`,
  find: (data) => data.node,
};

const MORE_STEPS: Operation<{ node?: { steps?: Page<RawStep> | null } | null }, Page<RawStep>> = {
  document: `query More_steps($id:ID!,$after:String!){
    node(id:$id){... on CheckRun{steps(first:100,after:$after)${STEPS}}}}`,
  find: (data) => data.node?.steps,
};

/** Characters that change the order in which the ones around them are shown. */
const REORDERING = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu;
const TIMESTAMP = /^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z ?/u;

/** Line by line, so that an escape code without an end hides no more than its own line. */
function readable(log: string) {
  return log
    .split(/\r\n|\r|\n/u)
    .map((line) => stripTerminalEscapes(line).replace(TIMESTAMP, "").replaceAll(REORDERING, ""))
    .join("\n");
}

async function logOf(login: string, repo: string, job: number): Promise<CheckLog> {
  const path = `repos/${repo}/actions/jobs/${job}/logs`;
  const { status, text, cut } = await restTail(login, path, LOG_BYTES);
  if (status === 410) {
    return { kind: "expired" };
  }
  if (status === 404) {
    return { kind: "none" };
  }
  const whole = cut ? text.slice(text.indexOf("\n") + 1) : text;
  return { kind: "text", text: readable(whole), cut };
}

async function stepsOf(login: string, id: string, first: Page<RawStep> | null) {
  const raw = first
    ? await allOf(first, async (after) => graphql(login, MORE_STEPS, { id, after }))
    : [];
  return raw.map((step): CheckStep => {
    const { number, name } = step;
    return { number, name, state: outcome(step) };
  });
}

async function loadDetail({ pr, check: id }: CheckDetailRequest): Promise<CheckDetail> {
  const { login } = pr;
  const job = await graphql(login, CHECK, { id });
  if (!job.checkSuite?.workflowRun) {
    return { steps: [], log: { kind: "none" } };
  }
  const [steps, log] = await Promise.all([
    stepsOf(login, id, job.steps),
    logOf(login, job.repository.nameWithOwner, job.databaseId),
  ]);
  return { steps, log };
}

export async function checkDetail(request: CheckDetailRequest) {
  return resultOf(async () => loadDetail(request));
}
