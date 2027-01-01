import { afterAll, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { connect } from "../src/client/client.ts";
import { Pan } from "../src/core/pan.ts";
import { serve } from "../src/server/server.ts";
import type {
  BootstrapProject,
  GitHubResult,
  PermissionMode,
  PushTarget,
  StartRequest,
} from "../src/types.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";
import type { FakePull } from "./fake-gh/state.ts";
import { account, fakeGitHub, git, pull } from "./fake-github.ts";

const [ada, bob] = [account("ada"), account("bob")];
const github = await fakeGitHub({ accounts: [ada, bob], active: "ada", ids: 0, pulls: [] });
const home = tempHome();
const config = testConfig(home, {
  worktree: "none",
  worktreeCleanup: { release: true, archive: false },
  experimental: { ...testConfig(home).experimental, arena: true },
});
const pan = new Pan({ config, drivers: fakeDrivers().drivers });
const server = serve(pan, 0, { token: "host" });
const clone = tempHome();
const pr = { login: "ada", owner: "acme", repo: "app", number: 7 };
let [main, head] = ["", ""];

const bare = (owner: string) => path.join(github.root, `${owner}/app.git`);

async function given(extra: Partial<FakePull> = {}) {
  const permissions = { ada: "WRITE" };
  const one = { head, base: main, baseRef: "main", headRef: "fix", author: "bob", permissions };
  await github.change((state) => {
    const repos = ["acme", "bob"].map((owner) => ({
      name: `${owner}/app`,
      permissions: { ada: owner === "acme" ? "WRITE" : "READ" },
      ...(owner === "bob" && { parent: "acme/app" }),
    }));
    Object.assign(state, { active: "ada", repos, pulls: [pull(7, { ...one, ...extra })] });
  });
}

/** The clone has `main` only; the pull request's commit is on GitHub. */
beforeEach(async () => {
  rmSync(path.join(home, "bootstrap.json"), { force: true });
  for (const folder of [clone, bare("acme"), bare("bob")]) {
    rmSync(folder, { recursive: true, force: true });
    mkdirSync(folder, { recursive: true });
  }
  const author = tempHome();
  git(author, "init", "-q", "-b", "main");
  git(author, "commit", "-q", "--allow-empty", "-m", "start");
  main = git(author, "rev-parse", "HEAD");
  writeFileSync(path.join(author, "fix.txt"), "fixed\n");
  git(author, "add", "-A");
  git(author, "commit", "-q", "-m", "fix");
  head = git(author, "rev-parse", "HEAD");
  for (const owner of ["acme", "bob"]) {
    git(bare(owner), "init", "-q", "--bare");
    git(bare(owner), "config", "http.receivepack", "true");
    git(author, "push", "-q", bare(owner), "main~1:refs/heads/main", "main:refs/heads/fix");
  }
  git(author, "push", "-q", bare("acme"), "main:refs/pull/7/head");
  git(clone, "init", "-q", "-b", "main");
  git(clone, "fetch", "-q", bare("acme"), "main");
  git(clone, "reset", "-q", "--hard", "FETCH_HEAD");
  rmSync(path.join(clone, ".git/FETCH_HEAD"));
  git(clone, "remote", "add", "origin", "https://github.com/acme/app");
  await given();
});

afterAll(async () => {
  await server.stop(true);
  await pan.dispose();
  await github.close();
});

const start = async (extra: Partial<StartRequest> = {}) =>
  pan.start({
    agents: [{ profile: "claude" }],
    cwd: clone,
    text: "FAST",
    pr: { pr, head },
    ...extra,
  });

async function session(extra: Partial<StartRequest> = {}) {
  const { sessions, errors } = await start(extra);
  const [info] = sessions;
  if (!info) throw new Error(errors.join());
  return info;
}

function value<T>(result: GitHubResult<T>): T {
  if (result.kind !== "ok") throw new Error(JSON.stringify(result));
  return result.value;
}

const local = () => ({
  status: git(clone, "status", "--porcelain=v2", "--branch"),
  refs: git(clone, "for-each-ref", "--format=%(refname)"),
});

test("a session starts on the pull request's commit in a worktree, and the user's checkout stays as it was", async () => {
  writeFileSync(path.join(clone, "mine.txt"), "mine\n");
  const before = local();
  const { id, cwd } = await session();
  expect(await Bun.file(path.join(cwd, "fix.txt")).text()).toBe("fixed\n");
  expect(git(cwd, "rev-parse", "HEAD")).toBe(head);
  const branch = git(cwd, "branch", "--show-current");
  expect(branch).toStartWith("pan/pr-7/claude/");
  expect(local()).toEqual({
    ...before,
    refs: `refs/heads/main\nrefs/heads/${branch}`,
  });
  expect(existsSync(path.join(clone, ".git/FETCH_HEAD"))).toBe(false);

  await pan.release(id);
  expect(existsSync(cwd)).toBe(false);
  git(clone, "branch", "pr-7", "main");
  await pan.send({ ids: [id], text: "FAST" });
  expect(git(cwd, "rev-parse", "HEAD")).toBe(head);
});

test("work on a pull request is pushed to its own branch, also after a restart of the host", async () => {
  const { id, cwd } = await session();
  git(cwd, "commit", "-q", "--allow-empty", "-m", "more");
  const again = new Pan({ config, drivers: fakeDrivers().drivers });
  try {
    const plan = value(await again.pushPlan({ sessionId: id, login: "ada" }));
    const commit = git(cwd, "rev-parse", "HEAD");
    const target = {
      login: "ada",
      owner: "acme",
      repo: "app",
      branch: "fix",
      commit,
      remote: head,
    };
    expect(plan).toMatchObject({ target, pr, refused: null, create: null });
    expect(plan.commits.map(({ subject }) => subject)).toEqual(["more"]);
    expect(await again.pushBranch({ sessionId: id, target: plan.target })).toEqual({
      kind: "done",
    });
    expect(git(bare("acme"), "rev-parse", "fix")).toBe(commit);
  } finally {
    await again.dispose();
  }
});

test("a fork's branch takes pushes only when its author lets maintainers, and only while the pull request is open", async () => {
  await given({ headOwner: "bob" });
  const { id, cwd } = await session();
  git(cwd, "commit", "-q", "--allow-empty", "-m", "more");
  const pushed = github.pushes().length;
  const plan = async () => value(await pan.pushPlan({ sessionId: id, login: "ada" }));
  expect((await plan()).refused).toBe("ada may not push to bob/app");
  await given({ headOwner: "bob", maintainersPush: true, state: "MERGED" });
  const { refused, target } = await plan();
  expect(refused).toContain("not open");
  expect(await pan.pushBranch({ sessionId: id, target })).toMatchObject({ kind: "failed" });
  expect(github.pushes()).toHaveLength(pushed);
  await given({ headOwner: "bob", maintainersPush: true });
  const open = await plan();
  expect(open.target).toMatchObject({ owner: "bob", branch: "fix" });
  expect(await pan.pushBranch({ sessionId: id, target: open.target })).toEqual({ kind: "done" });
  expect(git(bare("bob"), "rev-parse", "fix")).toBe(open.target.commit);
  expect(git(bare("acme"), "rev-parse", "fix")).toBe(head);
});

test("nothing starts on another commit, outside a clone or without a worktree", async () => {
  const worktrees = () => git(clone, "worktree", "list").split("\n");
  await expect(start({ pr: { pr, head: main } })).rejects.toThrow("load it again");
  await expect(start({ worktree: "none" })).rejects.toThrow("needs a worktree");
  await expect(start({ pr: { pr: { ...pr, number: 8 }, head } })).rejects.toThrow("not found");
  git(clone, "remote", "set-url", "origin", "https://gitlab.com/acme/app");
  await expect(start()).rejects.toThrow("not in a clone of acme/app");
  expect(worktrees()).toHaveLength(1);
});

const from = { owner: "bob", repo: "app", branch: "fix" };
const MODES: PermissionMode[] = ["ask", "full"];

/** A desktop that answers every question about the setup, which leaves `ran` with what the checkout holds. */
async function reviewer() {
  const setup = { copy: [], commands: [["sh", "-c", "cat fix.txt > ran"]] };
  await Bun.write(path.join(home, "bootstrap.json"), JSON.stringify({ [clone]: setup }));
  writeFileSync(path.join(clone, ".git/info/exclude"), "ran\n");
  const client = await connect({ url: `ws://127.0.0.1:${server.port}/ws`, token: "host" });
  const review = {
    asked: [] as BootstrapProject["fork"][],
    answer: "approve" as "approve" | "cancel",
    [Symbol.dispose]: () => client.close(),
  };
  client.subscribe((event) => {
    if (event.type === "bootstrap" && event.project) {
      review.asked.push(event.project.fork);
      void client.bootstrap({ action: review.answer, id: event.id });
    }
  });
  await client.bootstrap({ action: "watch" });
  return review;
}

const ran = async (cwd: string) => Bun.file(path.join(cwd, "ran")).text();

function commitIn(cwd: string, text: string) {
  writeFileSync(path.join(cwd, "fix.txt"), text);
  git(cwd, "commit", "-qam", text);
  return git(cwd, "rev-parse", "HEAD");
}

test("a fork's code runs the project's setup only as approved for that commit, in every mode", async () => {
  using review = await reviewer();
  await session({ permissions: "full" });
  expect(review.asked).toEqual([]);
  await session({ permissions: "ask" });
  expect(review.asked).toEqual([undefined]);

  review.asked = [];
  await given({ headOwner: "bob" });
  review.answer = "cancel";
  for (const permissions of MODES) {
    await expect(start({ permissions })).rejects.toThrow("cancelled");
  }
  expect(review.asked).toEqual([
    { pr, head, from },
    { pr, head, from },
  ]);
  review.answer = "approve";
  for (const permissions of MODES) {
    expect(await ran((await session({ permissions })).cwd)).toBe("fixed\n");
  }
  expect(review.asked).toHaveLength(3);

  const next = git(bare("acme"), "commit-tree", "-p", head, "-m", "next", `${head}^{tree}`);
  git(bare("acme"), "update-ref", "refs/pull/7/head", next);
  await given({ headOwner: "bob", head: next });
  const { cwd } = await session({ permissions: "full", pr: { pr, head: next } });
  expect(git(cwd, "rev-parse", "HEAD")).toBe(next);
  expect(review.asked.slice(3)).toEqual([{ pr, head: next, from }]);
});

const child = { agents: [{ profile: "claude" }], text: "FAST", worktree: "worktree" as const };
const agents = [{ profile: "claude" }, { profile: "codex" }];
type Opened = Record<string, (id: string, cwd: string) => Promise<string[]>>;

const RESTORING = new Set(["resume", "terminal", "handoff"]);

/** Each gives the worktrees it opened. */
const WAYS: Opened = {
  resume: async (id, cwd) => {
    await pan.send({ ids: [id], text: "FAST" });
    return [cwd];
  },
  terminal: async (id) => [(await pan.terminal(id)).cwd],
  handoff: async (id) => {
    const next = await pan.handoff({ from: id, to: "codex", instruction: "FAST" });
    return [next.cwd];
  },
  child: async (parentId, cwd) => {
    const { sessions } = await pan.start({ ...child, parentId, cwd });
    return sessions.map((info) => info.cwd);
  },
  arena: async (_id, cwd) => {
    const before = git(clone, "worktree", "list", "--porcelain");
    await pan.arena({ action: "start", cwd, agents, prompt: "FAST" });
    const after = git(clone, "worktree", "list", "--porcelain").split("\n");
    return after.flatMap((line) =>
      line.startsWith("worktree ") && !before.includes(line) ? [line.slice(9)] : [],
    );
  },
};

for (const permissions of MODES) {
  test(`any worktree with a fork's code asks for the commit it checks out, in ${permissions}`, async () => {
    await given({ headOwner: "bob" });
    using review = await reviewer();
    for (const [name, open] of Object.entries(WAYS)) {
      const { id, cwd } = await session({ permissions });
      const text = `${name} ${permissions}\n`;
      const commit = commitIn(cwd, text);
      if (RESTORING.has(name)) {
        await pan.release(id);
      }
      review.asked = [];
      review.answer = "cancel";
      await expect(open(id, cwd)).rejects.toThrow(/cancelled|arena setup failed/u);
      review.answer = "approve";
      const opened = await open(id, cwd);
      expect({ name, asked: review.asked }).toEqual({
        name,
        asked: [
          { pr, head: commit, from },
          { pr, head: commit, from },
        ],
      });
      expect(opened).toHaveLength(name === "arena" ? 2 : 1);
      for (const folder of opened) {
        expect(git(folder, "rev-parse", "HEAD")).toBe(commit);
        expect(await ran(folder)).toBe(text);
      }
    }
  });
}

test("the user's checkout hook, which can run what it finds there, leaves a fork's code alone", async () => {
  const log = path.join(clone, ".git/checked-out");
  const hook = path.join(clone, ".git/hooks/post-checkout");
  mkdirSync(path.dirname(hook), { recursive: true });
  writeFileSync(hook, `#!/bin/sh\ncat fix.txt >> '${log}'\n`, { mode: 0o755 });
  await session();
  expect(await Bun.file(log).text()).toBe("fixed\n");
  rmSync(log);

  await given({ headOwner: "bob" });
  for (const [name, open] of Object.entries(WAYS)) {
    const { id, cwd } = await session();
    commitIn(cwd, name);
    if (RESTORING.has(name)) {
      await pan.release(id);
    }
    expect(await open(id, cwd)).not.toEqual([]);
    expect([name, existsSync(log)]).toEqual([name, false]);
  }
});

test("a push from a folder with a fork's code says which hook will run there, and runs no other", async () => {
  const log = path.join(clone, ".git/pushed");
  const writeHook = (file: string, body: string, mode = 0o755) => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `#!/bin/sh\necho hook >> '${log}'\n${body}\n`, { mode });
  };
  const planned = async (sessionId: string) =>
    value(await pan.pushPlan({ sessionId, login: "ada" })).target;
  const open = async (extra: Partial<FakePull>) => {
    rmSync(log, { force: true });
    await given(extra);
    const { id, cwd } = await session();
    git(cwd, "commit", "-q", "--allow-empty", "-m", "more");
    return {
      id,
      cwd,
      push: async (target: PushTarget) => pan.pushBranch({ sessionId: id, target }),
    };
  };
  const reset = () => {
    for (const owner of ["acme", "bob"]) git(bare(owner), "update-ref", "refs/heads/fix", head);
  };
  const fork = { headOwner: "bob", maintainersPush: true };
  const usual = path.join(realpathSync(clone), ".git/hooks/pre-push");

  const plain = await open(fork);
  const before = await planned(plain.id);
  expect(before).not.toHaveProperty("forkHook");
  writeHook(usual, "sh test.sh", 0o644);
  expect(await planned(plain.id)).toEqual(before);
  writeFileSync(path.join(plain.cwd, "test.sh"), `echo "the fork's tests" >> '${log}'\n`);
  writeHook(`${usual}.new`, "sh test.sh");
  renameSync(`${usual}.new`, usual);
  expect(await plain.push(before)).toEqual({ kind: "stale" });
  expect(existsSync(log)).toBe(false);
  const shown = await planned(plain.id);
  expect(shown).toEqual({ ...before, forkHook: usual });
  expect(await plain.push(shown)).toEqual({ kind: "done" });
  expect(readFileSync(log, "utf8")).toBe("hook\nthe fork's tests\n");

  reset();
  git(clone, "config", "core.hooksPath", ".githooks");
  const own = await open(fork);
  const theirs = path.join(realpathSync(own.cwd), ".githooks/pre-push");
  expect(await planned(own.id)).not.toHaveProperty("forkHook");
  writeHook(theirs, "");
  const target = await planned(own.id);
  expect(target.forkHook).toBe(theirs);
  const { sessions } = await pan.start({
    ...child,
    parentId: own.id,
    cwd: own.cwd,
    worktree: "none",
  });
  expect((await planned(sessions[0]?.id ?? "")).forkHook).toBe(theirs);
  expect(await own.push({ ...target, forkHook: usual })).toEqual({ kind: "stale" });
  expect(existsSync(log)).toBe(false);
  expect(await own.push(target)).toEqual({ kind: "done" });
  expect(readFileSync(log, "utf8")).toBe("hook\n");

  reset();
  const same = await open({});
  writeHook(path.join(same.cwd, ".githooks/pre-push"), "");
  const usualTarget = await planned(same.id);
  expect(usualTarget).not.toHaveProperty("forkHook");
  expect(await same.push(usualTarget)).toEqual({ kind: "done" });
  expect(readFileSync(log, "utf8")).toBe("hook\n");
});

test("a start folder behind a link doesn't hide the hook that a push runs", async () => {
  await given({ headOwner: "bob", maintainersPush: true });
  const { id, cwd } = await session();
  git(cwd, "commit", "-q", "--allow-empty", "-m", "more");
  mkdirSync(path.join(cwd, "real/sub"), { recursive: true });
  symlinkSync("real/sub", path.join(cwd, "apps"));
  symlinkSync("loop", path.join(cwd, "loop"));
  const apps = path.join(cwd, "apps");
  const { sessions } = await pan.start({ ...child, parentId: id, cwd: apps, worktree: "none" });
  const plan = async (hooks: string) => {
    git(clone, "config", "core.hooksPath", hooks);
    return pan.pushPlan({ sessionId: sessions[0]?.id ?? "", login: "ada" });
  };
  for (const [hooks, place] of [
    [".githooks", ".githooks"],
    ["apps/../.githooks", "real/.githooks"],
  ] as const) {
    const hook = path.join(realpathSync(cwd), place, "pre-push");
    mkdirSync(path.dirname(hook), { recursive: true });
    writeFileSync(hook, "#!/bin/sh\n", { mode: 0o755 });
    expect(value(await plan(hooks)).target.forkHook).toBe(hook);
  }
  expect(await plan("loop")).toMatchObject({ kind: "failed" });
});

for (const isFork of [true, false]) {
  test(`what pan runs by itself in a ${isFork ? "fork's worktree uses none of the fork's" : "worktree uses the project's"} hooks`, async () => {
    const log = path.join(clone, ".git/ran");
    await given(isFork ? { headOwner: "bob" } : {});
    const { id, cwd } = await session();
    const names = ["reference-transaction", "post-index-change", "post-checkout", "watch"];
    mkdirSync(path.join(cwd, ".githooks"));
    for (const name of names) {
      const script = `#!/bin/sh\necho ${name} >> '${log}'\n`;
      writeFileSync(path.join(cwd, ".githooks", name), script, { mode: 0o755 });
    }
    git(cwd, "checkout", "-q", "-b", "work");
    git(cwd, "add", "-A");
    git(cwd, "commit", "-q", "-m", "hooks");
    git(clone, "remote", "add", "here", bare("acme"));
    git(clone, "fetch", "-q", "here");
    git(cwd, "branch", "-q", "--set-upstream-to=here/main");
    git(clone, "update-ref", "refs/remotes/here/main", head);
    git(clone, "config", "core.hooksPath", ".githooks");
    git(clone, "config", "core.fsmonitor", ".githooks/watch");
    const touch = (folder: string) => utimesSync(path.join(folder, "fix.txt"), 1, 1);

    await pan.gitStatus(cwd);
    await pan.fileChanges(cwd);
    await pan.listFiles(cwd);
    await pan.branchReview(id);
    touch(cwd);
    await pan.previewFile({ cwd, path: "fix.txt", kind: "unstaged" });
    const { sessions } = await pan.start({ ...child, parentId: id, cwd });
    expect(git(clone, "rev-parse", "here/main")).toBe(main);
    const [next] = sessions;
    touch(next?.cwd ?? "");
    await pan.release(next?.id ?? "");
    expect(existsSync(next?.cwd ?? "")).toBe(false);
    const found = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
    expect([...new Set(found)].toSorted()).toEqual(
      isFork ? [] : ["post-index-change", "reference-transaction"],
    );
  });
}
