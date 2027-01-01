import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";

import { Pan } from "../src/core/pan.ts";
import type { GitHubResult, LineAnchor, PanEvent } from "../src/types.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";
import { account, fakeGitHub, pull } from "./fake-github.ts";

const [ada, bob] = [account("ada"), account("bob")];
const initial = () => ({ accounts: [ada, bob], active: "ada", ids: 0, pulls: [pull(1)] });
const github = await fakeGitHub(initial());
const pan = new Pan({ config: testConfig(tempHome()), drivers: fakeDrivers().drivers });
const events: PanEvent[] = [];
pan.subscribe((event) => event.type === "github" && events.push(event));

const ref = (login: string, number = 1) => ({ login, owner: "acme", repo: "app", number });

function value<T>(result: GitHubResult<T>): T {
  if (result.kind !== "ok") throw new Error(JSON.stringify(result));
  return result.value;
}

let after = () => {};
afterEach(() => {
  after();
  after = () => {};
});

beforeEach(async () => {
  await github.change((state) =>
    Object.assign(state, { next: undefined, status: undefined, authMs: undefined }, initial()),
  );
  await pan.githubAccounts();
  events.length = 0;
});

afterAll(async () => {
  await pan.dispose();
  await github.close();
});

test("switching the account changes the list, the permissions and what gh reports", async () => {
  await github.change((state) => {
    state.pulls = [
      pull(1, { author: "ada", requested: ["bob"] }),
      pull(2, { author: "bob", assigned: ["ada"], permissions: { ada: "READ", bob: "ADMIN" } }),
      pull(3, { author: "bob", permissions: { bob: "ADMIN" } }),
      pull(4, { author: "ada", state: "MERGED" }),
    ];
  });
  const lists = async (login: string) => {
    const read = async (list: "reviewRequested" | "assigned" | "created") =>
      value(await pan.pullRequests({ login, list })).items.map((item) => item.pr.number);
    return [await read("reviewRequested"), await read("assigned"), await read("created")];
  };
  expect(await lists("ada")).toEqual([[], [2], [1]]);
  expect(value(await pan.pullRequest(ref("ada"))).verdicts).toEqual(["comment"]);
  expect(await pan.pullRequest(ref("ada", 3))).toEqual({ kind: "notFound" });

  const accounts = await pan.switchGitHub("bob");

  expect(accounts.accounts).toEqual([
    { login: "ada", active: false, state: "ready" },
    { login: "bob", active: true, state: "ready" },
  ]);
  const status = JSON.parse(github.terminal("auth", "status", "--json", "hosts"));
  expect(status.hosts["github.com"]).toMatchObject([{ active: false }, { active: true }]);
  expect(events).toEqual([{ type: "github", accounts }]);
  expect(await lists("bob")).toEqual([[1], [], [2, 3]]);
  const { verdicts } = value(await pan.pullRequest(ref("bob")));
  expect(verdicts).toEqual(["approve", "requestChanges", "comment"]);
});

test("a switch in a terminal reaches clients once, when accounts are next read", async () => {
  github.terminal("auth", "switch", "--user", "bob");
  await pan.githubAccounts();
  await pan.githubAccounts();
  expect(events).toMatchObject([
    { type: "github", accounts: { accounts: [{ active: false }, { login: "bob", active: true }] } },
  ]);
});

test("reading lists and pull requests never changes the account", async () => {
  await pan.pullRequests({ login: "bob", list: "created" });
  await pan.pullRequest(ref("bob"));
  await pan.pullRequestDiscussion(ref("bob"));
  expect((await github.state()).active).toBe("ada");
  expect(events).toEqual([]);
});

test("accounts say whether they are signed out or only unreachable", async () => {
  const rejected = "non-200 OK status code: 401 Unauthorized body: Bad credentials";
  const offline = 'Get "https://api.github.com/": dial tcp: connection refused';
  await github.change((state) => {
    state.accounts = [
      { ...ada, state: "error", error: offline },
      { ...bob, state: "error", error: rejected },
      { ...account("cyd"), state: "timeout" },
      { ...account("dee"), state: "refresh_expired" },
    ];
  });
  const { accounts } = await pan.githubAccounts();
  const states = accounts.map(({ login, state }) => [login, state]);
  expect(states).toEqual([
    ["ada", "unreachable"],
    ["bob", "signedOut"],
    ["cyd", "unreachable"],
    ["dee", "signedOut"],
  ]);
  for (const login of ["bob", "dee"]) {
    expect(await pan.pullRequest(ref(login))).toEqual({ kind: "signedOut", login });
  }
});

test("a token in the host's environment is reported, and doesn't stand in for an account", async () => {
  process.env["GH_TOKEN"] = bob.token;
  try {
    expect((await pan.githubAccounts()).envToken).toBe(true);
    expect((await pan.switchGitHub("bob")).accounts[1]?.active).toBe(true);
    expect(value(await pan.pullRequest(ref("ada"))).verdicts).toEqual(["comment"]);
  } finally {
    delete process.env["GH_TOKEN"];
  }
  expect((await pan.githubAccounts()).envToken).toBe(false);
});

test("a gh that is too old says which version is needed", async () => {
  await github.change((state) => {
    state.status = "old";
  });
  await expect(pan.githubAccounts()).rejects.toThrow("gh 2.81.0 or later");
});

/** Makes what waits for thirty seconds wait for a tenth of one. */
function impatient() {
  const real = globalThis.setTimeout;
  return spyOn(globalThis, "setTimeout").mockImplementation(((
    work: () => void,
    ms: number,
    ...args: []
  ) => real(work, ms === 30_000 ? 100 : ms, ...args)) as typeof setTimeout);
}

test("a gh that takes too long is not waited for, not stopped while it may be saving a sign-in, and not started again", async () => {
  await github.change((state) => {
    state.authMs = 1000;
    state.active = "bob";
  });
  const timers = impatient();
  after = () => timers.mockRestore();
  for (let i = 0; i < 3; i += 1) {
    expect(await pan.pullRequest(ref("ada"))).toMatchObject({ kind: "unreachable" });
  }
  await expect(pan.switchGitHub("ada")).rejects.toThrow("no answer from gh");
  expect(await pan.githubAccounts()).toMatchObject({
    installed: true,
    accounts: [
      { login: "ada", active: false, state: "unreachable" },
      { login: "bob", active: true, state: "unreachable" },
    ],
  });
  const fresh = new Pan({ config: testConfig(tempHome()), drivers: fakeDrivers().drivers });
  try {
    const { accounts } = await fresh.githubAccounts();
    expect(accounts).toEqual([{ login: "bob", active: true, state: "unreachable" }]);
  } finally {
    await fresh.dispose();
  }
  await Bun.sleep(1500);
  expect(github.finished().toSorted()).toEqual(["status", "switch", "token"]);
});

test("after a switch the accounts are asked for anew, whatever was asked before it", async () => {
  await github.change((state) => {
    state.authMs = 1500;
  });
  const before = pan.githubAccounts();
  await Bun.sleep(500);
  await github.change((state) => {
    delete state.authMs;
  });
  const { accounts } = await pan.switchGitHub("bob");
  const nowBob = { accounts: [{ active: false }, { login: "bob", active: true }] };
  expect(accounts).toMatchObject(nowBob.accounts);
  expect(await before).toMatchObject(nowBob);
  expect(events).toMatchObject([{ type: "github", accounts: nowBob }]);
});

test("no account is no account to switch to", async () => {
  const from = github.calls().length;
  await expect(pan.switchGitHub("")).rejects.toThrow("no GitHub account");
  expect(github.calls().slice(from)).toEqual([]);
});

test("without a login nothing is asked, though gh would give the active account's token", async () => {
  const from = github.calls().length;
  expect(await pan.pullRequest(ref(""))).toMatchObject({ kind: "failed" });
  const source = { kind: "pr", pr: ref("") } as const;
  await expect(pan.review(source)).rejects.toThrow("no GitHub account");
  expect(github.calls().slice(from)).toEqual([]);
});

test("a host without gh says so", async () => {
  const before = process.env["PATH"];
  process.env["PATH"] = "/usr/bin:/bin";
  try {
    expect(await pan.githubAccounts()).toMatchObject({ installed: false, accounts: [] });
    expect(await pan.pullRequest(ref("ada"))).toMatchObject({ kind: "failed" });
  } finally {
    process.env["PATH"] = before;
  }
});

test("a pull request has every page of its commits, issues, checks and timeline", async () => {
  const oid = (i: number) => i.toString(16).padStart(40, "0");
  await github.change((state) => {
    state.pulls = [
      pull(1, {
        commits: Array.from({ length: 101 }, (_, i) => ({
          oid: oid(i),
          subject: `commit ${i}`,
          parent: null,
        })),
        issues: Array.from({ length: 101 }, (_, i) => i + 1),
        comments: Array.from({ length: 120 }, (_, i) => ({
          id: `c${i}`,
          author: "bob",
          body: `${i}`,
        })),
        checks: Array.from({ length: 230 }, (_, i) => ({
          __typename: "CheckRun",
          name: `check ${i}`,
          status: "COMPLETED",
          conclusion: i === 229 ? "FAILURE" : "SUCCESS",
          detailsUrl: null,
          isRequired: i === 0,
        })),
      }),
    ];
  });
  const page = value(await pan.pullRequest(ref("ada")));
  expect(page.commits.at(-1)).toEqual({ id: oid(100), subject: "commit 100" });
  expect(page.issues.map(({ number }) => number).at(-1)).toBe(101);
  expect(page.timeline).toHaveLength(221);
  expect(page.checkList).toHaveLength(230);
  expect(page.checkList.at(-1)).toMatchObject({ state: "failing", required: false });
  expect(page.checks).toBe("failing");
});

test("the timeline tells reviews, comments and events apart, from a fork that is gone", async () => {
  await github.change((state) => {
    state.pulls = [
      pull(1, {
        author: "bob",
        headOwner: null,
        mergeState: "DIRTY",
        comments: [
          {
            id: "c1",
            author: null,
            body: "hi",
            edited: true,
            reactions: { ROCKET: ["ada", "bob"] },
          },
        ],
        reviews: [
          { id: "r1", author: "ada", body: "no", state: "CHANGES_REQUESTED", commit: null },
          { id: "r2", author: "ada", body: "draft", state: "PENDING", commit: null },
        ],
        checks: [
          {
            __typename: "StatusContext",
            context: "ci",
            state: "PENDING",
            targetUrl: "https://ci",
            isRequired: true,
          },
          {
            __typename: "CheckRun",
            name: "lint",
            status: "IN_PROGRESS",
            conclusion: null,
            detailsUrl: null,
            isRequired: false,
          },
          {
            __typename: "CheckRun",
            name: "docs",
            status: "COMPLETED",
            conclusion: "SKIPPED",
            detailsUrl: null,
            isRequired: false,
          },
        ],
        events: [
          {
            __typename: "HeadRefDeletedEvent",
            createdAt: "2026-12-31T11:00:00Z",
            actor: { login: "bob" },
          },
          {
            __typename: "HeadRefForcePushedEvent",
            createdAt: "x",
            actor: null,
            beforeCommit: null,
            afterCommit: null,
          },
          { __typename: "SomethingNewEvent" },
        ],
      }),
    ];
  });
  const page = value(await pan.pullRequest(ref("ada")));
  expect(page).toMatchObject({ headBranch: "ghost:feat/one", merge: "conflicts", state: "open" });
  expect(page.checkList.map(({ name, state }) => [name, state])).toEqual([
    ["ci", "pending"],
    ["lint", "pending"],
    ["docs", "skipped"],
  ]);
  expect(page.timeline).toMatchObject([
    {
      kind: "comment",
      comment: {
        ref: { type: "conversation", id: "c1" },
        author: "ghost",
        edited: true,
        canEdit: false,
        reactions: [{ reaction: "ROCKET", count: 2, mine: true }],
      },
    },
    { kind: "review", state: "changesRequested", head: null, comment: { canEdit: true } },
    { kind: "other", by: "bob", text: "deleted the branch" },
    { kind: "other", by: "ghost", text: "force-pushed" },
  ]);
});

test("a locked pull request takes comments only from accounts that can write", async () => {
  await github.change((state) => {
    state.pulls = [pull(1, { author: "cyd", locked: true })];
  });
  expect(value(await pan.pullRequest(ref("ada"))).verdicts).toHaveLength(3);
  expect(value(await pan.pullRequest(ref("bob")))).toMatchObject({
    canComment: false,
    verdicts: [],
  });
});

test("a discussion has every page of threads, their comments and viewed files", async () => {
  const comment = (id: string) => ({ id, author: "ada", body: id });
  await github.change((state) => {
    state.pulls = [
      pull(1, {
        threads: Array.from({ length: 60 }, (_, i) => ({
          id: `t${i}`,
          path: "a.txt",
          line: i + 1,
          side: "RIGHT",
          comments: Array.from({ length: i === 59 ? 130 : 1 }, (__, j) => comment(`${i}.${j}`)),
        })),
        files: Array.from({ length: 150 }, (_, i) => `f${i}`),
        viewed: { ada: { f0: "VIEWED", f149: "DISMISSED" } },
      }),
    ];
  });
  const talk = value(await pan.pullRequestDiscussion(ref("ada")));
  expect(talk.threads).toHaveLength(60);
  expect(
    talk.threads
      .at(-1)
      ?.comments.map((c) => c.body)
      .at(-1),
  ).toBe("59.129");
  expect(talk.viewed).toEqual({ f0: "viewed", f149: "changed" });
});

test("threads keep their place in the diff, or say that they have none", async () => {
  const comments = [{ id: "c", author: "bob", body: "why?" }];
  const at = { path: "a.txt", comments };
  await github.change((state) => {
    state.pulls = [
      pull(1, {
        threads: [
          { id: "one", line: 5, side: "RIGHT", ...at },
          { id: "range", line: 5, startLine: 2, startSide: "LEFT", side: "LEFT", ...at },
          { id: "across", line: 5, startLine: 2, startSide: "LEFT", side: "RIGHT", ...at },
          { id: "missing", line: null, side: "RIGHT", ...at },
          { id: "outdated", line: 5, side: "RIGHT", outdated: true, resolved: true, ...at },
          { id: "file", line: 1, side: "RIGHT", file: true, ...at },
        ],
      }),
    ];
  });
  const { threads } = value(await pan.pullRequestDiscussion(ref("ada")));
  const place = (side: LineAnchor["side"], startLine: number, line: number) => ({
    path: "a.txt",
    side,
    startLine,
    line,
  });
  expect(threads.map((t) => [t.id, t.target, t.outdated, t.resolved, t.anchor])).toEqual([
    ["one", "lines", false, false, place("new", 5, 5)],
    ["range", "lines", false, false, place("old", 2, 5)],
    ["across", "lines", false, false, place("new", 5, 5)],
    ["missing", "lines", false, false, null],
    ["outdated", "lines", true, true, null],
    ["file", "file", false, false, null],
  ]);
});

test("the account's pending review is shown to that account alone", async () => {
  const comments = [{ id: "c", author: "ada", body: "draft", pending: true }];
  await github.change((state) => {
    state.pulls = [
      pull(1, {
        reviews: [{ id: "r", author: "ada", body: "so far", state: "PENDING", commit: "c0" }],
        threads: [{ id: "t", path: "a.txt", line: 1, side: "RIGHT", comments }],
      }),
    ];
  });
  const mine = value(await pan.pullRequestDiscussion(ref("ada")));
  expect(mine.pending).toEqual({ id: "r", body: "so far", comments: 1, head: "c0" });
  expect(mine.threads[0]?.comments[0]?.pending).toBe(true);
  expect(value(await pan.pullRequestDiscussion(ref("bob")))).toMatchObject({
    pending: null,
    threads: [],
  });
});

test("a search goes on from its last page", async () => {
  await github.change((state) => {
    state.pulls = Array.from({ length: 70 }, (_, i) => pull(i + 1));
  });
  const first = value(await pan.pullRequests({ login: "ada", search: "repo:acme/app" }));
  expect([first.items.length, first.total]).toEqual([50, 70]);
  const after = first.next ?? "";
  const rest = value(await pan.pullRequests({ login: "ada", search: "repo:acme/app", after }));
  expect([rest.items.length, rest.items.at(-1)?.pr.number, rest.next]).toEqual([20, 70, null]);
});

test("a search takes GitHub's operators, or nothing, and lists pull requests only", async () => {
  await github.change((state) => {
    state.pulls = ["ada", "bob", "cyd"].map((author, i) => pull(i + 1, { author }));
  });
  const found = async (search: string) =>
    value(await pan.pullRequests({ login: "ada", search })).items.map((item) => item.author);
  expect(await found("author:ada OR author:cyd sort:updated")).toEqual(["ada", "cyd"]);
  expect(await found("  ")).toEqual(["ada", "bob", "cyd"]);
  const pageInfo = { hasNextPage: false, endCursor: null };
  const search = { issueCount: 2, pageInfo, nodes: [{}, null] };
  await github.change((state) => {
    state.next = { on: "PullRequests", answer: { status: 200, body: { data: { search } } } };
  });
  expect(await found("is:issue")).toEqual([]);
});

test("rate limits say until when, and other failures what GitHub said", async () => {
  const answers = [
    [
      {
        status: 403,
        headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1893456000" },
        body: { message: "API rate limit exceeded" },
      },
      { kind: "rateLimited", until: "2030-01-01T00:00:00.000Z" },
    ],
    [
      {
        status: 200,
        body: { errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] },
      },
      { kind: "rateLimited" },
    ],
    [
      { status: 403, body: { message: "Resource protected by organization SAML enforcement." } },
      { kind: "failed", text: "Resource protected by organization SAML enforcement." },
    ],
    [{ status: 502, body: { message: "Bad gateway" } }, { kind: "unreachable" }],
    [
      { status: 401, raw: "<html>" },
      { kind: "signedOut", login: "ada" },
    ],
    [{ status: 403, raw: "<html>" }, { kind: "failed" }],
    [{ status: 429, headers: { "retry-after": "30" }, raw: "" }, { kind: "rateLimited" }],
    [{ status: 200, raw: "<html>" }, { kind: "unreachable" }],
    [{ status: 200, raw: "" }, { kind: "unreachable" }],
    [
      { status: 429, headers: { "retry-after": "30" }, body: { message: "slow down" } },
      { kind: "rateLimited" },
    ],
  ] as const;
  for (const [answer, says] of answers) {
    await github.change((state) => {
      state.next = { on: "PullRequest", answer };
    });
    expect(await pan.pullRequest(ref("ada"))).toMatchObject(says);
  }
});

test("a read fails as a whole when one of its pages does, or when no answer arrives", async () => {
  await github.change((state) => {
    const comments = Array.from({ length: 60 }, (_, i) => ({
      id: `${i}`,
      author: "bob",
      body: "",
    }));
    const thread = { id: "t", path: "a.txt", line: 1, side: "RIGHT" as const, comments };
    const files = Array.from({ length: 101 }, (_, i) => `f${i}`);
    state.pulls = [pull(1, { threads: [thread], files, issues: files.map((_, i) => i) })];
  });
  const lost = { kind: "unreachable" };
  for (const on of ["PullRequest", "More_issues"]) {
    await github.change((state) => Object.assign(state, { next: { on, fault: "lost" } }));
    expect(await pan.pullRequest(ref("ada"))).toMatchObject(lost);
  }
  const { data } = JSON.parse(github.answer("PullRequest", ref("ada")));
  const timeout = { message: "Something went wrong while executing your query." };
  const answer = { status: 200, body: { data, errors: [timeout] } };
  await github.change((state) => Object.assign(state, { next: { on: "PullRequest", answer } }));
  expect(await pan.pullRequest(ref("ada"))).toEqual({ kind: "failed", text: timeout.message });
  const hidden = { ...answer, body: { data, errors: [{ type: "FORBIDDEN", message: "no" }] } };
  await github.change((state) =>
    Object.assign(state, { next: { on: "PullRequest", answer: hidden } }),
  );
  expect((await pan.pullRequest(ref("ada"))).kind).toBe("ok");
  for (const on of ["Discussion", "More_files", "More_comments"]) {
    await github.change((state) => Object.assign(state, { next: { on, fault: "lost" } }));
    expect(await pan.pullRequestDiscussion(ref("ada"))).toMatchObject(lost);
  }
});

test("names that would leave GitHub's addresses are refused without a call", async () => {
  const before = github.calls().length;
  for (const repo of ["..", "a/b", "", "a?b"]) {
    expect(await pan.pullRequest({ ...ref("ada"), repo })).toMatchObject({ kind: "failed" });
  }
  expect(github.calls()).toHaveLength(before);
});
