import { afterAll, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
} from "node:fs";
import path from "node:path";

import { connectLocal } from "../desktop/connection.ts";
import { connect } from "../src/client/client.ts";
import { Pan } from "../src/core/pan.ts";
import { mcpHttpHandler } from "../src/mcp/server.ts";
import { serve } from "../src/server/server.ts";
import { wire } from "../src/shared/wire.ts";
import type {
  PanEvent,
  Review,
  ReviewPatchRequest,
  ReviewSource,
  SessionInfo,
} from "../src/types.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";

const home = tempHome();
const outside = tempHome("pan-review-");
const { drivers, world } = fakeDrivers();
const { open } = drivers.claude;
/** UNSTARTED ends its turn without reporting a start, REFUSED reports one before it fails, INLINE runs no turn, and HANG one that only an interrupt ends. */
drivers.claude.open = async (opts, sink) => {
  const handle = await open(opts, sink);
  const send = handle.send.bind(handle);
  handle.send = async (input) => {
    if (input.text.includes("INLINE")) {
      return;
    }
    if (input.text.includes("HANG")) {
      sink({ type: "turn", phase: "started", error: null });
      return;
    }
    if (input.text.includes("UNSTARTED")) {
      queueMicrotask(() => sink({ type: "turn", phase: "ended", error: null }));
      return;
    }
    if (input.text.includes("REFUSED")) {
      sink({ type: "turn", phase: "started", error: null });
      sink({ type: "turn", phase: "ended", error: "refused" });
      throw new Error("send failed");
    }
    await send(input);
  };
  return handle;
};
const pan = new Pan({
  config: testConfig(home),
  drivers,
  bridge: (token) => ({ url: "", headers: { token }, instructions: "" }),
});
const token = "review-token";
const server = serve(pan, 0, { token });
const endpoint = { url: `ws://127.0.0.1:${server.port}/ws`, token };

afterAll(async () => {
  await server.stop(true);
  await pan.dispose();
});

function git(cwd: string, ...args: string[]) {
  const run = Bun.spawnSync(
    ["git", "-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args],
    { stderr: "pipe" },
  );
  if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  return run.stdout.toString().trim();
}

async function write(cwd: string, files: Record<string, string | Uint8Array>) {
  for (const [file, content] of Object.entries(files)) {
    await Bun.write(path.join(cwd, file), content);
  }
}

function commitAll(cwd: string, message: string) {
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", message);
  return git(cwd, "rev-parse", "HEAD");
}

let repos = 0;

function emptyRepo() {
  repos += 1;
  const repo = path.join(outside, `repo-${repos}`);
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "commit.gpgsign", "false");
  return repo;
}

const lines = Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n");

async function repository() {
  const repo = emptyRepo();
  await write(repo, {
    ".gitignore": "ignored.txt\n",
    "a.txt": "one\n",
    "gone.txt": "bye\n",
    "old name.txt": `${lines}\n`,
    "sub/keep.txt": "keep\n",
  });
  commitAll(repo, "init");
  return repo;
}

async function patchOf(review: Review, file: string, extra: Partial<ReviewPatchRequest> = {}) {
  const { root, range, files } = review;
  const oldPath = files.find((f) => f.path === file)?.oldPath;
  const req = { root, range, path: file, ...(oldPath && { oldPath }), ...extra };
  const patch = await pan.reviewPatch(req);
  return patch.kind === "text" ? patch.patch : patch.kind;
}

const summary = ({ files }: Review) =>
  files.map((f) => [f.status, f.path, f.additions, f.deletions]);

function looseObjects(repo: string) {
  return git(repo, "count-objects");
}

async function startSession(cwd: string, text: string, extra: object = {}) {
  const { sessions } = await pan.start({ agents: [{ profile: "claude" }], cwd, text, ...extra });
  const [session] = sessions;
  if (!session) throw new Error("no session");
  await pan.wait({ ids: [session.id] });
  return session;
}

async function until(check: () => Promise<boolean>) {
  const deadline = Date.now() + 5000;
  while (!(await check())) {
    if (Date.now() > deadline) {
      throw new Error("timed out waiting");
    }
    await Bun.sleep(5);
  }
}

const turnOf = async (id: string) => pan.review({ kind: "turn", sessionId: id });

/** Runs a turn that edits files once its prompt is answered, after the snapshot of its start. */
async function editingTurn(
  { id, cwd }: SessionInfo,
  files: Record<string, string>,
  send = async () => pan.send({ ids: [id], text: "PERMIT" }),
) {
  await send();
  await until(async () => (await pan.detail(id)).prompts.length === 1);
  await pan.reviewVersion({ kind: "turn", sessionId: id });
  await write(cwd, files);
  const [prompt] = (await pan.detail(id)).prompts;
  await pan.answer({ sessionId: id, promptId: prompt?.id ?? "", optionId: "allow" });
  await pan.wait({ ids: [id] });
}

async function dirty(repo: string) {
  await write(repo, {
    "a.txt": "two\n",
    "staged.txt": "staged\n",
    "ignored.txt": "secret\n",
    "sub/ünträcked *.txt": "fresh\n",
    "image.bin": new Uint8Array([0, 1, 2, 0]),
  });
  rmSync(path.join(repo, "gone.txt"));
  renameSync(path.join(repo, "old name.txt"), path.join(repo, "new name.txt"));
  git(repo, "add", "staged.txt");
}

test("uncommitted changes of every kind are reviewed for the whole repository from a subfolder", async () => {
  const repo = await repository();
  await dirty(repo);

  const review = await pan.review({ kind: "uncommitted", cwd: path.join(repo, "sub") });

  expect(review.root).toBe(git(repo, "rev-parse", "--show-toplevel"));
  expect(review.files).toEqual([
    { path: "a.txt", status: "modified", additions: 1, deletions: 1, binary: false },
    { path: "gone.txt", status: "deleted", additions: 0, deletions: 1, binary: false },
    { path: "image.bin", status: "added", additions: 0, deletions: 0, binary: true },
    {
      path: "new name.txt",
      oldPath: "old name.txt",
      status: "renamed",
      additions: 0,
      deletions: 0,
      binary: false,
    },
    { path: "staged.txt", status: "added", additions: 1, deletions: 0, binary: false },
    { path: "sub/ünträcked *.txt", status: "added", additions: 1, deletions: 0, binary: false },
  ]);
  expect(await patchOf(review, "a.txt")).toContain("@@ -1 +1 @@\n-one\n+two\n");
  expect(await patchOf(review, "sub/ünträcked *.txt")).toContain("@@ -0,0 +1 @@\n+fresh\n");
  expect(await patchOf(review, "new name.txt")).toContain("rename from old name.txt");
  expect(await patchOf(review, "image.bin")).toBe("binary");
});

test("a review leaves the index, stash, HEAD and files alone, and its patches survive later edits", async () => {
  const repo = await repository();
  await write(repo, { "a.txt": "stashed\n" });
  git(repo, "stash");
  await dirty(repo);
  const state = () => [
    statSync(path.join(repo, ".git/index")).mtimeMs,
    git(repo, "ls-files", "--stage"),
    git(repo, "stash", "list", "--format=%H"),
    git(repo, "rev-parse", "HEAD"),
    git(repo, "--no-optional-locks", "status", "--porcelain", "-uall"),
  ];
  const before = state();

  const review = await pan.review({ kind: "uncommitted", cwd: repo });

  expect(state()).toEqual(before);
  await write(repo, { "a.txt": "three\n" });
  expect(await patchOf(review, "a.txt")).toContain("+two");
});

test("a repository without commits shows every file as added", async () => {
  const repo = emptyRepo();
  await write(repo, { "a.txt": "one\n" });
  const source: ReviewSource = { kind: "uncommitted", cwd: repo };
  const review = await pan.review(source);
  expect(summary(review)).toEqual([["added", "a.txt", 1, 0]]);
  expect(await pan.reviewVersion(source)).toBe(review.version);
  await expect(pan.review({ kind: "branch", cwd: repo })).rejects.toThrow("no commits");
});

test("files git can't read are named and don't hide the others, in a merge conflict too", async () => {
  const repo = await repository();
  git(repo, "checkout", "-q", "-b", "other");
  await write(repo, { "sub/keep.txt": "theirs\n" });
  commitAll(repo, "theirs");
  git(repo, "checkout", "-q", "main");
  await write(repo, { "sub/keep.txt": "ours\n" });
  commitAll(repo, "ours");
  expect(() => git(repo, "merge", "other")).toThrow();
  await write(repo, { "a.txt": "two\n", "locked.txt": "x\n" });
  chmodSync(path.join(repo, "locked.txt"), 0o000);
  chmodSync(path.join(repo, "sub/keep.txt"), 0o000);
  git(repo, "init", "-q", "nested");

  const review = await pan.review({ kind: "uncommitted", cwd: repo });

  expect(summary(review)).toEqual([["modified", "a.txt", 1, 1]]);
  expect(review.unreadable.toSorted()).toEqual(["locked.txt", "nested", "sub/keep.txt"]);
});

test("files whose required clean filter fails are named and don't hide the others, in turns too", async () => {
  const repo = await repository();
  await write(repo, { ".gitattributes": "*.req filter=req\n", "t.req": "one\n", "ok.req": "ok\n" });
  const config = (script: string) => git(repo, "config", "filter.req.clean", script);
  config("cat");
  git(repo, "config", "filter.req.required", "true");
  commitAll(repo, "filtered");
  config("sh -c 'grep -v bad'");
  await write(repo, {
    "a.txt": "two\n",
    "t.req": "bad\n",
    "new one.req": "bad\n",
    "ok.req": "OK\n",
  });
  const source: ReviewSource = { kind: "uncommitted", cwd: repo };

  const review = await pan.review(source);

  expect(summary(review)).toEqual([
    ["modified", "a.txt", 1, 1],
    ["modified", "ok.req", 1, 1],
  ]);
  expect(review.unreadable.toSorted()).toEqual(["new one.req", "t.req"]);
  expect(await pan.reviewVersion(source)).toBe(review.version);
  const session = await startSession(repo, "hi");
  await editingTurn(session, { "agent.txt": "one\n" });
  expect(summary(await turnOf(session.id))).toEqual([["added", "agent.txt", 1, 0]]);
});

test("a failing required clean filter is named in a repository that has no index yet", async () => {
  const repo = emptyRepo();
  git(repo, "config", "filter.req.clean", "false");
  git(repo, "config", "filter.req.required", "true");
  await write(repo, { ".gitattributes": "*.req filter=req\n", "a.txt": "1\n", "bad.req": "x\n" });
  const review = await pan.review({ kind: "uncommitted", cwd: repo });
  expect(summary(review)).toEqual([
    ["added", ".gitattributes", 1, 0],
    ["added", "a.txt", 1, 0],
  ]);
  expect(review.unreadable).toEqual(["bad.req"]);
  const session = await startSession(repo, "hi");
  await editingTurn(session, { "agent.txt": "one\n" });
  expect(summary(await turnOf(session.id))).toEqual([["added", "agent.txt", 1, 0]]);
});

test("a file left as it was doesn't fail the review when its required clean filter does", async () => {
  const repo = await repository();
  await write(repo, { ".gitattributes": "*.req filter=req\n", "t.req": "bad\n" });
  git(repo, "config", "filter.req.clean", "cat");
  git(repo, "config", "filter.req.required", "true");
  commitAll(repo, "filtered");
  git(repo, "config", "filter.req.clean", "sh -c 'grep -v bad'");
  await write(repo, { "a.txt": "two\n", "t.req": "bad\n" });
  const review = await pan.review({ kind: "uncommitted", cwd: repo });
  expect(summary(review)).toEqual([["modified", "a.txt", 1, 1]]);
});

test("a tracked folder replaced by a file is reviewed, and has a version", async () => {
  const repo = await repository();
  rmSync(path.join(repo, "sub"), { recursive: true });
  await write(repo, { sub: "now a file\n" });
  const source: ReviewSource = { kind: "uncommitted", cwd: repo };
  const review = await pan.review(source);
  expect(summary(review)).toEqual([
    ["added", "sub", 1, 0],
    ["deleted", "sub/keep.txt", 0, 1],
  ]);
  expect(await pan.reviewVersion(source)).toBe(review.version);
});

async function huge(repo: string, file: string) {
  await write(repo, { [file]: "x" });
  truncateSync(path.join(repo, file), 50 * 1024 * 1024);
}

test("huge new files are listed as large without being stored, added with intent or not", async () => {
  const repo = await repository();
  await huge(repo, "dump.sql");
  await huge(repo, "intent.sql");
  git(repo, "add", "-N", "intent.sql");

  const review = await pan.review({ kind: "uncommitted", cwd: repo });

  expect(review.files).toEqual(
    ["dump.sql", "intent.sql"].map((file) => ({
      path: file,
      status: "added",
      additions: 0,
      deletions: 0,
      binary: false,
    })),
  );
  for (const { path: file } of review.files) {
    expect(await patchOf(review, file)).toBe("large");
    const blob = git(repo, "rev-parse", `${review.range.to}:${file}`);
    expect(Number(git(repo, "cat-file", "-s", blob))).toBeLessThan(200);
  }
});

test("a huge untracked file deleted during a turn has no line counts", async () => {
  const repo = await repository();
  await huge(repo, "dump.sql");
  const { id } = await startSession(repo, "hi");
  expect(summary(await turnOf(id))).toEqual([]);
  rmSync(path.join(repo, "dump.sql"));
  const review = await pan.review({ kind: "turn", sessionId: id });
  expect(summary(review)).toEqual([["deleted", "dump.sql", 0, 0]]);
  expect(await patchOf(review, "dump.sql")).toBe("large");
});

test("a huge file in place of a link is large", async () => {
  const repo = await repository();
  symlinkSync("a.txt", path.join(repo, "link"));
  commitAll(repo, "link");
  git(repo, "rm", "-q", "link");
  await huge(repo, "link");
  const review = await pan.review({ kind: "uncommitted", cwd: repo });
  expect(await patchOf(review, "link")).toBe("large");
});

test("text that reads like the stand-in for a huge file is shown as text", async () => {
  const repo = await repository();
  await huge(repo, "dump.sql");
  const { range } = await pan.review({ kind: "uncommitted", cwd: repo });
  const standIn = git(repo, "cat-file", "blob", `${range.to}:dump.sql`);
  rmSync(path.join(repo, "dump.sql"));
  await write(repo, { "a.txt": `one\n${standIn}\n` });
  expect(await patchOf(await pan.review({ kind: "uncommitted", cwd: repo }), "a.txt")).toContain(
    `+${standIn}`,
  );
  const commit = commitAll(repo, "quote it");
  const review = await pan.review({ kind: "commit", cwd: repo, commit });
  expect(await patchOf(review, "a.txt")).toContain(`+${standIn}`);
});

test("untracked files outside a sparse checkout are reviewed, whatever their size", async () => {
  const repo = await repository();
  await write(repo, { "out/tracked.txt": "x\n" });
  commitAll(repo, "outside");
  git(repo, "sparse-checkout", "set", "--cone", "sub");
  await write(repo, { "out/small.txt": "small\n" });
  await huge(repo, "out/huge.sql");
  const review = await pan.review({ kind: "uncommitted", cwd: repo });
  expect(summary(review)).toEqual([
    ["added", "out/huge.sql", 0, 0],
    ["added", "out/small.txt", 1, 0],
  ]);
  expect(review.unreadable).toEqual([]);
});

test("a patch too long to show is large", async () => {
  const repo = await repository();
  await write(repo, { "long.txt": `${"0123456789".repeat(10)}\n`.repeat(30_000) });
  const review = await pan.review({ kind: "uncommitted", cwd: repo });
  expect(summary(review)).toEqual([["added", "long.txt", 30_000, 0]]);
  expect(await patchOf(review, "long.txt")).toBe("large");
});

test("whitespace changes can be left out of a patch", async () => {
  const repo = await repository();
  await write(repo, { "a.txt": "  one\n" });
  const review = await pan.review({ kind: "uncommitted", cwd: repo });
  expect(await patchOf(review, "a.txt")).toContain("+  one");
  expect(await patchOf(review, "a.txt", { ignoreWhitespace: true })).not.toContain("+  one");
});

test("patch requests take only object ids and literal paths", async () => {
  const repo = await repository();
  await write(repo, { "a.txt": "two\n" });
  const review = await pan.review({ kind: "uncommitted", cwd: repo });
  expect(await patchOf(review, "*.txt")).toBe("");
  const { from } = review.range;
  for (const to of ["HEAD", "--output=x", `${from}^`]) {
    await expect(patchOf(review, "a.txt", { range: { from, to } })).rejects.toThrow("object id");
  }
  await expect(patchOf(review, "")).rejects.toThrow("path");
});

test("a patch holds the requested file alone when a folder has its name", async () => {
  const repo = await repository();
  await write(repo, { foo: `${lines}\n`, auth: `auth\n${lines}\n` });
  commitAll(repo, "files");
  rmSync(path.join(repo, "foo"));
  rmSync(path.join(repo, "auth"));
  await write(repo, {
    bar: `${lines}\nmore\n`,
    "foo/bin.dat": new Uint8Array([0, 1, 2]),
    "auth/index": `auth\n${lines}\nmore\n`,
    "auth/helper": "helper\n",
    "odd [1]*\\\n": "odd\n",
  });
  const review = await pan.review({ kind: "uncommitted", cwd: repo });
  expect(await patchOf(review, "bar")).toContain("rename from foo");
  const moved = await patchOf(review, "auth/index");
  expect(moved).toContain("rename from auth");
  expect(moved).not.toContain("helper");
  expect(await patchOf(review, "foo")).toContain("-line 19");
  expect(await patchOf(review, "odd [1]*\\\n")).toContain("+odd");
});

test("a branch is reviewed from where it left the default branch, or the base asked for", async () => {
  const repo = await repository();
  git(repo, "checkout", "-q", "-b", "feat/one");
  await write(repo, { "a.txt": "two\n" });
  const one = commitAll(repo, "one");
  git(repo, "checkout", "-q", "-b", "feat/two");
  await write(repo, { "b.txt": "b\n" });
  commitAll(repo, "two");
  git(repo, "checkout", "-q", "main");
  await write(repo, { "main.txt": "moved\n" });
  commitAll(repo, "main moves");
  git(repo, "checkout", "-q", "feat/two");
  await write(repo, { "draft.txt": "uncommitted\n" });

  const review = await pan.review({ kind: "branch", cwd: repo });
  expect(review.source).toEqual({ kind: "branch", cwd: repo, base: "main" });
  expect(summary(review)).toEqual([
    ["modified", "a.txt", 1, 1],
    ["added", "b.txt", 1, 0],
  ]);
  const stacked = await pan.review({ kind: "branch", cwd: repo, base: "feat/one" });
  expect(stacked.range.from).toBe(one);
  expect(summary(stacked)).toEqual([["added", "b.txt", 1, 0]]);
  await expect(pan.review({ kind: "branch", cwd: repo, base: "nope" })).rejects.toThrow("nope");
});

test("a Pan worktree's branch is reviewed from its recorded starting commit", async () => {
  const repo = await repository();
  git(repo, "checkout", "-q", "-b", "feat/base");
  await write(repo, { "base.txt": "base\n" });
  const baseCommit = commitAll(repo, "base");
  const { cwd } = await startSession(repo, "hi", { worktree: "worktree" });
  await write(cwd, { "a.txt": "two\n" });
  commitAll(cwd, "edit a");

  const review = await pan.review({ kind: "branch", cwd });

  expect(review.source).toEqual({ kind: "branch", cwd, base: baseCommit });
  expect(summary(review)).toEqual([["modified", "a.txt", 1, 1]]);
});

test("a commit is reviewed against its first parent, a root commit against nothing", async () => {
  const repo = await repository();
  const root = git(repo, "rev-parse", "HEAD");
  await write(repo, { "a.txt": "two\n" });
  const commit = commitAll(repo, "edit");

  const review = await pan.review({ kind: "commit", cwd: repo, commit: commit.slice(0, 8) });
  expect(review.source).toEqual({ kind: "commit", cwd: repo, commit });
  expect(summary(review)).toEqual([["modified", "a.txt", 1, 1]]);
  expect(await pan.reviewVersion(review.source)).toBe(review.version);
  const first = await pan.review({ kind: "commit", cwd: repo, commit: root });
  expect(first.files.map((f) => f.status)).toEqual(Array(5).fill("added"));
  for (const bad of ["nope", "^HEAD"]) {
    await expect(pan.review({ kind: "commit", cwd: repo, commit: bad })).rejects.toThrow(bad);
    await expect(pan.review({ kind: "branch", cwd: repo, base: bad })).rejects.toThrow(bad);
  }
});

test("the version changes with an edit that keeps size and status, and reading it stores nothing", async () => {
  const repo = await repository();
  await write(repo, { "a.txt": "two\n", "new.txt": "one\n" });
  const source: ReviewSource = { kind: "uncommitted", cwd: repo };
  const { version } = await pan.review(source);
  expect(await pan.reviewVersion(source)).toBe(version);

  await write(repo, { "new.txt": "six\n" });

  const stored = looseObjects(repo);
  expect(await pan.reviewVersion(source)).not.toBe(version);
  expect(looseObjects(repo)).toBe(stored);
  expect(await patchOf(await pan.review(source), "new.txt")).toContain("+six");
});

test("the version changes with each commit in a submodule or an untracked nested repository", async () => {
  const library = await repository();
  const repo = await repository();
  git(repo, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", library, "module");
  commitAll(repo, "module");
  git(repo, "config", "diff.ignoreSubmodules", "all");
  git(repo, "init", "-q", "nested");
  const source: ReviewSource = { kind: "uncommitted", cwd: repo };
  for (const folder of ["module", "nested"].map((name) => path.join(repo, name))) {
    const versions: string[] = [];
    for (const text of ["1\n", "2\n", "3\n"]) {
      await write(folder, { "deep/x.txt": text });
      commitAll(folder, text);
      const { version } = await pan.review(source);
      expect(await pan.reviewVersion(source)).toBe(version);
      versions.push(version);
    }
    expect(new Set(versions).size).toBe(3);
  }
});

test("a turn shows only what changed since its prompt was sent", async () => {
  const repo = await repository();
  await write(repo, { "a.txt": "mine\n" });
  const session = await startSession(repo, "hi");
  const source: ReviewSource = { kind: "turn", sessionId: session.id };

  await editingTurn(session, { "agent.txt": "one\n" });
  const review = await pan.review(source);
  expect(summary(review)).toEqual([["added", "agent.txt", 1, 0]]);
  expect(await pan.reviewVersion(source)).toBe(review.version);

  await editingTurn(session, { "agent.txt": "two\n" });
  expect(await pan.reviewVersion(source)).not.toBe(review.version);
  expect(await patchOf(await pan.review(source), "agent.txt")).toContain("-one\n+two");

  await pan.send({ ids: [session.id], text: "nothing" });
  expect(summary(await pan.review(source))).toEqual([]);
});

test("a turn the provider starts itself is reviewed from its own start; compacting is no turn", async () => {
  const repo = await repository();
  const session = await startSession(repo, "hi");
  const { id } = session;
  await editingTurn(session, { "agent.txt": "one\n" });
  await pan.runCommand({ id, name: "compact", args: "" });
  await pan.wait({ ids: [id] });
  expect(summary(await turnOf(id))).toEqual([["added", "agent.txt", 1, 0]]);

  world.sinks.get(id)?.({ type: "turn", phase: "started", error: null });
  expect(summary(await turnOf(id))).toEqual([]);
  await write(repo, { "a.txt": "two\n" });
  expect(summary(await turnOf(id))).toEqual([["modified", "a.txt", 1, 1]]);
  world.sinks.get(id)?.({ type: "turn", phase: "ended", error: null });
});

/** Adding `*.slow` takes `seconds`, and so does a snapshot that has to read it. */
async function slowRepository(seconds: number) {
  const repo = await repository();
  await write(repo, { ".gitattributes": "*.slow filter=slow\n" });
  commitAll(repo, "attributes");
  git(repo, "config", "filter.slow.clean", `sh -c 'sleep ${seconds}; cat'`);
  await write(repo, { "x.slow": "x\n" });
  return repo;
}

function sentTo(id: string) {
  return world.sent.filter((s) => id.endsWith(s.nativeId)).map((s) => s.text);
}

test("messages never wait for a snapshot; one that takes too long leaves its turn without a review", async () => {
  const repo = await slowRepository(8);
  const started = performance.now();
  const { id } = await startSession(repo, "hi");
  await pan.send({ ids: [id], text: "FAST more" });
  expect(performance.now() - started).toBeLessThan(1500);
  expect(sentTo(id)).toEqual(["hi", "FAST more"]);
  await expect(turnOf(id)).rejects.toThrow("no snapshot");
}, 20_000);

test("a refused message or command keeps the last turn's review", async () => {
  const session = await startSession(await repository(), "hi");
  await editingTurn(session, { "agent.txt": "one\n" });
  for (const text of ["BADSEND", "REFUSED"]) {
    await expect(pan.send({ ids: [session.id], text })).rejects.toThrow("send failed");
    expect(summary(await turnOf(session.id))).toEqual([["added", "agent.txt", 1, 0]]);
  }
  const command = { id: session.id, name: "review", args: "REFUSED" };
  await expect(pan.runCommand(command)).rejects.toThrow("send failed");
  expect(summary(await turnOf(session.id))).toEqual([["added", "agent.txt", 1, 0]]);
});

test("a turn interrupted right after its message was sent has its own review, and so has the next", async () => {
  const session = await startSession(await slowRepository(0.3), "hi");
  const { id } = session;
  await editingTurn(session, { "agent.txt": "one\n" });
  await pan.send({ ids: [id], text: "HANG" });
  await pan.interrupt(id);
  expect(summary(await turnOf(id))).toEqual([]);
  await editingTurn(session, { "agent.txt": "two\n" });
  expect(summary(await turnOf(id))).toEqual([["modified", "agent.txt", 1, 1]]);
}, 20_000);

test("a session can be released right after a message was sent", async () => {
  const { id } = await startSession(await slowRepository(0.3), "hi");
  await pan.send({ ids: [id], text: "last" });
  await pan.release(id);
  expect(sentTo(id)).toEqual(["hi", "last"]);
  await expect(turnOf(id)).rejects.toThrow("not running");
}, 20_000);

test("a command's turn has its own review; a command that runs no turn leaves the session idle", async () => {
  const session = await startSession(await repository(), "hi");
  const { id } = session;
  await editingTurn(session, { "a.txt": "two\n" });
  const command = async () => pan.runCommand({ id, name: "review", args: "PERMIT" });
  await editingTurn(session, { "agent.txt": "one\n" }, command);
  expect(summary(await turnOf(id))).toEqual([["added", "agent.txt", 1, 0]]);

  await pan.runCommand({ id, name: "review", args: "INLINE" });
  expect(summary(await turnOf(id))).toEqual([["added", "agent.txt", 1, 0]]);
  await pan.send({ ids: [id], text: "next", delivery: "queue" });
  expect(sentTo(id).at(-1)).toBe("next");
});

test("a turn that ends without reporting a start doesn't leak into the next one's review", async () => {
  const repo = await repository();
  const session = await startSession(repo, "hi");
  const { id } = session;
  await pan.send({ ids: [id], text: "UNSTARTED" });
  expect(summary(await turnOf(id))).toEqual([]);
  await write(repo, { "a.txt": "two\n" });
  expect(summary(await turnOf(id))).toEqual([["modified", "a.txt", 1, 1]]);
  await editingTurn(session, { "agent.txt": "one\n" });
  expect(summary(await turnOf(id))).toEqual([["added", "agent.txt", 1, 0]]);
});

test("folders outside git and sessions without a turn are refused clearly", async () => {
  const cwd = path.join("/tmp", `pan-review-${process.pid}`);
  mkdirSync(cwd, { recursive: true });
  try {
    const refused = "not a git repository";
    await expect(pan.review({ kind: "uncommitted", cwd })).rejects.toThrow(refused);
    const { id } = await startSession(cwd, "hi");
    await expect(pan.review({ kind: "turn", sessionId: id })).rejects.toThrow(refused);
    await expect(pan.reviewVersion({ kind: "turn", sessionId: id })).rejects.toThrow(refused);
  } finally {
    rmSync(cwd, { recursive: true });
  }
  await expect(pan.review({ kind: "turn", sessionId: "claude:none" })).rejects.toThrow(
    "no snapshot",
  );
});

interface ToolReply {
  result: { content: { text: string }[]; isError?: boolean };
}

async function showReview(args: object) {
  const bridge = world.opened.at(-1)?.bridge?.headers["token"] ?? "";
  const request = new Request("http://pan/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id: 1,
      method: "tools/call",
      params: { name: "show_review", arguments: args },
    }),
  });
  const response = await mcpHttpHandler(pan)(request, bridge);
  const { result } = wire<ToolReply>(await response.json());
  return { text: result.content[0]?.text ?? "", failed: result.isError === true };
}

/** `run` gets a reader of the review events that reached the client so far. */
async function withDesktop(run: (shown: () => Promise<PanEvent[]>) => Promise<void>) {
  const events: PanEvent[] = [];
  const client = await connectLocal(async () => endpoint);
  client.subscribe((event) => event.type === "review" && events.push(event));
  try {
    await run(async () => {
      await client.version();
      return events;
    });
  } finally {
    client.close();
  }
}

test("show_review opens the caller's uncommitted changes on a desktop client, with notes", async () => {
  const repo = await repository();
  const { id } = await startSession(path.join(repo, "sub"), "hi");
  await write(repo, { "a.txt": "two\n", "b.txt": "b\n" });
  const note = { path: "a.txt", side: "old", line: 1, text: "was one" };

  await withDesktop(async (shown) => {
    expect((await showReview({ files: ["a.txt"], notes: [note] })).text).toBe("Opened 1 file.");
    expect(await shown()).toEqual([
      {
        type: "review",
        sessionId: id,
        source: { kind: "uncommitted", cwd: path.join(repo, "sub") },
        files: ["a.txt"],
        notes: [{ path: "a.txt", side: "old", startLine: 1, line: 1, text: "was one" }],
      },
    ]);
  });
});

test("show_review takes blank options as absent, each file once, and names files left out", async () => {
  const repo = await repository();
  await startSession(repo, "hi");
  await write(repo, { "a.txt": "two\n", "locked.txt": "x\n" });
  chmodSync(path.join(repo, "locked.txt"), 0o000);
  await withDesktop(async (shown) => {
    const blank = { base: "", commit: null, source: null, notes: null };
    const { text } = await showReview({ ...blank, files: ["a.txt", "a.txt"] });
    expect(text).toStartWith("Opened 1 file.");
    expect(text).toContain("locked.txt");
    await showReview({ base: null, commit: " " });
    expect(await shown()).toMatchObject([
      { source: { kind: "uncommitted" }, files: ["a.txt"] },
      { source: { kind: "uncommitted" }, files: [] },
    ]);
  });
});

test("show_review falls back to the branch once everything is committed", async () => {
  const repo = await repository();
  await startSession(repo, "hi");
  await withDesktop(async (shown) => {
    expect((await showReview({})).text).toBe("No changes to show.");
    git(repo, "checkout", "-q", "-b", "feat/one");
    await write(repo, { "a.txt": "two\n", "b.txt": "b\n" });
    commitAll(repo, "one");
    expect((await showReview({})).text).toBe("Opened 2 files.");
    git(repo, "init", "-q", "nested");
    const { text } = await showReview({});
    expect(text).toStartWith("Opened 2 files.");
    expect(text).toContain("nested");
    const branch = { source: { kind: "branch", base: "main" }, files: [] };
    expect(await shown()).toMatchObject([branch, branch]);
  });
});

test("show_review says that changes could not be read when it has nothing else to show", async () => {
  for (const repo of [await repository(), emptyRepo()]) {
    await startSession(repo, "hi");
    await write(repo, { "locked.txt": "x\n" });
    chmodSync(path.join(repo, "locked.txt"), 0o000);
    const { text } = await showReview({});
    expect(text).toContain("could not be read: locked.txt");
    expect(text).not.toContain("No changes");
  }
});

test("show_review says that a turn changed nothing, and points to uncommitted changes", async () => {
  const repo = await repository();
  const { id } = await startSession(repo, "hi");
  expect((await showReview({ source: "turn" })).text).toBe("This turn changed nothing.");
  await write(repo, { "a.txt": "two\n", "b.txt": "b\n" });
  await pan.send({ ids: [id], text: "show me" });
  const note = { path: "a.txt", side: "new", line: 1, text: "?" };
  for (const args of [{}, { files: ["a.txt"] }, { notes: [note] }]) {
    const { text } = await showReview({ source: "turn", ...args });
    expect(text).toStartWith("This turn changed nothing. There are uncommitted changes in 2 files");
  }
});

test("show_review refuses notes on lines outside the diff and names the lines it shows", async () => {
  const repo = await repository();
  const long = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
  await write(repo, { "long.txt": `${long.join("\n")}\n` });
  commitAll(repo, "long");
  const edited = long.toSpliced(29, 1).with(4, "changed");
  await write(repo, {
    "long.txt": `${edited.join("\n")}\n`,
    "b.txt": "b\n",
    "image.bin": new Uint8Array([0, 1, 2]),
  });
  await startSession(repo, "hi");
  const note = (file: string, side: string, line: number) =>
    showReview({ notes: [{ path: file, side, line, text: "?" }] });

  await withDesktop(async (shown) => {
    expect(await note("long.txt", "new", 20)).toEqual({
      failed: true,
      text: expect.stringContaining("long.txt new 20 (lines in the diff: 2-8, 27-32)"),
    });
    expect((await note("long.txt", "old", 34)).text).toContain("(lines in the diff: 2-8, 27-33)");
    expect((await note("b.txt", "old", 1)).text).toContain("b.txt old 1 (lines in the diff: none)");
    expect((await note("image.bin", "new", 1)).text).toContain("none");
    expect(await shown()).toEqual([]);
    for (const [side, line] of [
      ["new", 5],
      ["new", 32],
      ["old", 30],
      ["old", 33],
    ] as const) {
      expect((await note("long.txt", side, line)).failed).toBe(false);
    }
  });
});

test("a note over several lines has to fit in one hunk and can't end before it starts", async () => {
  const repo = await repository();
  const long = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
  await write(repo, { "long.txt": `${long.join("\n")}\n` });
  commitAll(repo, "long");
  const edited = long.with(4, "five").with(29, "thirty");
  await write(repo, { "long.txt": `${edited.join("\n")}\n` });
  const { id: sessionId } = await startSession(repo, "hi");
  const show = async (startLine: number, line: number) => {
    const note = { path: "long.txt", side: "new", startLine, line, text: "?" } as const;
    return pan.showReview({ sessionId, files: [], notes: [note] });
  };
  await withDesktop(async () => {
    expect((await show(3, 6)).shown).toBe(true);
    for (const [startLine, line] of [
      [50, 5],
      [6, 3],
      [5, 30],
    ] as const) {
      const message = `long.txt new ${startLine}-${line} (lines in the diff: 2-8, 27-33)`;
      await expect(show(startLine, line)).rejects.toThrow(message);
    }
  });
});

test("the user's diff settings don't change what a review shows", async () => {
  const repo = await repository();
  const content = (name: string) =>
    Array.from({ length: 20 }, (_, i) => `${name} ${i}\n\n`).join("");
  const names = ["one", "two", "three"];
  for (const name of names) await write(repo, { [`${name}.txt`]: content(name) });
  commitAll(repo, "names");
  for (const name of names) {
    rmSync(path.join(repo, `${name}.txt`));
    await write(repo, { [`${name}-moved.txt`]: `${content(name)}more\n` });
  }
  git(repo, "config", "diff.renameLimit", "1");
  git(repo, "config", "diff.suppressBlankEmpty", "true");
  const { root, range, files } = await pan.review({ kind: "uncommitted", cwd: repo });
  expect(files.map((f) => [f.status, f.oldPath])).toEqual(
    ["one", "three", "two"].map((name) => ["renamed", `${name}.txt`]),
  );
  const patch = await pan.reviewPatch({ root, range, path: "one-moved.txt", oldPath: "one.txt" });
  expect(patch).toMatchObject({ kind: "text", patch: expect.stringContaining("one 19\n \n+more") });
});

test("show_review says when no desktop client is connected", async () => {
  const repo = await repository();
  await startSession(repo, "hi");
  await write(repo, { "a.txt": "two\n" });
  const other = await connect(endpoint);
  const seen: PanEvent[] = [];
  other.subscribe((event) => seen.push(event));
  try {
    expect((await showReview({})).text).toContain("no Pan desktop client is connected");
    await other.version();
    expect(seen.filter((event) => event.type === "review")).toEqual([]);
  } finally {
    other.close();
  }
});

test("show_review refuses bad input and names files outside the review", async () => {
  const repo = await repository();
  await startSession(repo, "hi");
  await write(repo, { "a.txt": "two\n", "b.txt": "b\n" });
  const bad = [
    { args: { source: "pr" }, says: "source" },
    { args: { source: "commit" }, says: "commit" },
    { args: { files: ["gone.txt"] }, says: "gone.txt" },
    { args: { notes: [{ path: "x.txt", side: "new", line: 1, text: "?" }] }, says: "x.txt" },
    { args: { notes: [{ path: "a.txt", side: "new", line: 0, text: "?" }] }, says: "line" },
    { args: { files: "a.txt" }, says: "files must be" },
    { args: { notes: { path: "a.txt", side: "new", line: 1, text: "?" } }, says: "notes must be" },
    {
      args: { files: ["a.txt"], notes: [{ path: "b.txt", side: "new", line: 1, text: "?" }] },
      says: "b.txt",
    },
  ];
  for (const { args, says } of bad) {
    const { text, failed } = await showReview(args);
    expect(failed).toBe(true);
    expect(text).toContain(says);
  }
});
