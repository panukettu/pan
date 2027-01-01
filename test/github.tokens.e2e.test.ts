import { afterAll, expect, spyOn, test } from "bun:test";
import { mkdirSync } from "node:fs";
import path from "node:path";

import { connect } from "../src/client/client.ts";
import { Pan } from "../src/core/pan.ts";
import { serve } from "../src/server/server.ts";
import type { PanClient, PullRequestAction, ReviewSource } from "../src/types.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";
import type { FakeState } from "./fake-gh/state.ts";
import { account, fakeGitHub, git, pull } from "./fake-github.ts";

const [ada, bob] = [account("ada"), account("bob")];
const github = await fakeGitHub({ accounts: [ada, bob], active: "ada", ids: 0, pulls: [] });
const home = tempHome();
const trace = path.join(home, "trace");
const env = { TMPDIR: path.join(home, "tmp"), GIT_TRACE_CURL: trace, GIT_TRACE_REDACT: "0" };
const before = Object.keys(env).map((key) => [key, process.env[key]] as const);
mkdirSync(env.TMPDIR);
Object.assign(process.env, env);

/** everything a client was sent and the host printed */
const seen: string[] = [];
const RealSocket = globalThis.WebSocket;
globalThis.WebSocket = new Proxy(RealSocket, {
  construct: (target, args) => {
    const socket: WebSocket = Reflect.construct(target, args);
    socket.addEventListener("message", ({ data }) => seen.push(String(data)));
    return socket;
  },
});
const spies = [
  spyOn(process.stdout, "write"),
  spyOn(process.stderr, "write"),
  spyOn(console, "log"),
  spyOn(console, "warn"),
  spyOn(console, "error"),
];

const pan = new Pan({ config: testConfig(home), drivers: fakeDrivers().drivers });
const server = serve(pan, 0, { token: "host" });

afterAll(async () => {
  globalThis.WebSocket = RealSocket;
  for (const spy of spies) spy.mockRestore();
  for (const [key, value] of before) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await server.stop(true);
  await pan.dispose();
  await github.close();
});

const pr = { login: "ada", owner: "acme", repo: "app", number: 1 };
const source: ReviewSource = { kind: "pr", pr };

function repository() {
  const work = path.join(github.root, "acme/app.git");
  mkdirSync(work, { recursive: true });
  git(work, "init", "-q", "-b", "main");
  git(work, "commit", "-q", "--allow-empty", "-m", "base");
  const base = git(work, "rev-parse", "HEAD");
  git(work, "commit", "-q", "--allow-empty", "-m", "head");
  git(work, "update-ref", "refs/pull/1/head", "HEAD");
  for (const key of ["allowFilter", "allowAnySHA1InWant"]) {
    git(work, "config", `uploadpack.${key}`, "true");
  }
  git(work, "config", "http.receivepack", "true");
  const clone = path.join(home, "clone");
  git(home, "clone", "-q", work, clone);
  git(clone, "remote", "set-url", "origin", "https://github.com/acme/app");
  git(clone, "checkout", "-q", "-b", "feat/x");
  git(clone, "commit", "-q", "--allow-empty", "-m", "mine");
  return { base, mergeBase: base, head: git(work, "rev-parse", "HEAD"), clone };
}

const repos = [{ name: "acme/app", permissions: { ada: "WRITE" } }];
/** the base that `FINISHING` sets before these */
const base = "next";
const texts = { base, method: "squash", title: "x", body: "x" } as const;
/** those that finish a pull request, or take back what another did */
const FINISHING: PullRequestAction[] = [
  { kind: "label", name: "bug", on: true },
  { kind: "label", name: "bug", on: false },
  { kind: "reviewer", name: "bob", on: true },
  { kind: "reviewer", name: "bob", on: false },
  { kind: "change", field: "title", from: "Pull 1", to: "x" },
  { kind: "change", field: "body", from: "", to: "x" },
  { kind: "change", field: "base", from: "main", to: base },
  { kind: "rerun", run: 7, attempt: 1, jobs: "all" },
  { kind: "autoMerge", on: true, ...texts },
  { kind: "autoMerge", on: false },
  { kind: "draft", draft: true },
  { kind: "draft", draft: false },
  { kind: "open", open: false },
  { kind: "headBranch", exists: false },
  { kind: "headBranch", exists: true },
  { kind: "open", open: true },
  { kind: "merge", ...texts },
  { kind: "queue", on: true, base },
  { kind: "queue", on: false },
  { kind: "updateBranch", method: "merge", base },
];

/** each way the host changes something on GitHub, besides `git push` */
const WRITES = [
  "DELETE acme/app/pulls/1/requested_reviewers",
  "POST acme/app/actions/runs/7/rerun",
  "POST acme/app/pulls/1/comments",
  "PUT acme/app/pulls/1/merge",
  "addComment",
  "addLabelsToLabelable",
  "addPullRequestReview",
  "addPullRequestReviewThread",
  "closePullRequest",
  "convertPullRequestToDraft",
  "createPullRequest",
  "dequeuePullRequest",
  "disablePullRequestAutoMerge",
  "enablePullRequestAutoMerge",
  "enqueuePullRequest",
  "markPullRequestReadyForReview",
  "removeLabelsFromLabelable",
  "reopenPullRequest",
  "requestReviewsByLogin",
  "updatePullRequest",
  "updatePullRequestBranch",
  "updateRefs",
];

/** What a session does with its own branch, each step with what the one before told. */
async function pushEverything(client: PanClient, sessionId: string) {
  const planned = await client.pushPlan({ sessionId, login: "ada" });
  if (planned.kind !== "ok") {
    return planned;
  }
  const { target } = planned.value;
  const pushed = await client.pushBranch({ sessionId, target });
  const base = { owner: "acme", repo: "app", branch: "main" };
  const texts = { title: "x", body: "x", draft: false };
  await client.createPullRequest({ sessionId, target, base, ...texts });
  return pushed;
}

interface Work {
  head: string;
  clone: string;
  sessionId: string;
}

async function useEverything(client: PanClient, { head, clone, sessionId }: Work) {
  const actions: PullRequestAction[] = [
    { kind: "comment", on: { path: "a.txt" }, body: "x", pending: false },
    { kind: "conversation", body: "x" },
    { kind: "comment", on: { path: "a.txt" }, body: "x", pending: true },
    { kind: "submit", review: null, verdict: "comment", body: "x" },
    ...FINISHING,
  ];
  const agents = [{ profile: "claude" }];
  const calls = [
    async () => client.githubAccounts(),
    async () => client.switchGitHub("bob"),
    async () => client.switchGitHub("ada"),
    async () => client.pullRequests({ login: "ada", list: "created" }),
    async () => client.pullRequest(pr),
    async () => client.pullRequestDiscussion(pr),
    async () => client.review(source),
    async () => client.reviewVersion(source),
    async () => client.review({ kind: "pr", pr, since: head }),
    async () => client.pullRequestNews("ada"),
    async () => client.seePullRequest({ pr, head, updatedAt: "2026-12-31T10:00:00Z" }),
    async () => client.checkDetail({ pr, check: "test" }),
    ...(["base", "label", "reviewer"] as const).map(
      (field) => async () => client.pullRequestChoices({ repo: pr, field, search: "" }),
    ),
    async () => client.start({ agents, cwd: clone, text: "FAST", pr: { pr, head } }),
    async () => pushEverything(client, sessionId),
    ...actions.map((action) => async () => client.writePullRequest({ pr, head, action })),
  ];
  const outcomes: string[] = [];
  for (const call of calls) {
    const [result] = await Promise.allSettled([call()]);
    outcomes.push(
      result.status === "rejected"
        ? String(result.reason)
        : ((result.value as { kind?: string } | null)?.kind ?? "ok"),
    );
  }
  return outcomes;
}

test("no token reaches a client, the host's output, an argument or a file", async () => {
  const { clone, ...oids } = repository();
  const started = await pan.start({
    agents: [{ profile: "claude" }],
    cwd: clone,
    worktree: "none",
    text: "FAST",
  });
  const work = { head: oids.head, clone, sessionId: started.sessions[0]?.id ?? "" };
  const pulls = () => [pull(1, { ...oids, author: "bob" })];
  const usual = {
    repos,
    labels: ["bug"],
    runs: [{ id: 7, attempt: 1 }],
    jobs: [{ check: "test", id: 70, run: 7, log: `leaked ${ada.token}\n` }],
  };
  const client = await connect({ url: `ws://127.0.0.1:${server.port}/ws`, token: "host" });
  const rejected = { ...ada, state: "error", error: `401 Bad credentials ${ada.token}` };
  const every = (fault: object) => ({ next: { on: "every", ...fault } });
  const refusal = { message: `no ${ada.token}`, errors: [{ message: ada.token }] };
  const worlds: [string, object][] = [
    ["done", {}],
    ["done", { pulls: pulls().map((each) => ({ ...each, queue: { entry: null } })) }],
    ["unknown", { next: { on: "addComment", fault: "lost" } }],
    ["unreachable", every({ fault: "lost" })],
    ["failed", every({ answer: { status: 422, body: refusal } })],
    ["failed", every({ answer: { status: 200, body: refusal } })],
    ["signedOut", { accounts: [rejected, bob] }],
    ["signedOut", { accounts: [{ ...ada, state: "refresh_expired" }, bob] }],
    ["notFound", { pulls: [] }],
  ];
  for (const [expected, world] of worlds) {
    await github.change((state: FakeState) => {
      delete state.next;
      Object.assign(
        state,
        { accounts: [ada, bob], active: "ada", ...usual, pulls: pulls() },
        world,
      );
    });
    expect(await useEverything(client, work)).toContain(expected);
  }
  client.close();

  const calls = github.calls();
  expect(new Set(calls.map((call) => call.account))).toEqual(new Set([null, "ada"]));
  expect(github.gitRequests()).toBeGreaterThan(0);
  expect(github.pushes()).toEqual(["ada"]);
  expect([...new Set(github.writes(0))].toSorted()).toEqual(WRITES);
  const printed = spies.flatMap((spy) => spy.mock.calls.map((args) => args.map(String).join(" ")));
  const files = [...new Bun.Glob("**/*").scanSync({ cwd: home, dot: true, absolute: true })];
  expect(files.some((file) => file.includes("github/acme/app.git"))).toBe(true);
  const texts = await Promise.all(files.map(async (file) => Bun.file(file).text()));
  const everything = [...seen, ...printed, ...texts, ...files, ...calls.flatMap((c) => c.args)];
  expect(seen.length).toBeGreaterThan(worlds.length * 12);
  for (const { token } of [ada, bob]) {
    const forms = [token, btoa(`x-access-token:${token}`)];
    expect(everything.filter((text) => forms.some((form) => text.includes(form)))).toEqual([]);
  }
}, 60_000);
