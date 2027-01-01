import { afterAll, beforeEach, expect, test } from "bun:test";

import { Pan } from "../src/core/pan.ts";
import type { GitHubResult, PullRequestAction } from "../src/types.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";
import type { Fault, FakePull } from "./fake-gh/state.ts";
import { account, fakeGitHub, pull } from "./fake-github.ts";

const [ada, bob] = [account("ada"), account("bob")];
const HEAD = "a".repeat(40);
const repository = {
  labels: ["bug", "good first issue"],
  branches: ["main", "release/1"],
  teams: ["acme/core"],
};
const github = await fakeGitHub({ accounts: [ada, bob], active: "ada", ids: 0, pulls: [] });
const pan = new Pan({ config: testConfig(tempHome()), drivers: fakeDrivers().drivers });
let from = 0;

async function given(extra: Partial<FakePull> = {}, next?: Fault) {
  await github.change((state) => {
    delete state.next;
    const pulls = [pull(1, { body: "text", ...extra })];
    Object.assign(state, repository, { active: "ada", pulls, ...(next && { next }) });
  });
  from = github.calls().length;
}

beforeEach(async () => given());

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

const read = async (login = "ada") => value(await pan.pullRequest(ref(login)));
const write = async (action: PullRequestAction, login = "ada") =>
  pan.writePullRequest({ pr: ref(login), head: HEAD, action });

const change = (field: "title" | "body" | "base", old: string, to: string): PullRequestAction => ({
  kind: "change",
  field,
  from: old,
  to,
});
const label = (name: string, on: boolean): PullRequestAction => ({ kind: "label", name, on });
const reviewer = (name: string, on: boolean): PullRequestAction => ({ kind: "reviewer", name, on });
const branch = (exists: boolean): PullRequestAction => ({ kind: "headBranch", exists });
const closed = { state: "CLOSED" } as const;

test("a pull request says what the account may change", async () => {
  await given({ labels: ["bug"], requested: ["bob", "acme/core"], deletesHead: true });
  expect(await read()).toMatchObject({
    labels: ["bug"],
    reviewers: ["bob", "acme/core"],
    headRef: "present",
    deletesHead: true,
  });
  const names = async (extra: Partial<FakePull>, login = "ada") => {
    await given(extra);
    const all = Object.entries((await read(login)).can);
    return all.filter(([, may]) => may).map(([name]) => name);
  };
  const everywhere = ["edit", "label", "reviewers"];
  expect(await names({ mergeState: "BEHIND" })).toEqual([
    ...everywhere,
    "draft",
    "close",
    "updateBranch",
    "push",
  ]);
  expect(await names({}, "bob")).toEqual([]);
  expect(await names({ author: "bob" }, "bob")).toEqual(["edit", "draft", "close"]);
  expect(await names(closed)).toEqual([...everywhere, "reopen", "push", "deleteHead"]);
  expect(await names({ state: "MERGED", headNeeded: true })).toEqual([...everywhere, "push"]);
  expect(await names({ state: "MERGED", headDeleted: true })).toEqual([
    ...everywhere,
    "deleteHead",
  ]);
  const fork = { headOwner: "bob" };
  expect(await names(fork)).not.toContain("push");
  expect(await names({ ...fork, maintainersPush: true })).toContain("push");
  expect(await names({ ...fork, maintainersPush: true, ...closed })).not.toContain("deleteHead");
  await given({ headOwner: null });
  expect((await read()).headRef).toBe("gone");
  await given({ headDeleted: true });
  expect((await read()).headRef).toBe("deleted");
});

test("title, description, base, labels, reviewers, draft and state change on GitHub", async () => {
  const actions = [
    change("title", "Pull 1", "Better"),
    change("body", "text", ""),
    change("base", "main", "release/1"),
    label("bug", true),
    label("good first issue", true),
    label("bug", false),
    reviewer("bob", true),
    reviewer("acme/core", true),
    reviewer("bob", false),
    { kind: "draft", draft: true },
    { kind: "open", open: false },
  ] as const;
  for (const action of actions) {
    expect(await write(action)).toEqual({ kind: "done" });
  }
  expect(sent()).toHaveLength(actions.length);
  const shown = await read();
  expect(shown).toMatchObject({
    title: "Better",
    description: { body: "" },
    baseBranch: "release/1",
    labels: ["good first issue"],
    reviewers: ["acme/core"],
    state: "closed",
  });
  expect(await write(reviewer("acme/core", false))).toEqual({ kind: "done" });
  expect(await write({ kind: "open", open: true })).toEqual({ kind: "done" });
  expect(await read()).toMatchObject({ reviewers: [], state: "draft" });
  expect(await write({ kind: "draft", draft: false })).toEqual({ kind: "done" });
  expect((await read()).state).toBe("open");
});

test("a head branch is deleted at the commit on screen, and comes back there", async () => {
  await given(closed);
  expect(await write(branch(false))).toEqual({ kind: "done" });
  expect((await read()).headRef).toBe("deleted");
  expect(await write(branch(true))).toEqual({ kind: "done" });
  expect((await read()).headRef).toBe("present");
  const cases: [Partial<FakePull>, string][] = [
    [{}, "open"],
    [{ ...closed, headOwner: null }, "no longer exists"],
    [{ ...closed, headNeeded: true }, "can't be deleted"],
  ];
  for (const [extra, text] of cases) {
    await given(extra);
    expect(await write(branch(false))).toEqual({
      kind: "failed",
      text: expect.stringContaining(text),
    });
    expect(sent()).toEqual([]);
  }
});

test("nothing overwrites what changed since it was on screen", async () => {
  await given({ title: "Theirs", body: "theirs", baseRef: "release/1", ...closed });
  const stale = [change("title", "Pull 1", "x"), change("body", "text", "x")];
  for (const action of [...stale, change("base", "main", "next")]) {
    expect(await write(action)).toEqual({ kind: "stale" });
  }
  await given({ ...closed, head: "c".repeat(40) });
  expect(await write(branch(false))).toEqual({ kind: "headMoved", head: "c".repeat(40) });
  expect(sent()).toEqual([]);
});

test("after an account switch nothing is sent", async () => {
  await given(closed);
  github.terminal("auth", "switch", "--user", "bob");
  const actions = [
    change("title", "Pull 1", "x"),
    label("bug", true),
    reviewer("bob", true),
    reviewer("bob", false),
    { kind: "draft", draft: true },
    { kind: "open", open: false },
    branch(false),
    branch(true),
  ] as const;
  for (const action of actions) {
    expect((await write(action)).kind).toBe("accountChanged");
  }
  expect(sent()).toEqual([]);
});

test("a refusal is told, and a lost answer is unknown; neither is sent again", async () => {
  const errors = [{ type: "UNPROCESSABLE", message: "not that one" }];
  const refused = { answer: { status: 200, body: { data: null, errors } } };
  const cases = [
    ["closePullRequest", { kind: "open", open: false }, {}],
    ["updatePullRequest", change("base", "main", "x"), {}],
    ["updateRefs", branch(false), closed],
  ] as const;
  for (const [on, action, extra] of cases) {
    await given(extra, { on, ...refused });
    expect(await write(action)).toEqual({ kind: "failed", text: "not that one" });
    expect(sent()).toEqual([on]);
    for (const fault of ["lost", "saved, then lost"] as const) {
      await given(extra, { on, fault });
      expect(await write(action)).toEqual({ kind: "unknown" });
      expect(sent()).toEqual([on]);
    }
  }
  const on = "DELETE acme/app/pulls/1/requested_reviewers";
  await given({}, { on, answer: { status: 200, raw: "" } });
  expect(await write({ kind: "reviewer", name: "bob", on: false })).toEqual({ kind: "unknown" });
  await given({}, { on: "Label", fault: "lost" });
  expect(await write(label("bug", true))).toMatchObject({ kind: "unreachable" });
  await given();
  expect(await write(label("nope", true))).toEqual({ kind: "failed", text: "no label nope" });
  expect(sent()).toEqual([]);
});

test("bases, labels and reviewers can be searched", async () => {
  const { number: _, ...repo } = ref();
  const find = async (field: "base" | "label" | "reviewer", search = "") =>
    value(await pan.pullRequestChoices({ repo, field, search }));
  expect(await find("base")).toEqual(["main", "release/1"]);
  expect(await find("base", "rel")).toEqual(["release/1"]);
  expect(await find("label", "good")).toEqual(["good first issue"]);
  expect(await find("reviewer")).toEqual(["ada", "bob", "acme/core"]);
  const errors = [{ type: "INSUFFICIENT_SCOPES", message: "needs read:org" }];
  await given({}, { on: "ChoicesTeams", answer: { status: 200, body: { data: null, errors } } });
  expect(await find("reviewer")).toEqual(["ada", "bob"]);
  await given({}, { on: "ChoicesTeams", fault: "lost" });
  expect(await pan.pullRequestChoices({ repo, field: "reviewer", search: "" })).toMatchObject({
    kind: "unreachable",
  });
});
