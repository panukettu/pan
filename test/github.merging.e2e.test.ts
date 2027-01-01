import { afterAll, beforeEach, expect, test } from "bun:test";

import { Pan } from "../src/core/pan.ts";
import type { GitHubResult, MergeMethod, PullRequestAction } from "../src/types.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";
import type { Fault, FakePull, FakeThread } from "./fake-gh/state.ts";
import { account, fakeGitHub, pull } from "./fake-github.ts";

const [ada, bob] = [account("ada"), account("bob")];
const HEAD = "a".repeat(40);
const github = await fakeGitHub({ accounts: [ada, bob], active: "ada", ids: 0, pulls: [] });
const pan = new Pan({ config: testConfig(tempHome()), drivers: fakeDrivers().drivers });
let from = 0;

async function given(extra: Partial<FakePull> = {}, next?: Fault) {
  await github.change((state) => {
    delete state.next;
    Object.assign(state, { active: "ada", pulls: [pull(1, extra)], ...(next && { next }) });
  });
  from = github.calls().length;
}

beforeEach(async () => given());

afterAll(async () => {
  await pan.dispose();
  await github.close();
});

const ref = (login = "ada") => ({ login, owner: "acme", repo: "app", number: 1 });
const PUT = "PUT acme/app/pulls/1/merge";

function value<T>(result: GitHubResult<T>): T {
  if (result.kind !== "ok") throw new Error(JSON.stringify(result));
  return result.value;
}

const merging = async (extra: Partial<FakePull> = {}, login = "ada") => {
  await given(extra);
  return value(await pan.pullRequest(ref(login))).merging;
};

const texts = { base: "main", title: "Ship it", body: "because" };
const merge = (method: MergeMethod = "squash"): PullRequestAction => ({
  kind: "merge",
  method,
  ...texts,
});
const auto: PullRequestAction = { kind: "autoMerge", on: true, method: "squash", ...texts };
const join: PullRequestAction = { kind: "queue", on: true, base: "main" };
const update: PullRequestAction = { kind: "updateBranch", method: "rebase", base: "main" };

const write = async (action: PullRequestAction, login = "ada") =>
  pan.writePullRequest({ pr: ref(login), head: HEAD, action });
/** every write sent, with what it said */
const sent = () =>
  github
    .calls()
    .slice(from)
    .flatMap((call) => {
      const { query = "", variables, ...body } = call.stdin ? JSON.parse(call.stdin) : {};
      const name = /^mutation (\w+)/u.exec(query)?.[1];
      if (name) return [[name, variables.input]];
      return call.args.includes("PUT") ? [[PUT, body]] : [];
    });

const check = (name: string, conclusion: string, isRequired = true) => ({
  __typename: "CheckRun",
  name,
  status: "COMPLETED",
  conclusion,
  isRequired,
});
const thread = (resolved: boolean): FakeThread => ({
  id: "t",
  path: "a",
  line: 1,
  side: "RIGHT",
  resolved,
  comments: [],
});

test("a pull request says what blocks its merge", async () => {
  const mergeState = "BLOCKED";
  const rule = {
    requiredApprovingReviewCount: 2,
    requiredStatusCheckContexts: ["build", "deploy"],
    requiresConversationResolution: true,
    requiresLinearHistory: false,
  };
  const checks = [
    check("build", "SUCCESS"),
    check("lint", "FAILURE"),
    check("x", "FAILURE", false),
  ];
  const threads = [...Array.from({ length: 100 }, () => thread(true)), thread(false)];
  const cases: [Partial<FakePull>, unknown[]][] = [
    [{ mergeState: "CLEAN" }, []],
    [{ mergeState: "UNSTABLE", checks: [check("lint", "FAILURE", false)] }, []],
    [{ mergeState: "CLEAN", decision: "CHANGES_REQUESTED" }, []],
    [{ mergeState: "CLEAN", draft: true }, [{ kind: "draft" }]],
    [{ mergeState: "CLEAN", stacked: true }, [{ kind: "stack" }]],
    [{ mergeState: "DIRTY", mergeable: "CONFLICTING" }, [{ kind: "conflicts" }]],
    [{ mergeState: "BEHIND" }, [{ kind: "behind" }]],
    [{ mergeState, decision: "CHANGES_REQUESTED" }, [{ kind: "changesRequested" }]],
    [{ mergeState, decision: "REVIEW_REQUIRED" }, [{ kind: "reviews", required: 1 }]],
    [
      { mergeState, decision: "REVIEW_REQUIRED", rule, checks, threads },
      [
        { kind: "reviews", required: 2 },
        { kind: "checks", names: ["lint", "deploy"] },
        { kind: "conversations" },
      ],
    ],
    [{ mergeState, threads }, [{ kind: "other" }]],
    [{ mergeState: "UNKNOWN", state: "MERGED", draft: true }, []],
  ];
  for (const [extra, blockers] of cases) {
    expect((await merging(extra)).blockers).toEqual(blockers as never);
  }
});

test("the methods are those the account may use, with GitHub's texts", async () => {
  expect(await merging({ methods: ["SQUASH", "REBASE"] })).toMatchObject({
    preferred: "squash",
    methods: [
      { method: "squash", title: "Pull 1 (#1)", body: "* one\n* two" },
      { method: "rebase", title: "", body: "" },
    ],
  });
  const linear = await merging({ rule: { requiresLinearHistory: true }, preferred: "REBASE" });
  expect([linear.preferred, linear.methods.map((m) => m.method)]).toEqual([
    "rebase",
    ["squash", "rebase"],
  ]);
  expect((await merging({}, "bob")).methods).toEqual([]);
  expect((await merging({ state: "CLOSED" })).methods).toEqual([]);
});

test("auto-merge and the queue say who, how and what the account may do", async () => {
  expect(await merging()).toMatchObject({ auto: null, canAuto: true, queue: null });
  expect(await merging({ stacked: true })).toMatchObject({ canAuto: false });
  expect(await merging({ auto: { by: "bob", method: "SQUASH" } })).toMatchObject({
    auto: { by: "bob", method: "squash", canCancel: true },
    canAuto: false,
  });
  const entry = { position: 3, state: "AWAITING_CHECKS" };
  const inQueue = { entry, canJoin: false };
  expect(await merging({ queue: { entry } })).toMatchObject({ methods: [], queue: inQueue });
  const outside = { entry: null };
  expect((await merging({ queue: outside })).queue).toEqual({ ...outside, canJoin: true });
  expect((await merging({ queue: outside }, "bob")).queue?.canJoin).toBe(false);
  expect((await merging({ queue: outside, mergeState: "BLOCKED" })).queue?.canJoin).toBe(false);
});

test("a merge names the commit on screen, and GitHub's answer decides", async () => {
  expect(await write(merge())).toEqual({ kind: "done" });
  const commit = { commit_title: "Ship it", commit_message: "because" };
  expect(sent()).toEqual([[PUT, { sha: HEAD, merge_method: "squash", ...commit }]]);
  expect(value(await pan.pullRequest(ref())).state).toBe("merged");
  await given();
  expect(await write(merge("rebase"))).toEqual({ kind: "done" });
  expect(sent()).toEqual([[PUT, { sha: HEAD, merge_method: "rebase" }]]);
});

test("auto-merge, the queue and an update of the branch name the commit on screen", async () => {
  const at = { pullRequestId: "PR1", expectedHeadOid: HEAD };
  const commit = { commitHeadline: "Ship it", commitBody: "because" };
  const cases: [PullRequestAction, Partial<FakePull>, string, object][] = [
    [
      auto,
      { mergeState: "BLOCKED" },
      "enablePullRequestAutoMerge",
      { ...at, mergeMethod: "SQUASH", ...commit },
    ],
    [
      { kind: "autoMerge", on: false },
      { auto: { by: "bob", method: "MERGE" } },
      "disablePullRequestAutoMerge",
      { pullRequestId: "PR1" },
    ],
    [join, { queue: { entry: null } }, "enqueuePullRequest", at],
    [
      { kind: "queue", on: false },
      { queue: { entry: { position: 1, state: "QUEUED" } } },
      "dequeuePullRequest",
      { id: "PR1" },
    ],
    [
      update,
      { mergeState: "BEHIND" },
      "updatePullRequestBranch",
      { ...at, updateMethod: "REBASE" },
    ],
  ];
  for (const [action, extra, name, input] of cases) {
    await given(extra);
    expect(await write(action)).toEqual({ kind: "done" });
    expect(sent()).toEqual([[name, input]]);
  }
});

test("nothing is merged past a rule, even by an admin", async () => {
  const permissions = { ada: "ADMIN" };
  const cases: [Partial<FakePull>, string][] = [
    [{ mergeState: "BLOCKED" }, "rules of the base branch"],
    [{ mergeState: "BEHIND" }, "rules of the base branch"],
    [{ mergeState: "DIRTY" }, "conflicts"],
    [{ mergeState: "UNKNOWN" }, "try again"],
    [{ draft: true }, "draft"],
    [{ stacked: true }, "stack"],
    [{ state: "CLOSED" }, "not open"],
  ];
  for (const [extra, text] of cases) {
    for (const action of [merge(), join]) {
      await given({ permissions, ...extra });
      expect(await write(action)).toEqual({ kind: "failed", text: expect.stringContaining(text) });
      expect(sent()).toEqual([]);
    }
  }
  await given({ permissions, queue: { entry: null } });
  expect(await write(merge())).toMatchObject({ kind: "failed" });
  await given({ permissions, stacked: true });
  expect(await write(auto)).toMatchObject({ kind: "failed" });
  expect(sent()).toEqual([]);
});

test("after a push or an account switch nothing is sent", async () => {
  const head = "c".repeat(40);
  const off: PullRequestAction[] = [
    { kind: "autoMerge", on: false },
    { kind: "queue", on: false },
  ];
  for (const action of [merge(), auto, join, update, ...off]) {
    if (!off.includes(action)) {
      await given({ head });
      expect(await write(action)).toEqual({ kind: "headMoved", head });
    }
    await given();
    github.terminal("auth", "switch", "--user", "bob");
    expect((await write(action)).kind).toBe("accountChanged");
    expect(sent()).toEqual([]);
  }
});

test("nothing goes to or comes from another base branch than the one on screen", async () => {
  for (const action of [merge(), merge("rebase"), auto, join, update]) {
    await given({ baseRef: "release", ...(action === join && { queue: { entry: null } }) });
    expect(await write(action)).toEqual({ kind: "stale" });
    expect(sent()).toEqual([]);
  }
  for (const action of [
    { kind: "autoMerge", on: false },
    { kind: "queue", on: false },
  ] satisfies PullRequestAction[]) {
    await given({
      baseRef: "release",
      auto: { by: "bob", method: "MERGE" },
      queue: { entry: { position: 1, state: "QUEUED" } },
    });
    expect(await write(action)).toEqual({ kind: "done" });
  }
});

test("a merge that GitHub refuses says why, and one without a clear answer is unknown; neither is sent again", async () => {
  const refused = { message: 'Required status check "build" is expected.' };
  const cases: [Omit<Fault, "on">, object][] = [
    [{ answer: { status: 405, body: refused } }, { kind: "failed", text: refused.message }],
    [{ answer: { status: 409, body: refused } }, { kind: "failed", text: refused.message }],
    [{ answer: { status: 200, body: { merged: false } } }, { kind: "unknown" }],
    [{ answer: { status: 200, raw: "" } }, { kind: "unknown" }],
    [{ answer: { status: 502, body: {} } }, { kind: "unknown" }],
    [{ fault: "saved, then lost" }, { kind: "unknown" }],
    [{ fault: "lost" }, { kind: "unknown" }],
  ];
  for (const [fault, result] of cases) {
    await given({}, { on: PUT, ...fault });
    expect(await write(merge())).toEqual(result as never);
    expect(sent()).toHaveLength(1);
  }
  await given({}, { on: "enqueuePullRequest", fault: "saved, then lost" });
  expect(await write(join)).toEqual({ kind: "unknown" });
  expect(sent()).toHaveLength(1);
});
