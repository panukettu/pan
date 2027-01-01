import { afterAll, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { Pan } from "../src/core/pan.ts";
import type { CreatePullRequest, GitHubResult, PushPlan, PushTarget } from "../src/types.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";
import type { FakeRepo, Fault } from "./fake-gh/state.ts";
import { account, fakeGitHub, git } from "./fake-github.ts";

const [ada, bob] = [account("ada"), account("bob")];
const github = await fakeGitHub({ accounts: [ada, bob], active: "ada", ids: 0, pulls: [] });
const pan = new Pan({ config: testConfig(tempHome()), drivers: fakeDrivers().drivers });
const upstream: FakeRepo = { name: "acme/app", permissions: { ada: "WRITE", bob: "READ" } };
const fork: FakeRepo = { name: "ada/app", permissions: { ada: "WRITE" }, parent: "acme/app" };
const bare = (name = "acme/app") => path.join(github.root, `${name}.git`);
const onGitHub = (ref = "feat/x", name?: string) => {
  const args = ["-C", bare(name), "rev-parse", "--verify", "--quiet", `refs/heads/${ref}`];
  return (
    Bun.spawnSync(["git", ...args])
      .stdout.toString()
      .trim() || null
  );
};

let work = "";
let sessionId = "";
let from = { calls: 0, pushes: 0 };
const pushes = () => github.pushes().slice(from.pushes);
const writes = () => github.writes(from.calls);

function commit(message: string, author = "Zoe <zoe@example.com>") {
  git(work, "commit", "-q", "--allow-empty", "--author", author, "-m", message);
  return git(work, "rev-parse", "HEAD");
}

/** `main` is on GitHub in both repositories, and the session is on `feat/x` with one commit of its own. */
beforeEach(async () => {
  work = tempHome();
  git(work, "init", "-q", "-b", "main");
  commit("start");
  for (const name of ["acme/app", "ada/app"]) {
    rmSync(bare(name), { recursive: true, force: true });
    mkdirSync(bare(name), { recursive: true });
    git(bare(name), "init", "-q", "--bare");
    git(bare(name), "config", "http.receivepack", "true");
    git(work, "push", "-q", bare(name), "main");
  }
  git(work, "remote", "add", "origin", "git@github.com:acme/app.git");
  git(work, "update-ref", "refs/remotes/origin/main", "main");
  git(work, "checkout", "-q", "-b", "feat/x");
  commit("Add x\n\nBecause of y.\nAnd z.");
  await github.change((state) => {
    delete state.next;
    delete state.push;
    Object.assign(state, { active: "ada", pulls: [], repos: [upstream, fork] });
  });
  const started = await pan.start({ agents: [{ profile: "claude" }], cwd: work, text: "hi" });
  sessionId = started.sessions[0]?.id ?? "";
  from = { calls: github.calls().length, pushes: github.pushes().length };
});

afterAll(async () => {
  await pan.dispose();
  await github.close();
});

function value<T>(result: GitHubResult<T>): T {
  if (result.kind !== "ok") throw new Error(JSON.stringify(result));
  return result.value;
}

const plan = async (login = "ada") => value(await pan.pushPlan({ sessionId, login }));
const push = async (target: PushTarget) => pan.pushBranch({ sessionId, target });
const pushAll = async () => push((await plan()).target);
const change = async (next: Fault) =>
  github.change((state) => {
    state.next = next;
  });
const draft = ({ target, create }: PushPlan): CreatePullRequest => ({
  sessionId,
  target,
  base: create?.bases[0] ?? { owner: "", repo: "", branch: "" },
  title: create?.title ?? "",
  body: create?.body ?? "",
  draft: true,
});

function hook(folder: string, name: string, body: string) {
  mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(folder, name), `#!/bin/sh\n${body}\n`);
  chmodSync(path.join(folder, name), 0o755);
}
const prePush = (body: string) => hook(path.join(work, ".git/hooks"), "pre-push", body);

test("the plan says what a push would send, as whom, and what stays behind", async () => {
  git(work, "config", "log.showSignature", "true");
  mkdirSync(path.join(work, "new"));
  for (const file of ["a", "b"]) writeFileSync(path.join(work, "new", file), "x");
  const head = git(work, "rev-parse", "HEAD");
  const target = { login: "ada", owner: "acme", repo: "app", branch: "feat/x", commit: head };
  expect(await plan()).toEqual({
    target: { ...target, remote: null },
    pr: null,
    commits: [{ id: head, subject: "Add x" }],
    authors: ["Zoe <zoe@example.com>", "t <t@t>"],
    uncommitted: 2,
    refused: null,
    create: {
      bases: [{ owner: "acme", repo: "app", branch: "main" }],
      title: "Add x",
      body: "Because of y.\nAnd z.",
      templates: [],
      existing: null,
    },
  });
  expect(pushes()).toEqual([]);
  commit("more");
  await github.change((state) => {
    state.repos = [{ ...upstream, templates: [{ filename: "T.md", body: "## Why" }] }];
  });
  expect((await plan()).create).toMatchObject({ title: "", body: "## Why" });
});

test("a push goes where git would send it", async () => {
  const place = async (...config: string[][]) => {
    for (const args of config) git(work, "config", ...args);
    const { owner, repo } = (await plan()).target;
    return `${owner}/${repo}`;
  };
  expect(await place(["remote.origin.url", "https://x:y@github.com/ada/app"])).toBe("ada/app");
  expect(await place(["remote.origin.pushurl", "ssh://git@ssh.github.com:443/acme/app.git"])).toBe(
    "acme/app",
  );
  git(work, "remote", "add", "mine", "https://github.com/ada/app.git");
  git(work, "update-ref", "refs/remotes/mine/main", "main");
  expect(await place(["remote.pushDefault", "mine"])).toBe("ada/app");
  expect(await place(["branch.feat/x.pushRemote", "origin"])).toBe("acme/app");
  git(work, "config", "branch.feat/x.pushRemote", "elsewhere");
  git(work, "remote", "add", "elsewhere", "https://token@gitlab.com/acme/app.git");
  expect(await pan.pushPlan({ sessionId, login: "ada" })).toEqual({
    kind: "failed",
    text: 'the remote "elsewhere" is missing or not on github.com',
  });
  git(work, "checkout", "-q", "--detach");
  expect(await pan.pushPlan({ sessionId, login: "ada" })).toMatchObject({ kind: "failed" });
});

test("a push sends the branch as the account shown, runs the user's hook once and changes nothing here", async () => {
  const seen = path.join(work, ".git/seen");
  const spied = path.join(work, ".git/spied");
  prePush(`echo ran >> "${seen}"; env >> "${seen}"`);
  hook(path.join(work, ".git"), "spy", `echo "$0" >> "${spied}"; exit 1`);
  git(work, "tag", "-a", "v1", "-m", "tag");
  git(work, "config", "push.followTags", "true");
  git(work, "config", "push.pushOption", "ci.skip");
  git(bare(), "config", "receive.advertisePushOptions", "true");
  const options = path.join(bare(), "options");
  hook(path.join(bare(), "hooks"), "pre-receive", `echo "$GIT_PUSH_OPTION_COUNT" >> "${options}"`);
  const rules = `
[credential]
	helper = ${path.join(work, ".git/spy")}
[core]
	sshCommand = ${path.join(work, ".git/spy")}
[url "ssh://git@github.com/"]
	insteadOf = https://
	pushInsteadOf = https://x-access-token@github.com/
	pushInsteadOf = https://`;
  const before = git(work, "status", "--porcelain=v2", "--branch");
  await github.configured(rules, {}, async () => {
    expect(await pushAll()).toEqual({ kind: "done" });
  });
  expect(onGitHub()).toBe(git(work, "rev-parse", "HEAD"));
  expect(pushes()).toEqual(["ada"]);
  expect(readFileSync(options, "utf8")).toBe("0\n");
  expect(git(bare(), "tag")).toBe("");
  const ran = readFileSync(seen, "utf8");
  expect(ran.match(/^ran$/gmu)).toHaveLength(1);
  expect(ran).not.toContain(ada.token);
  expect(existsSync(spied)).toBe(false);
  expect(git(work, "status", "--porcelain=v2", "--branch")).toBe(before);

  const { target, commits } = await plan();
  expect([target.remote, commits]).toEqual([target.commit, []]);
  expect(await push(target)).toEqual({ kind: "done" });
  commit("more");
  const next = await plan();
  expect(next.commits.map((c) => c.subject)).toEqual(["more"]);
  expect(await push(next.target)).toEqual({ kind: "done" });
  expect(pushes()).toEqual(["ada", "ada"]);
});

test("a pushed branch becomes a pull request, once", async () => {
  const first = await plan();
  expect(await pan.createPullRequest(draft(first))).toEqual({
    kind: "failed",
    text: "feat/x is not on GitHub: push it first",
  });
  await push(first.target);
  const pushed = await plan();
  const pr = { login: "ada", owner: "acme", repo: "app", number: 1 };
  expect(await pan.createPullRequest(draft(pushed))).toEqual({ kind: "created", pr });
  expect((await github.state()).pulls).toMatchObject([
    {
      title: "Add x",
      body: "Because of y.\nAnd z.",
      headRef: "feat/x",
      baseRef: "main",
      draft: true,
    },
  ]);
  expect((await plan()).create?.existing).toEqual(pr);
  expect(await pan.createPullRequest(draft(pushed))).toEqual({
    kind: "failed",
    text: "pull request #1 is open for this branch already",
  });
  expect(writes()).toEqual(["createPullRequest"]);
});

test("a fork's branch is offered to its parent first", async () => {
  git(work, "config", "remote.origin.url", "https://github.com/ada/app");
  const planned = await plan();
  expect(planned.create?.bases).toEqual([
    { owner: "acme", repo: "app", branch: "main" },
    { owner: "ada", repo: "app", branch: "main" },
  ]);
  expect(await push(planned.target)).toEqual({ kind: "done" });
  expect([onGitHub("feat/x"), onGitHub("feat/x", "ada/app")]).toEqual([
    null,
    planned.target.commit,
  ]);
  expect(await pan.createPullRequest(draft(planned))).toMatchObject({ pr: { owner: "acme" } });
  expect((await github.state()).pulls[0]).toMatchObject({ owner: "acme", headOwner: "ada" });
});

test("nothing is pushed that isn't as the user confirmed it", async () => {
  const { target } = await plan();
  const refs = git(bare(), "show-ref");
  const other = { ...target, repo: "other" };
  expect(await push(other)).toEqual({ kind: "stale" });
  commit("after the plan");
  expect(await push(target)).toEqual({ kind: "stale" });
  git(work, "checkout", "-q", "-b", "feat/y");
  expect(await push(target)).toEqual({ kind: "stale" });
  const { target: next } = await plan();
  github.terminal("auth", "switch", "--user", "bob");
  expect((await push(next)).kind).toBe("accountChanged");
  expect(git(bare(), "show-ref")).toBe(refs);

  github.terminal("auth", "switch", "--user", "ada");
  git(work, "push", "-q", bare(), "main:refs/heads/feat/y");
  expect(await push(next)).toEqual({ kind: "stale" });
  expect(pushes()).toEqual([]);
});

test("a push that can't or mustn't happen says why, and nothing is sent", async () => {
  const refuse = async (text: string) => {
    const { target, refused } = await plan();
    expect(refused).toContain(text);
    expect(await push(target)).toEqual({ kind: "failed", text: refused ?? "" });
  };
  const only = async (repo: FakeRepo) =>
    github.change((state) => Object.assign(state, { repos: [repo] }));
  await only({ ...upstream, permissions: { ada: "READ" } });
  await refuse("ada may not push to acme/app");
  await only({ ...upstream, archived: true });
  await refuse("archived");
  await only(upstream);
  git(work, "checkout", "-q", "main");
  await refuse("default branch");
  git(work, "checkout", "-q", "feat/x");
  const elsewhere = git(
    bare(),
    "-c",
    "user.name=u",
    "-c",
    "user.email=u@u",
    "commit-tree",
    "-m",
    "theirs",
    "main^{tree}",
  );
  git(bare(), "update-ref", "refs/heads/feat/x", elsewhere);
  await refuse("not here");
  git(bare(), "update-ref", "-d", "refs/heads/feat/x");
  prePush("echo 'the tests fail' >&2; exit 1");
  expect(await pushAll()).toEqual({
    kind: "failed",
    text: expect.stringContaining("the tests fail"),
  });
  prePush(
    "echo 'remote: fatal: Authentication failed' >&2; echo 'test: Authentication failed' >&2; exit 1",
  );
  expect(await pushAll()).toMatchObject({ kind: "failed" });
  expect(pushes()).toEqual([]);
  expect(onGitHub()).toBeNull();
});

test("what changes while the user's hook runs stops the push", async () => {
  const refs = `git --git-dir="${bare()}" update-ref`;
  const main = git(bare(), "rev-parse", "main");
  prePush(`${refs} refs/heads/feat/x ${main}`);
  expect(await pushAll()).toEqual({ kind: "stale" });
  expect(onGitHub()).toBe(main);

  prePush("exit 0");
  expect(await pushAll()).toEqual({ kind: "done" });
  commit("more");
  prePush(`${refs} refs/heads/feat/x ${main}`);
  expect(await pushAll()).toEqual({ kind: "stale" });
  expect(onGitHub()).toBe(main);

  prePush("gh auth switch --user bob");
  expect((await pushAll()).kind).toBe("accountChanged");
  expect(onGitHub()).toBe(main);
  expect(pushes()).toEqual(["ada"]);

  github.terminal("auth", "switch", "--user", "ada");
  prePush("git -c user.name=t -c user.email=t@t commit -q --allow-empty -m later");
  const { target } = await plan();
  expect(await push(target)).toEqual({ kind: "done" });
  expect(onGitHub()).toBe(target.commit);
});

test("a push GitHub refuses is told, one without an answer is unknown, and neither is sent again", async () => {
  hook(path.join(bare(), "hooks"), "pre-receive", "echo 'GH013: secrets found' >&2; exit 1");
  expect(await pushAll()).toEqual({
    kind: "failed",
    text: expect.stringMatching(/^GitHub refused the push: .*\nGH013: secrets found/u),
  });
  expect(pushes()).toHaveLength(1);
  rmSync(path.join(bare(), "hooks/pre-receive"));
  for (const fault of ["lost", "saved, then lost"] as const) {
    await github.change((state) => Object.assign(state, { push: fault }));
    from.pushes = github.pushes().length;
    expect(await pushAll()).toEqual({ kind: "unknown" });
    expect(pushes()).toHaveLength(1);
  }
  expect((await plan()).target.remote).toBe(git(work, "rev-parse", "HEAD"));
});

test("someone else's push that lands at the last moment is not overwritten", async () => {
  const theirs = git(
    bare(),
    "-c",
    "user.name=u",
    "-c",
    "user.email=u@u",
    "commit-tree",
    "-m",
    "theirs",
    "main^{tree}",
  );
  prePush(`git --git-dir="${bare()}" update-ref refs/heads/feat/x ${theirs}`);
  expect(await pushAll()).toEqual({ kind: "stale" });
  expect(onGitHub()).toBe(theirs);
});

test("no pull request is made from another commit or account, and a lost answer is unknown", async () => {
  const { target } = await plan();
  await push(target);
  const planned = await plan();
  const request = draft(planned);
  expect(await pan.createPullRequest({ ...request, title: " " })).toMatchObject({ kind: "failed" });
  const stale = { ...request, target: { ...request.target, commit: "a".repeat(40) } };
  expect(await pan.createPullRequest(stale)).toEqual({ kind: "headMoved", head: target.commit });
  github.terminal("auth", "switch", "--user", "bob");
  expect((await pan.createPullRequest(request)).kind).toBe("accountChanged");
  github.terminal("auth", "switch", "--user", "ada");
  expect(writes()).toEqual([]);
  const on = "createPullRequest";
  const errors = [{ type: "UNPROCESSABLE", message: "No commits between main and feat/x" }];
  await change({ on, answer: { status: 200, body: { data: { result: null }, errors } } });
  expect(await pan.createPullRequest(request)).toEqual({
    kind: "failed",
    text: "No commits between main and feat/x",
  });
  await change({ on, fault: "saved, then lost" });
  expect(await pan.createPullRequest(request)).toEqual({ kind: "unknown" });
  expect(writes()).toEqual([on, on]);
  expect((await plan()).create?.existing?.number).toBe(1);
});

test("an account that is signed out pushes nothing", async () => {
  const { target } = await plan();
  await github.change((state) => {
    state.noTokenForGit = true;
  });
  expect(await push(target)).toEqual({ kind: "signedOut", login: "ada" });
  await github.change((state) => {
    delete state.noTokenForGit;
  });
  expect(pushes()).toEqual([]);
});
