import { afterAll, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";

import { Pan } from "../src/core/pan.ts";
import type { PullRequestAction } from "../src/types.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";
import { fakeGitHub, git } from "./fake-gh/server.ts";

const github = await fakeGitHub();
const { base, head, home } = github;
const pan = new Pan({ config: testConfig(tempHome()), drivers: fakeDrivers().drivers });
const pr = { login: "ada", owner: "acme", repo: "app", number: 7 };

afterAll(async () => {
  await pan.dispose();
  await github.close();
});

test("a new head or account stops comments, approvals and merges before they leave Pan", async () => {
  const switched = { ...pr, login: "bob" };
  const actions: PullRequestAction[] = [
    { kind: "comment", on: { path: "entry.ts" }, body: "old", pending: false },
    { kind: "submit", review: null, verdict: "approve", body: "ok" },
    { kind: "merge", method: "rebase", base: "main", title: "", body: "" },
  ];
  for (const action of actions) {
    expect(await pan.writePullRequest({ pr, head: base, action })).toEqual({
      kind: "headMoved",
      head,
    });
    expect(await pan.writePullRequest({ pr: switched, head, action })).toMatchObject({
      kind: "accountChanged",
    });
  }
  expect(await github.writes()).toEqual([]);
});

test("a changed base or a branch rule stops a confirmed merge", async () => {
  const merge = { kind: "merge", method: "rebase", title: "", body: "" } as const;
  const action = { ...merge, base: "release" };
  expect(await pan.writePullRequest({ pr, head, action })).toEqual({ kind: "stale" });
  const rule = Bun.file(home + "/blocked");
  await Bun.write(rule, "");
  try {
    const blocked = await pan.writePullRequest({ pr, head, action: { ...merge, base: "main" } });
    expect(blocked.kind).toBe("failed");
  } finally {
    await rule.delete();
  }
  expect(await github.writes()).toEqual([]);
});

test("Bob cannot read Ada's cached diff or receive a token in an error", async () => {
  await pan.review({ kind: "pr", pr });
  const bob = { ...pr, login: "bob" };
  await expect(pan.review({ kind: "pr", pr: bob })).rejects.toThrow(/^denied \*\*\*$/);
});

async function checkout(ran: string) {
  const clone = tempHome();
  git(clone, "init", "-qb", "main");
  git(clone, "fetch", "-q", home + "/acme/app.git", "main");
  git(clone, "reset", "--hard", "FETCH_HEAD");
  git(clone, "remote", "add", "origin", "https://github.com/acme/app");
  const hooks = clone + "/.git/hooks/";
  git(clone, "config", "credential.helper", `!touch '${ran}'`);
  writeFileSync(hooks + "post-checkout", `#!/bin/sh\ntouch '${ran}'\n`, { mode: 0o755 });
  const result = await pan.start({
    agents: [{ profile: "claude" }],
    cwd: clone,
    text: "FAST",
    pr: { pr, head },
  });
  const { id: sessionId, cwd } = result.sessions[0]!;
  expect(git(cwd, "rev-parse", "HEAD")).toBe(head);
  expect(git(clone, "rev-parse", "HEAD")).toBe(base);
  return { sessionId, cwd };
}

async function plan(sessionId: string) {
  const result = await pan.pushPlan({ sessionId, login: "ada" });
  if (result.kind !== "ok") throw new Error(JSON.stringify(result));
  return result.value.target;
}

test("a fork checkout skips hooks and pushes only the confirmed commit to the fork", async () => {
  const ran = home + "/ran";
  const { sessionId, cwd } = await checkout(ran);
  expect(await Bun.file(ran).exists()).toBe(false);
  git(cwd, "commit", "-q", "--allow-empty", "-m", "more");
  const commit = git(cwd, "rev-parse", "HEAD");
  const target = await plan(sessionId);
  expect(target).toEqual({
    login: "ada",
    owner: "bob",
    repo: "app",
    branch: "fix",
    commit,
    remote: head,
  });
  git(cwd, "config", "core.hooksPath", ".githooks");
  mkdirSync(cwd + "/.githooks");
  const script = `#!/bin/sh
echo ran >> '${ran}'
if env | grep -q 'gho_'; then echo leaked >> '${ran}'; fi
`;
  writeFileSync(cwd + "/.githooks/pre-push", script, { mode: 0o755 });
  expect(await pan.pushBranch({ sessionId, target })).toEqual({ kind: "stale" });
  expect(await Bun.file(ran).exists()).toBe(false);
  const approved = await plan(sessionId);
  expect(approved.forkHook).toEndWith("/.githooks/pre-push");
  const push = { sessionId, target: approved };
  git(cwd, "commit", "-q", "--allow-empty", "-m", "unconfirmed");
  expect(await pan.pushBranch(push)).toEqual({ kind: "stale" });
  expect(git(home + "/bob/app.git", "rev-parse", "fix")).toBe(head);
  git(cwd, "reset", "--soft", commit);
  expect(await pan.pushBranch(push)).toEqual({ kind: "done" });
  expect(git(home + "/bob/app.git", "rev-parse", "fix")).toBe(commit);
  expect(await Bun.file(ran).text()).toBe("ran\n");
}, 15000);
