import { afterAll, beforeEach, expect, test } from "bun:test";

import { Pan } from "../src/core/pan.ts";
import type { CommentTarget, PullRequestAction, PullRequestDiscussion } from "../src/types.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";
import type { FakePull } from "./fake-gh/state.ts";
import { account, fakeGitHub, pull } from "./fake-github.ts";

const [ada, bob] = [account("ada"), account("bob")];
const HEAD = "a".repeat(40);
const PUSHED = "c".repeat(40);
const comments = [{ id: "c1", author: "ada", body: "first" }];
const initial = () => ({
  accounts: [ada, bob],
  active: "ada",
  ids: 100,
  pulls: [
    pull(1, {
      author: "bob",
      comments: [{ id: "i1", author: "ada", body: "hello" }],
      threads: [{ id: "t1", path: "a.txt", line: 1, side: "RIGHT" as const, comments }],
      reviews: [
        { id: "r1", author: "ada", body: "looked", state: "COMMENTED" as const, commit: HEAD },
      ],
    }),
  ],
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
const write = async (action: PullRequestAction, login = "ada", head = HEAD) =>
  pan.writePullRequest({ pr: ref(login), head, action });
const sent = () => github.writes(from);
const line: CommentTarget = { path: "a.txt", side: "old", startLine: 3, line: 3 };
const note = (on: CommentTarget, pending = true): PullRequestAction => ({
  kind: "comment",
  on,
  body: "why?",
  pending,
});
const approve = (review: string | null = null): PullRequestAction => ({
  kind: "submit",
  review,
  verdict: "approve",
  body: "fine",
});

async function talk(login = "ada"): Promise<PullRequestDiscussion> {
  const result = await pan.pullRequestDiscussion(ref(login));
  if (result.kind !== "ok") throw new Error(result.kind);
  return result.value;
}

async function fakePull(): Promise<FakePull> {
  const [found] = (await github.state()).pulls;
  if (!found) throw new Error("no pull request");
  return found;
}

test("a review collects comments on lines, ranges, files and threads, and is published once", async () => {
  const range: CommentTarget = { path: "a.txt", side: "new", startLine: 2, line: 4 };
  for (const on of [line, range, { path: "b.txt" }, { thread: "t1" }]) {
    expect(await write(note(on))).toEqual({ kind: "done" });
  }
  const { threads, pending } = await talk();
  expect(threads.map((t) => [t.target, t.path, t.anchor, t.comments.at(-1)?.pending])).toEqual([
    ["lines", "a.txt", { path: "a.txt", side: "new", startLine: 1, line: 1 }, true],
    ["lines", "a.txt", line, true],
    ["lines", "a.txt", range, true],
    ["file", "b.txt", null, true],
  ]);
  expect(pending).toMatchObject({ comments: 4, head: HEAD });
  expect((await talk("bob")).threads).toHaveLength(1);
  expect(sent().filter((name) => name === "addPullRequestReview")).toHaveLength(1);

  expect(await write(approve(pending?.id))).toEqual({ kind: "done" });

  const published = await talk("bob");
  expect([published.threads.length, (await talk()).pending]).toEqual([4, null]);
  expect((await fakePull()).reviews.at(-1)).toMatchObject({
    author: "ada",
    state: "APPROVED",
    body: "fine",
  });
});

test("a review without comments is submitted for the commit the user saw", async () => {
  expect(await write(approve())).toEqual({ kind: "done" });
  expect((await fakePull()).reviews.at(-1)).toMatchObject({ state: "APPROVED", commit: HEAD });
  expect(sent()).toEqual(["addPullRequestReview"]);
});

test("comments and replies outside a review are published at once", async () => {
  const range: CommentTarget = { path: "a.txt", side: "new", startLine: 2, line: 4 };
  for (const on of [line, range, { path: "b.txt" }, { thread: "t1" }]) {
    expect(await write(note(on, false))).toEqual({ kind: "done" });
  }
  expect(await write({ kind: "conversation", body: "thanks" })).toEqual({ kind: "done" });
  const { threads } = await talk("bob");
  expect(threads.map((t) => [t.path, t.anchor, t.comments.length])).toEqual([
    ["a.txt", { path: "a.txt", side: "new", startLine: 1, line: 1 }, 2],
    ["a.txt", line, 1],
    ["a.txt", range, 1],
    ["b.txt", null, 1],
  ]);
  expect((await fakePull()).comments.at(-1)?.body).toBe("thanks");
});

test("a comment can't be published on its own while a review is pending", async () => {
  await write(note(line));
  from = github.calls().length;
  for (const on of [line, { thread: "t1" }]) {
    const result = await write(note(on, false));
    expect(result).toMatchObject({
      kind: "failed",
      text: expect.stringContaining("pending review"),
    });
  }
  expect(sent()).toEqual([]);
});

test("only the review on screen is submitted or discarded", async () => {
  await write(note(line));
  const { pending } = await talk();
  from = github.calls().length;
  const changed = { kind: "reviewChanged" } as const;
  expect(await write(approve())).toEqual(changed);
  expect(await write(approve("another"))).toEqual(changed);
  expect(await write({ kind: "discard", review: "another" })).toEqual(changed);
  expect(sent()).toEqual([]);
  const review = pending?.id ?? "";
  expect(await write({ kind: "discard", review })).toEqual({ kind: "done" });
  expect((await talk()).threads).toHaveLength(1);
  expect(await write({ kind: "discard", review })).toEqual(changed);
  expect(await write(approve(review))).toEqual(changed);
});

test("a comment that ends before it starts is refused", async () => {
  for (const pending of [true, false]) {
    const refused = await write(note({ ...line, startLine: 9 }, pending));
    expect(refused).toMatchObject({ kind: "failed", text: expect.stringContaining("9-3") });
  }
  expect(sent()).toEqual([]);
});

test("a refused first comment leaves no empty review behind", async () => {
  const outside = { ...line, line: 999, startLine: 999 };
  expect(await write(note(outside))).toEqual({
    kind: "failed",
    text: "line must be part of the diff",
  });
  expect((await talk()).pending).toBeNull();
  await write(note(line));
  await write(note(outside));
  expect((await talk()).pending?.comments).toBe(1);
});

test("a refused first comment never hides or removes what is left of the review", async () => {
  const outside = note({ ...line, line: 999, startLine: 999 });
  const next = { on: "deletePullRequestReview", answer: { status: 502, body: {} } };
  await github.change((state) => Object.assign(state, { next }));
  expect(await write(outside)).toEqual({ kind: "unknown" });
  expect((await talk()).pending?.comments).toBe(0);

  await github.change((state) => {
    Object.assign(state, initial());
    for (const p of state.pulls) p.commentedElsewhere = true;
  });
  expect((await write(outside)).kind).toBe("failed");
  expect((await talk()).pending?.comments).toBe(1);
});

test("own comments and reviews are edited, and comments deleted", async () => {
  const edits = [
    ["line", "c1"],
    ["conversation", "i1"],
    ["review", "r1"],
  ] as const;
  for (const [type, id] of edits) {
    const edit = { kind: "edit", comment: { type, id }, body: "better" } as const;
    expect(await write(edit)).toEqual({ kind: "done" });
  }
  const { threads, comments: talked, reviews } = await fakePull();
  expect([threads[0]?.comments[0], talked[0], reviews[0]].map((c) => c?.body)).toEqual([
    "better",
    "better",
    "better",
  ]);
  await write({ kind: "delete", comment: { type: "line", id: "c1" } });
  await write({ kind: "delete", comment: { type: "conversation", id: "i1" } });
  const after = await fakePull();
  expect([after.threads[0]?.comments, after.comments]).toEqual([[], []]);
  for (const type of ["description", "review"] as const) {
    const refused = await write({ kind: "delete", comment: { type, id: "r1" } });
    expect(refused.kind).toBe("failed");
  }
});

test("threads are resolved, reactions given and files marked as viewed, and back", async () => {
  const comment = { type: "line", id: "c1" } as const;
  for (const on of [true, false]) {
    await write({ kind: "resolve", thread: "t1", resolved: on });
    await write({ kind: "react", comment, reaction: "ROCKET", on });
    await write({ kind: "viewed", path: "a.txt", viewed: on });
    const { threads } = await talk();
    const { reactions } = threads[0]?.comments[0] ?? {};
    expect([threads[0]?.resolved, reactions]).toEqual([
      on,
      on ? [{ reaction: "ROCKET", count: 1, mine: true }] : [],
    ]);
    expect((await fakePull()).viewed["ada"]).toEqual(on ? { "a.txt": "VIEWED" } : {});
  }
});

const ACTIONS: PullRequestAction[] = [
  note(line),
  note(line, false),
  note({ path: "b.txt" }),
  note({ thread: "t1" }),
  { kind: "conversation", body: "x" },
  { kind: "edit", comment: { type: "line", id: "c1" }, body: "x" },
  { kind: "delete", comment: { type: "line", id: "c1" } },
  { kind: "resolve", thread: "t1", resolved: true },
  { kind: "react", comment: { type: "line", id: "c1" }, reaction: "HEART", on: true },
  { kind: "viewed", path: "a.txt", viewed: true },
  approve(),
  { kind: "discard", review: "x" },
];

test("after a switch in a terminal nothing is written as the old account, and clients hear of it", async () => {
  await pan.githubAccounts();
  github.terminal("auth", "switch", "--user", "bob");
  const events: string[] = [];
  const stop = pan.subscribe((event) => events.push(event.type));
  for (const action of ACTIONS) {
    expect(await write(action)).toMatchObject({
      kind: "accountChanged",
      accounts: {
        accounts: [
          { login: "ada", active: false },
          { login: "bob", active: true },
        ],
      },
    });
  }
  stop();
  expect(sent()).toEqual([]);
  expect(events.filter((type) => type === "github")).toHaveLength(1);
});

test("a review is written by the account that is active after a switch", async () => {
  await pan.switchGitHub("bob");
  const review = { kind: "submit", review: null, verdict: "comment", body: "mine" } as const;
  expect(await write(review, "bob")).toEqual({ kind: "done" });
  expect((await fakePull()).reviews.at(-1)).toMatchObject({ author: "bob", state: "COMMENTED" });
  expect(await write(approve(), "bob")).toEqual({
    kind: "failed",
    text: "Can not approve your own pull request",
  });
});

test("a push stops what depends on the diff until it is read again", async () => {
  await github.change((state) => {
    for (const p of state.pulls) p.head = PUSHED;
  });
  const bound = ACTIONS.filter(
    (a) => ["viewed", "submit"].includes(a.kind) || (a.kind === "comment" && !("thread" in a.on)),
  );
  expect(bound).toHaveLength(5);
  for (const action of bound) {
    expect(await write(action)).toEqual({ kind: "headMoved", head: PUSHED });
  }
  expect(sent()).toEqual([]);
  expect(await write(note({ thread: "t1" }, false))).toEqual({ kind: "done" });
  expect(await write(approve(), "ada", PUSHED)).toEqual({ kind: "done" });
});

test("a push that lands while a review is submitted is told", async () => {
  await write(note(line));
  const { pending } = await talk();
  await github.change((state) => {
    for (const p of state.pulls) p.pushedDuringSubmit = PUSHED;
  });
  expect(await write(approve(pending?.id))).toEqual({ kind: "done", recordedOn: PUSHED });
});

test("a write without an answer is unknown and never sent again, whether it was saved or not", async () => {
  const conversation = { kind: "conversation", body: "once" } as const;
  for (const [fault, saved] of [
    ["saved, then lost", 2],
    ["lost", 2],
  ] as const) {
    from = github.calls().length;
    await github.change((state) => Object.assign(state, { next: { on: "addComment", fault } }));
    expect(await write(conversation)).toEqual({ kind: "unknown" });
    expect(sent()).toEqual(["addComment"]);
    expect((await fakePull()).comments).toHaveLength(saved);
  }
  const answers = [
    ["addComment", { status: 502, body: {} }],
    ["addComment", { status: 200, body: { errors: [{ message: "Something went wrong" }] } }],
  ] as const;
  for (const [on, answer] of answers) {
    from = github.calls().length;
    await github.change((state) => Object.assign(state, { next: { on, answer } }));
    expect(await write(conversation)).toEqual({ kind: "unknown" });
    expect(sent()).toHaveLength(1);
  }
  await github.change((state) => Object.assign(state, { next: { on: "rest", fault: "lost" } }));
  expect(await write(note(line, false))).toEqual({ kind: "unknown" });
});

test("only a refusal GitHub is known for counts as one, whatever else the answer holds", async () => {
  const [forbidden, unprocessable, internal] = ["FORBIDDEN", "UNPROCESSABLE", "INTERNAL"].map(
    (type) => ({ type, message: type }),
  );
  const resolve = { kind: "resolve", thread: "t1", resolved: true } as const;
  const submitted = { pullRequestReview: { commit: { oid: HEAD } } };
  const cases = [
    [approve(), { data: { result: submitted }, errors: [forbidden] }, { kind: "unknown" }],
    [approve(), { data: { result: { pullRequestReview: null } } }, { kind: "unknown" }],
    [
      resolve,
      { data: { result: { clientMutationId: null } }, errors: [forbidden] },
      { kind: "unknown" },
    ],
    [
      resolve,
      { data: { result: null }, errors: [forbidden] },
      { kind: "failed", text: "FORBIDDEN" },
    ],
    [resolve, { data: null, errors: [unprocessable] }, { kind: "failed", text: "UNPROCESSABLE" }],
    [resolve, { data: { result: null }, errors: [internal] }, { kind: "unknown" }],
    [resolve, { data: null, errors: [unprocessable, internal] }, { kind: "unknown" }],
  ] as const;
  for (const [action, body, says] of cases) {
    const on = action.kind === "submit" ? "addPullRequestReview" : "resolveReviewThread";
    await github.change((state) =>
      Object.assign(state, { next: { on, answer: { status: 200, body } } }),
    );
    expect(await write(action)).toEqual(says);
  }
});

test("a refusal without readable text is still a refusal", async () => {
  const answers = [
    [{ status: 401, raw: "<html>" }, "signedOut"],
    [{ status: 403, raw: "<html>" }, "failed"],
    [{ status: 429, headers: { "retry-after": "9" }, raw: "" }, "rateLimited"],
  ] as const;
  for (const [answer, kind] of answers) {
    await github.change((state) => Object.assign(state, { next: { on: "rest", answer } }));
    expect((await write(note(line, false))).kind).toBe(kind);
  }
});

test("a write that never left is told apart from one that may have", async () => {
  await github.change((state) =>
    Object.assign(state, { next: { on: "WriteTarget", fault: "lost" } }),
  );
  expect(await write(approve())).toMatchObject({ kind: "unreachable" });
  const limited = { status: 403, headers: { "retry-after": "60" }, body: { message: "slow down" } };
  await github.change((state) =>
    Object.assign(state, { next: { on: "addPullRequestReview", answer: limited } }),
  );
  expect(await write(approve())).toMatchObject({ kind: "rateLimited" });
  await github.change((state) => {
    state.accounts = [{ ...ada, state: "refresh_expired" }, bob];
  });
  expect(await write(approve())).toEqual({ kind: "signedOut", login: "ada" });
});

test("two first comments at once end up in one review", async () => {
  const results = await Promise.all([write(note(line)), write(note({ path: "b.txt" }))]);
  expect(results).toEqual([{ kind: "done" }, { kind: "done" }]);
  expect((await talk()).pending?.comments).toBe(2);
});

test("text and tokens stay out of the arguments, where other users could read them", async () => {
  for (const action of ACTIONS) await write(action);
  const args = github.calls().flatMap((call) => call.args);
  expect(args.some((arg) => arg.includes("why?") || arg.includes("gho_"))).toBe(false);
});
