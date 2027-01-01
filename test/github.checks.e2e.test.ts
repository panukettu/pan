import { afterAll, beforeEach, expect, test } from "bun:test";

import { Pan } from "../src/core/pan.ts";
import { wire } from "../src/shared/wire.ts";
import type { GitHubResult, PullRequestAction } from "../src/types.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";
import type { FakeJob } from "./fake-gh/state.ts";
import { account, fakeGitHub, pull } from "./fake-github.ts";

const [ada, bob] = [account("ada"), account("bob")];
const HEAD = "a".repeat(40);
const DAY_MS = 24 * 60 * 60 * 1000;

function job(id: string, conclusion: string | null, suite: object = {}) {
  const workflowRun = {
    databaseId: 7,
    runAttempt: 2,
    createdAt: new Date().toISOString(),
    workflow: { name: "CI" },
  };
  return {
    __typename: "CheckRun",
    id,
    name: id,
    status: conclusion ? "COMPLETED" : "IN_PROGRESS",
    conclusion,
    detailsUrl: `https://github.com/run/${id}`,
    isRequired: false,
    checkSuite: { status: "COMPLETED", app: { name: "GitHub Actions" }, workflowRun, ...suite },
  };
}

const initial = () => ({
  accounts: [ada, bob],
  active: "ada",
  ids: 0,
  runs: [{ id: 7, attempt: 2 }],
  jobs: [{ check: "test", id: 70, run: 7, log: "hello\n" }] as FakeJob[],
  plainGh: false,
  pulls: [pull(1, { author: "bob", checks: [job("test", "FAILURE")] })],
});
const github = await fakeGitHub(initial());
const pan = new Pan({ config: testConfig(tempHome()), drivers: fakeDrivers().drivers });
let from = 0;

beforeEach(async () => {
  await github.change((state) => {
    delete state.next;
    Object.assign(state, initial());
  });
  from = github.calls().length;
});

afterAll(async () => {
  await pan.dispose();
  await github.close();
});

const ref = (login = "ada") => ({ login, owner: "acme", repo: "app", number: 1 });
const sent = () => github.writes(from);

function value<T>(result: GitHubResult<T>): T {
  if (result.kind !== "ok") throw new Error(JSON.stringify(result));
  return result.value;
}

const detail = async (check = "test") => pan.checkDetail({ pr: ref(), check });
const logOf = async (change: Partial<FakeJob>) => {
  await github.change((state) => Object.assign(state.jobs?.[0] ?? {}, change));
  return value(await detail()).log;
};

test("checks say which app and workflow run they belong to, and whether it can run again", async () => {
  const old = { databaseId: 8, runAttempt: 1, workflow: { name: "Old" } };
  const createdAt = new Date(Date.now() - 31 * DAY_MS).toISOString();
  const status = {
    __typename: "StatusContext",
    id: "ci",
    context: "ci",
    state: "SUCCESS",
    targetUrl: "https://ci",
    isRequired: true,
  };
  await github.change((state) => {
    for (const p of state.pulls) {
      p.checks = [
        job("test", "FAILURE"),
        job("old", "FAILURE", { workflowRun: { ...old, createdAt } }),
        job("busy", null, { status: "IN_PROGRESS" }),
        job("scan", "SUCCESS", { app: { name: "Scanner" }, workflowRun: null }),
        status,
      ];
    }
  });
  const read = async (login: string) => value(await pan.pullRequest(ref(login))).checkList;
  expect((await read("ada")).map(({ id, app, run }) => [id, app, run?.canRerun])).toEqual([
    ["test", "GitHub Actions", true],
    ["old", "GitHub Actions", false],
    ["busy", "GitHub Actions", false],
    ["scan", "Scanner", undefined],
    ["ci", null, undefined],
  ]);
  expect((await read("ada"))[0]?.run).toEqual({
    id: 7,
    attempt: 2,
    workflow: "CI",
    canRerun: true,
  });
  expect((await read("bob"))[0]?.run?.canRerun).toBe(false);
});

test("a job has every step, and its log without terminal codes or timestamps", async () => {
  const steps = Array.from({ length: 101 }, (_, i) => ({
    number: i + 1,
    name: `step ${i + 1}`,
    status: "COMPLETED",
    conclusion: i === 100 ? "FAILURE" : "SUCCESS",
  }));
  const log =
    "\uFEFF2026-12-31T13:13:53.4266561Z \u001B[31mred\u001B[0m\r\n2026-12-31T13:13:54.1Z a\rb\u0007\u202E\n\u001B]0;open\nend";
  for (const plainGh of [false, true]) {
    await github.change((state) => {
      Object.assign(state, { plainGh });
      Object.assign(state.jobs?.[0] ?? {}, { steps, log: plainGh ? "plain" : log });
    });
    const { steps: read, log: text } = value(await detail());
    expect([read.length, read.at(-1)]).toEqual([
      101,
      { number: 101, name: "step 101", state: "failing" },
    ]);
    const shown = plainGh ? "plain" : "red\na\nb\n\nend";
    expect(text).toEqual({ kind: "text", text: shown, cut: false });
  }
});

test("of a long log only the end is read", async () => {
  const lines = Array.from({ length: 60_000 }, (_, i) => `line ${i} äö ${"x".repeat(20)}`);
  const log = await logOf({ log: lines.join("\n") });
  if (log.kind !== "text") throw new Error(log.kind);
  const shown = log.text.split("\n");
  expect(log.cut).toBe(true);
  expect(log.text.length).toBeLessThanOrEqual(1024 * 1024);
  expect(shown).toEqual(lines.slice(-shown.length));
});

test("a log can be gone, not written, or not there to read", async () => {
  expect(await logOf({ logStatus: 410 })).toEqual({ kind: "expired" });
  expect(await logOf({ logStatus: 404 })).toEqual({ kind: "none" });
  await github.change((state) => {
    for (const p of state.pulls) p.checks = [{ __typename: "StatusContext", id: "ci" }];
  });
  expect(value(await detail("ci"))).toEqual({ steps: [], log: { kind: "none" } });
  expect(await detail("nope")).toEqual({ kind: "notFound" });
  await github.change((state) => Object.assign(state.jobs?.[0] ?? {}, { logStatus: 502 }));
  expect(await detail()).toMatchObject({ kind: "unreachable" });
  await github.change((state) => Object.assign(state, { next: { on: "rest", fault: "lost" } }));
  expect(await detail()).toMatchObject({ kind: "unreachable" });
});

const rerun = (jobs: "failed" | "all", attempt = 2): PullRequestAction => ({
  kind: "rerun",
  run: 7,
  attempt,
  jobs,
});
const write = async (action: PullRequestAction, head = HEAD) =>
  pan.writePullRequest({ pr: ref(), head, action });

test("failed jobs or all of them run again, once per attempt on screen", async () => {
  expect(await write(rerun("failed"))).toEqual({ kind: "done" });
  expect(await write(rerun("failed"))).toEqual({ kind: "stale" });
  expect(await write(rerun("all", 3))).toEqual({ kind: "done" });
  expect(sent()).toEqual([
    "POST acme/app/actions/runs/7/rerun-failed-jobs",
    "POST acme/app/actions/runs/7/rerun",
  ]);
});

test("a rerun is of a run of the commit on screen", async () => {
  expect(await write(rerun("all"), "f".repeat(40))).toEqual({ kind: "headMoved", head: HEAD });
  const elsewhere = wire<number>("../../pulls/1/comments?");
  for (const [run, attempt] of [
    [elsewhere, 2],
    [7, wire<number>("2")],
    [7.5, 2],
    [-7, 2],
  ] as const) {
    const action = { ...rerun("all"), run, attempt } as PullRequestAction;
    expect(await write(action)).toEqual({ kind: "failed", text: "not a workflow run" });
  }
  expect(github.calls().slice(from).join()).not.toContain("comments");
  expect(sent()).toEqual([]);
});

test("a rerun is not sent after a switch, and not again after a refusal or a lost answer", async () => {
  github.terminal("auth", "switch", "--user", "bob");
  expect((await write(rerun("all"))).kind).toBe("accountChanged");
  expect(sent()).toEqual([]);
  github.terminal("auth", "switch", "--user", "ada");
  const on = "POST acme/app/actions/runs/7/rerun";
  const refusal = { status: 403, body: { message: "This workflow run is already running" } };
  await github.change((state) => Object.assign(state, { next: { on, answer: refusal } }));
  expect(await write(rerun("all"))).toEqual({
    kind: "failed",
    text: "This workflow run is already running",
  });
  const empty = async (status: number) =>
    github.change((state) => {
      state.next = { on, answer: { status, raw: "" } };
    });
  await empty(200);
  expect(await write(rerun("all"))).toEqual({ kind: "unknown" });
  await empty(201);
  expect(await write(rerun("all"))).toEqual({ kind: "done" });
  await github.change((state) => Object.assign(state, { next: { on, fault: "saved, then lost" } }));
  expect(await write(rerun("all"))).toEqual({ kind: "unknown" });
  expect(sent()).toEqual([on, on, on, on]);
  expect((await github.state()).runs?.[0]?.attempt).toBe(3);
});
