import { afterAll, beforeEach, expect, setSystemTime, test } from "bun:test";

import { connect } from "../src/client/client.ts";
import { Pan } from "../src/core/pan.ts";
import { serve } from "../src/server/server.ts";
import type { GitHubResult, PullRequestAction } from "../src/types.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";
import type { Fault, FakePull, FakeReview } from "./fake-gh/state.ts";
import { account, fakeGitHub, pull } from "./fake-github.ts";

const [ada, bob] = [account("ada"), account("bob")];
const github = await fakeGitHub({ accounts: [ada, bob], active: "ada", ids: 0, pulls: [] });
const NOW = Date.parse("2026-12-31T12:00:00Z");
const MINUTE = 60_000;
const [first, second, third] = ["a", "c", "d"].map((c) => c.repeat(40)) as [string, string, string];
const at = (minute: number) => `2026-12-31T10:${String(minute).padStart(2, "0")}:00Z`;

const open = (home = tempHome()) =>
  new Pan({ config: testConfig(home), drivers: fakeDrivers().drivers });
let home = tempHome();
let pan = open(home);

/** The pull request as GitHub has it from now on. */
async function given(extra: Partial<FakePull> = {}, next?: Fault) {
  await github.change((state) => {
    delete state.next;
    const usual = { author: "bob", requested: ["ada"], unread: ["ada"], updatedAt: at(0) };
    const pulls = [pull(1, { ...usual, ...extra })];
    Object.assign(state, { active: "ada", pulls, ...(next && { next }) });
  });
}

beforeEach(async () => {
  await pan.dispose();
  home = tempHome();
  pan = open(home);
  setSystemTime(NOW);
  await given();
});

afterAll(async () => {
  setSystemTime();
  await pan.dispose();
  await github.close();
});

const ref = (login = "ada") => ({ login, owner: "acme", repo: "app", number: 1 });

function value<T>(result: GitHubResult<T>): T {
  if (result.kind !== "ok") throw new Error(JSON.stringify(result));
  return result.value;
}

const later = () => setSystemTime(Date.now() + MINUTE);
const asked = () => github.calls().filter(({ stdin }) => stdin.includes("query News")).length;

/** What a client that asks a minute later is told of the pull request. */
async function told(login = "ada") {
  later();
  const [item] = value(await pan.pullRequestNews(login));
  return item && { unread: item.unread, pushed: item.pushed };
}

/** As a client does with the page it shows. */
async function look() {
  const { pr, head, updatedAt } = value(await pan.pullRequest(ref()));
  await pan.seePullRequest({ pr, head, updatedAt });
}

const review = (extra: Partial<FakeReview> = {}): FakeReview => ({
  id: "R1",
  author: "ada",
  body: "",
  state: "APPROVED",
  commit: first,
  ...extra,
});

test("news are the open pull requests the account has to do with, the last updated first", async () => {
  await github.change((state) => {
    const mine = { author: "ada", updatedAt: at(5), checks: [{ conclusion: "FAILURE" }] };
    state.pulls = [
      pull(1, { author: "bob", requested: ["ada"], unread: ["ada"], updatedAt: at(1) }),
      pull(2, mine),
      pull(3, { author: "bob", reviews: [review({ commit: second })], updatedAt: at(3) }),
      pull(4, { author: "bob" }),
      pull(5, { author: "ada", state: "CLOSED" }),
      pull(6, { author: "bob", requested: ["ada"], reviews: [review({ state: "PENDING" })] }),
    ];
  });
  const quiet = { unread: false, pushed: false, reviewed: false };
  expect(value(await pan.pullRequestNews("ada"))).toMatchObject([
    { ...quiet, pr: { ...ref(), number: 2 }, checks: "failing", head: first },
    { ...quiet, pr: { number: 3 }, reviewed: true, pushed: true },
    { ...quiet, pr: { number: 1 }, unread: true },
    { ...quiet, pr: { number: 6 } },
  ]);
});

test("however many clients ask, GitHub is asked once a minute for each account", async () => {
  const server = serve(pan, 0, { token: "host" });
  const url = `ws://127.0.0.1:${server.port}/ws`;
  const clients = await Promise.all([1, 2].map(async () => connect({ url, token: "host" })));
  const before = asked();
  try {
    const both = await Promise.all(clients.map(async (c) => c.pullRequestNews("ada")));
    expect(both[0]).toEqual(both[1] as never);
    setSystemTime(Date.now() + MINUTE - 1);
    await pan.pullRequestNews("ada");
    expect(asked()).toBe(before + 1);
    expect(value(await pan.pullRequestNews("bob"))[0]).toMatchObject({ pr: { login: "bob" } });
    expect(asked()).toBe(before + 2);
    setSystemTime(Date.now() + 1);
    await pan.pullRequestNews("ada");
    expect(asked()).toBe(before + 3);
    setSystemTime(NOW - 60 * MINUTE);
    await pan.pullRequestNews("ada");
    expect(asked()).toBe(before + 4);
  } finally {
    for (const client of clients) client.close();
    await server.stop(true);
  }
});

test("after a rate limit GitHub is left alone until it ends, and after no answer it is asked again", async () => {
  const answer = { status: 403, headers: { "Retry-After": "600" }, body: { message: "slow down" } };
  await given({}, { on: "News", answer });
  const until = new Date(NOW + 10 * MINUTE).toISOString();
  expect(await pan.pullRequestNews("ada")).toMatchObject({ kind: "rateLimited" });
  const before = asked();
  setSystemTime(Date.parse(until) - MINUTE);
  expect(await pan.pullRequestNews("ada")).toMatchObject({ kind: "rateLimited" });
  expect(asked()).toBe(before);
  setSystemTime(Date.parse(until) + MINUTE);
  expect((await pan.pullRequestNews("ada")).kind).toBe("ok");
  later();
  await given({}, { on: "News", fault: "lost" });
  expect((await pan.pullRequestNews("ada")).kind).toBe("unreachable");
  expect((await pan.pullRequestNews("ada")).kind).toBe("ok");
});

test("what was seen stays seen, also after a restart, until something newer happens", async () => {
  expect(await told()).toEqual({ unread: true, pushed: false });
  const from = github.calls().length;
  await look();
  expect(value(await pan.pullRequestNews("ada"))[0]).toMatchObject({ unread: false });
  await pan.dispose();
  pan = open(home);
  expect(await told()).toEqual({ unread: false, pushed: false });
  expect(github.writes(from)).toEqual([]);

  await given({ updatedAt: at(1) });
  expect(await told()).toEqual({ unread: true, pushed: false });
  await look();
  setSystemTime(Date.now() + 89 * 24 * 60 * MINUTE);
  expect(await told()).toEqual({ unread: false, pushed: false });
  setSystemTime(Date.now() + 2 * 24 * 60 * MINUTE);
  expect(await told()).toEqual({ unread: true, pushed: false });
  await look();
  await given({ updatedAt: at(2), unread: [], head: second });
  expect(await told()).toEqual({ unread: false, pushed: true });
  expect(value(await pan.pullRequestNews("bob"))[0]).toMatchObject({ unread: false });
});

test("what happens after the page was loaded is news", async () => {
  const { pr, head, updatedAt } = value(await pan.pullRequest(ref()));
  await given({ updatedAt: at(1), head: second });
  await pan.seePullRequest({ pr, head, updatedAt });
  expect(await told()).toEqual({ unread: true, pushed: true });
});

test("seeing never goes backwards", async () => {
  const see = async (minute: number, head: string) =>
    pan.seePullRequest({ pr: ref(), head, updatedAt: at(minute) });
  await given({ updatedAt: at(5), head: second });
  await see(5, second);
  await see(3, first);
  expect(await told()).toEqual({ unread: false, pushed: false });
  // GitHub counts in seconds: a push can come in the same one as what was seen before.
  await see(5, first);
  expect(await told()).toEqual({ unread: false, pushed: false });
  await given({ updatedAt: at(5), head: third });
  await see(5, third);
  expect(await told()).toEqual({ unread: false, pushed: false });
  await expect(pan.seePullRequest({ pr: ref(), head: "main", updatedAt: at(9) })).rejects.toThrow();
  await expect(pan.seePullRequest({ pr: ref(), head: first, updatedAt: "" })).rejects.toThrow();
  const nobody = { pr: ref(""), head: first, updatedAt: at(9) };
  await expect(pan.seePullRequest(nobody)).rejects.toThrow("no GitHub account");
});

test("the user's own writes and pushes in Pan are no news once the client has read them back", async () => {
  await look();
  await pan.pullRequestNews("ada");
  const own: [PullRequestAction, Partial<FakePull>][] = [
    [{ kind: "conversation", body: "x" }, {}],
    [{ kind: "submit", review: null, verdict: "approve", body: "" }, { reviews: [review()] }],
    [{ kind: "updateBranch", method: "merge", base: "main" }, { head: second }],
  ];
  for (const [i, [action, after]] of own.entries()) {
    expect(await pan.writePullRequest({ pr: ref(), head: first, action })).toEqual({
      kind: "done",
    });
    await given({ updatedAt: at(10 + i), ...after });
    await look();
    // The answer the host still has is from before the write.
    expect(value(await pan.pullRequestNews("ada"))[0]).toMatchObject({
      unread: false,
      pushed: false,
    });
    expect(await told()).toEqual({ unread: false, pushed: false });
    await given({ updatedAt: at(10 + i) });
  }
});

test("a review on GitHub counts as having seen its commit", async () => {
  await look();
  await given({ updatedAt: at(1), unread: [], head: second });
  expect(await told()).toEqual({ unread: false, pushed: true });
  await given({
    updatedAt: at(2),
    unread: [],
    head: second,
    reviews: [review({ commit: second })],
  });
  expect(await told()).toEqual({ unread: false, pushed: false });
});

test("a review that isn't submitted yet doesn't hide the last one that is", async () => {
  const draft = review({ id: "R2", state: "PENDING", commit: second });
  await given({ unread: [], head: second, reviews: [review(), draft] });
  expect(value(await pan.pullRequestNews("ada"))).toMatchObject([{ reviewed: true, pushed: true }]);
  later();
  await given({ unread: [], head: second, reviews: [review({ commit: second }), draft] });
  expect(value(await pan.pullRequestNews("ada"))).toMatchObject([
    { reviewed: true, pushed: false },
  ]);
});

test("a pull request whose reviews GitHub doesn't tell counts as not reviewed", async () => {
  for (const lastSubmitted of [null, { nodes: null }, { nodes: [null] }]) {
    await given({ unread: [], head: second, reviews: [review()], lastSubmitted });
    later();
    const news = value(await pan.pullRequestNews("ada"));
    expect(news).toMatchObject([{ reviewed: false, pushed: false }]);
  }
});

test("each account has its own", async () => {
  await given({ requested: ["ada", "bob"], unread: ["ada", "bob"], author: "eve" });
  await look();
  expect(await told("ada")).toMatchObject({ unread: false });
  expect(await told("bob")).toMatchObject({ unread: true });
});
