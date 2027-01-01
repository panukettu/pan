import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { connectLocal } from "../desktop/connection.ts";
import { Pan } from "../src/core/pan.ts";
import { mcpHttpHandler } from "../src/mcp/server.ts";
import { serve } from "../src/server/server.ts";
import { wire } from "../src/shared/wire.ts";
import type { PanEvent, Review, ReviewSource } from "../src/types.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";
import { account, fakeGitHub, git, pull } from "./fake-github.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const [ada, bob, eve] = [account("ada"), account("bob"), account("eve")];
const github = await fakeGitHub({ accounts: [ada, bob, eve], active: "ada", ids: 0, pulls: [] });
const home = tempHome();
const work = tempHome();
const open = () => new Pan({ config: testConfig(home), drivers: fakeDrivers().drivers });
const pan = open();

const source = (login = "ada"): ReviewSource => ({
  kind: "pr",
  pr: { login, owner: "acme", repo: "app", number: 1 },
});
const cache = path.join(home, "github/acme/app.git");

async function write(files: Record<string, string | Uint8Array>) {
  for (const [file, content] of Object.entries(files)) {
    await Bun.write(path.join(work, file), content);
  }
}

function commit(message: string) {
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", message);
  return git(work, "rev-parse", "HEAD");
}

const bare = path.join(github.root, "acme/app.git");

function push(ref: string) {
  git(work, "push", "-q", "-f", bare, `HEAD:${ref}`);
}

const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
const oids: Record<string, string> = {};

/** `main` moves on after the branch leaves it, and the pull request's own branch is only in the fork. */
beforeAll(async () => {
  mkdirSync(path.dirname(bare), { recursive: true });
  git(path.dirname(bare), "init", "-q", "--bare", bare);
  git(bare, "config", "uploadpack.allowFilter", "true");
  git(bare, "config", "uploadpack.allowAnySHA1InWant", "true");
  git(work, "init", "-q", "-b", "main");
  await write({ "long.txt": lines.join("\n"), "old.txt": lines.join("\n"), "gone.txt": "x\n" });
  await write({ "image.bin": new Uint8Array([0, 1]) });
  oids["start"] = commit("start");
  await write({ "main.txt": "only on main\n" });
  oids["base"] = commit("main moves on");
  push("refs/heads/main");
  git(work, "checkout", "-q", "-b", "feat/one", oids["start"]);
  git(work, "mv", "old.txt", "new name.txt");
  git(work, "rm", "-q", "gone.txt");
  await write({
    "new name.txt": lines.with(0, "changed").join("\n"),
    "image.bin": new Uint8Array([0, 2]),
  });
  oids["first"] = commit("first");
  await write({
    "long.txt": lines.with(4, "five").with(11, "twelve").join("\n"),
    "huge.txt": "0123456789\n".repeat(300_000),
  });
  oids["head"] = commit("second");
  push("refs/pull/1/head");
  const at = (name: string) => oids[name] ?? "";
  await github.change((state) => {
    state.pulls = [
      pull(1, {
        author: "bob",
        headOwner: null,
        head: at("head"),
        base: at("base"),
        mergeBase: at("start"),
        commits: [
          { oid: at("first"), subject: "first", parent: at("start") },
          { oid: at("head"), subject: "second", parent: at("first") },
        ],
      }),
    ];
  });
});

afterAll(async () => {
  await pan.dispose();
  await github.close();
});

const summary = ({ files }: Review) =>
  files.map((f) => [f.status, f.path, f.additions, f.deletions, f.binary]);

test("a pull request from a deleted fork is reviewed from where it left its base, and patches need no network", async () => {
  const review = await pan.review(source());
  expect(review.range).toEqual({ from: oids["start"] ?? "", to: oids["head"] ?? "" });
  expect(summary(review)).toEqual([
    ["deleted", "gone.txt", 0, 1, false],
    ["added", "huge.txt", 300_000, 0, false],
    ["modified", "image.bin", 0, 0, true],
    ["modified", "long.txt", 2, 2, false],
    ["renamed", "new name.txt", 1, 1, false],
  ]);
  expect(await pan.reviewVersion(source())).toBe(review.version);

  expect(github.gitRequests()).toBeGreaterThan(0);
  await pan.switchGitHub("bob");
  const before = [github.calls().length, github.gitRequests()];
  const patch = async (file: string, extra: object = {}) =>
    pan.reviewPatch({ root: review.root, range: review.range, path: file, ...extra });
  const renamed = await patch("new name.txt", { oldPath: "old.txt" });
  expect(renamed).toMatchObject({ kind: "text", patch: expect.stringContaining("+changed") });
  expect(await patch("image.bin")).toEqual({ kind: "binary" });
  expect(await patch("huge.txt")).toEqual({ kind: "large" });
  expect(await patch("long.txt", { ignoreWhitespace: true })).toMatchObject({ kind: "text" });
  expect([github.calls().length, github.gitRequests()]).toEqual(before);
  await pan.switchGitHub("ada");
});

test("changes seven lines apart are one hunk, as on GitHub", async () => {
  const { root, range } = await pan.review(source());
  const patch = await pan.reviewPatch({ root, range, path: "long.txt" });
  const hunks = patch.kind === "text" ? patch.patch.match(/^@@.*@@/gmu) : null;
  expect(hunks).toEqual(["@@ -2,14 +2,14 @@"]);
});

test("one commit of a pull request is compared with its parent", async () => {
  const review = await pan.review({ ...source(), commit: oids["first"] } as ReviewSource);
  expect(review.range).toEqual({ from: oids["start"] ?? "", to: oids["first"] ?? "" });
  expect(review.files.map((f) => f.path)).toEqual(["gone.txt", "image.bin", "new name.txt"]);
  const unknown = { ...source(), commit: "e".repeat(40) } as ReviewSource;
  await expect(pan.review(unknown)).rejects.toThrow("unknown commit");
});

test("the version changes with a push, and reading it fetches nothing", async () => {
  const { version, range } = await pan.review(source());
  await write({ "more.txt": "more\n" });
  const head = commit("third");
  push("refs/pull/1/head");
  await github.change((state) => {
    for (const p of state.pulls) p.head = head;
  });
  const before = github.gitRequests();
  expect(await pan.reviewVersion(source())).not.toBe(version);
  expect(github.gitRequests()).toBe(before);
  const next = await pan.review(source());
  expect(next.range).toEqual({ from: range.from, to: head });
  expect(next.files.at(-2)?.path).toBe("more.txt");
});

test("reviews opened at the same moment share the cache", async () => {
  const other = new Pan({ config: testConfig(tempHome()), drivers: fakeDrivers().drivers });
  try {
    const reviews = await Promise.all(
      [source("ada"), source("bob"), source("ada")].map(other.review.bind(other)),
    );
    expect(new Set(reviews.map((r) => `${r.root} ${r.version}`)).size).toBe(1);
  } finally {
    await other.dispose();
  }
});

test("an account that can't see the repository gets nothing from the cache", async () => {
  await pan.review(source());
  await expect(pan.review(source("eve"))).rejects.toThrow(
    "acme/app#1 was not found on GitHub, or eve may not see it",
  );
});

/** A program that leaves its environment behind when anything runs it. */
function spy() {
  const folder = tempHome();
  const [program, seen] = [path.join(folder, "spy"), path.join(folder, "seen")];
  writeFileSync(program, `#!/bin/sh\necho "$0 $*" >> "${seen}"\nenv >> "${seen}"\nexit 1\n`);
  chmodSync(program, 0o755);
  return { folder, program, ran: () => (existsSync(seen) ? readFileSync(seen, "utf8") : "") };
}

async function reviewAfresh(login = "ada") {
  const host = new Pan({ config: testConfig(tempHome()), drivers: fakeDrivers().drivers });
  try {
    return summary(await host.review(source(login)));
  } finally {
    await host.dispose();
  }
}

test("the user's git setup can't change who fetches, or see the sign-in", async () => {
  const { program, ran } = spy();
  const header = `Authorization: Basic ${btoa(`x:${bob.token}`)}`;
  const config = `
[url "git@github.com:"]
	insteadOf = https://github.com/
[url "git@github.com:acme/app.git"]
	insteadOf = https://github.com/acme/app.git
[url "ssh://git@github.com/"]
	insteadOf = https://
	insteadOf = https://x-access-token@github.com/
[core]
	sshCommand = ${program}
	askPass = ${program}
[credential]
	helper = ${program}
[http "https://github.com/"]
	extraHeader = "${header}"
[http "https://github.com/acme/app.git"]
	extraHeader = "${header}"`;
  const env = {
    GIT_CONFIG_PARAMETERS: `'credential.helper'='${program}'`,
    GIT_ASKPASS: program,
    SSH_ASKPASS: program,
  };
  const netrc = path.join(github.home, ".netrc");
  writeFileSync(netrc, `machine github.com login bob password ${bob.token}\n`);
  const calls = github.calls().length;
  const requests = github.gitRequests();
  try {
    expect(await github.configured(config, env, reviewAfresh)).toHaveLength(6);
    expect(new Set(github.gitLogins().slice(requests))).toEqual(new Set(["", "ada"]));
    await github.change((state) => {
      state.noTokenForGit = true;
    });
    await expect(github.configured(config, env, reviewAfresh)).rejects.toThrow(
      /^ada is signed out of GitHub: run gh auth login$/u,
    );
  } finally {
    rmSync(netrc);
    await github.change((state) => {
      delete state.noTokenForGit;
    });
  }
  expect(ran()).toBe("");
  const signIns = github
    .calls()
    .slice(calls)
    .filter(({ args }) => args[0] === "auth");
  expect(signIns.filter(({ sawToken }) => sawToken)).toEqual([]);
});

test("the cache runs no hooks of the user, and works where bare repositories are refused", async () => {
  const { folder, program, ran } = spy();
  for (const hook of ["reference-transaction", "post-index-change", "pre-auto-gc"]) {
    symlinkSync(program, path.join(folder, hook));
  }
  const config = `[core]\n\thooksPath = ${folder}\n[safe]\n\tbareRepository = explicit\n`;
  await github.configured(config, {}, async () => {
    const host = new Pan({ config: testConfig(tempHome()), drivers: fakeDrivers().drivers });
    try {
      const { root, range } = await host.review(source());
      const patch = await host.reviewPatch({ root, range, path: "long.txt" });
      expect(patch.kind).toBe("text");
    } finally {
      await host.dispose();
    }
  });
  expect(ran()).toBe("");
});

test("the cache is private and holds no sign-in", async () => {
  await pan.review(source());
  expect(statSync(path.join(home, "github")).mode & 0o777).toBe(0o700);
  expect(readFileSync(path.join(cache, ".git/config"), "utf8")).not.toContain(ada.token);
  expect(existsSync(path.join(cache, ".git/FETCH_HEAD"))).toBe(false);
});

test("a host removes its own caches after two weeks, in use or not, and nothing else", async () => {
  await pan.review(source());
  const folder = path.join(home, "github/acme");
  const foreign = path.join(folder, "mine.git");
  const linked = path.join(folder, "linked.git");
  const outside = tempHome();
  mkdirSync(foreign);
  writeFileSync(path.join(foreign, "notes"), "keep\n");
  writeFileSync(path.join(outside, "notes"), "keep\n");
  symlinkSync(outside, linked);
  const [marker = ""] = readdirSync(cache).filter((name) => name.startsWith("pan-"));
  writeFileSync(path.join(outside, marker), readFileSync(path.join(cache, marker)));
  const made = (days: number, repo: string) => {
    const time = new Date(Date.now() - days * DAY_MS);
    utimesSync(path.join(repo, marker), time, time);
  };
  made(15, outside);
  utimesSync(foreign, new Date(0), new Date(0));
  const unfinished = path.join(folder, "app.git.new-1");
  mkdirSync(unfinished);
  writeFileSync(path.join(unfinished, marker), "");
  made(15, unfinished);
  made(13, cache);
  await pan.review(source());
  await open().dispose();
  expect(existsSync(cache)).toBe(true);
  expect(existsSync(unfinished)).toBe(false);

  made(15, cache);
  await pan.review(source());
  await open().dispose();
  expect(readdirSync(folder).toSorted()).toEqual(["linked.git", "mine.git"]);
  expect(readdirSync(outside)).toContain("notes");
  expect(summary(await pan.review(source()))).toHaveLength(6);
});

test("a review whose copy was removed asks to be loaded again, also while a host starts", async () => {
  const { root, range } = await pan.review(source());
  const patch = { root, range, path: "long.txt" };
  const [marker = ""] = readdirSync(cache).filter((name) => name.startsWith("pan-"));
  utimesSync(path.join(cache, marker), new Date(0), new Date(0));
  const next = open();
  try {
    const gone = "load the review again";
    await expect(next.reviewPatch(patch)).rejects.toThrow(gone);
    const first = { ...source(), commit: oids["first"] } as ReviewSource;
    await next.review(first);
    await expect(next.reviewPatch(patch)).rejects.toThrow(gone);
    await next.review(source());
    expect((await next.reviewPatch(patch)).kind).toBe("text");
  } finally {
    await next.dispose();
  }
});

interface ToolReply {
  result: { content: { text: string }[] };
}

test("an agent can show a pull request, or one commit of it, with notes that post nothing", async () => {
  const { world, drivers } = fakeDrivers();
  const host = new Pan({
    config: testConfig(tempHome()),
    drivers,
    bridge: (token) => ({ url: "", headers: { token }, instructions: "" }),
  });
  const server = serve(host, 0, { token: "host" });
  const url = `ws://127.0.0.1:${server.port}/ws`;
  const client = await connectLocal(async () => ({ url, token: "host" }));
  const shown: PanEvent[] = [];
  client.subscribe((event) => event.type === "review" && shown.push(event));
  const { sessions } = await host.start({ agents: [{ profile: "claude" }], cwd: home, text: "hi" });
  const show = async (args: object) => {
    const params = { name: "show_review", arguments: args };
    const request = new Request("http://pan/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: 1, method: "tools/call", params }),
    });
    const token = world.opened.at(-1)?.bridge?.headers["token"] ?? "";
    const response = await mcpHttpHandler(host)(request, token);
    const reply = wire<ToolReply>(await response.json());
    return reply.result.content[0]?.text;
  };
  const from = github.calls().length;
  const pr = "https://github.com/acme/app/pull/1";
  const note = { path: "long.txt", side: "new", line: 5, text: "why five?" };
  try {
    expect(await show({ pr: `${pr}/files#diff`, files: ["long.txt"], notes: [note] })).toBe(
      "Opened 1 file.",
    );
    expect(await show({ source: "pr", pr, commit: oids["first"] })).toBe("Opened 3 files.");
    await client.version();
    expect(shown).toMatchObject([
      { sessionId: sessions[0]?.id, source: source(), notes: [{ text: "why five?" }] },
      { source: { ...source(), commit: oids["first"] }, notes: [] },
    ]);
    expect(github.writes(from)).toEqual([]);
    expect(await show({ pr: "https://github.com/acme/app/pull/9" })).toContain(
      "acme/app#9 was not found on GitHub, or ada may not see it",
    );
    expect(await show({ pr: "https://gitlab.com/acme/app/pull/1" })).toContain("address like");
    const missing = await show({ pr, files: ["nope.txt"] });
    expect(missing).toContain("not changed in this review: nope.txt");
    expect(missing).toContain("acme/app#1");
    expect(missing).not.toContain("/github");
    expect(await show({ source: "pr" })).toContain("go together");
    expect(await show({ source: "turn", pr })).toContain("go together");
    expect(shown).toHaveLength(2);
  } finally {
    client.close();
    await server.stop(true);
    await host.dispose();
  }
});

test("a folder in the cache's place that isn't one is left alone", async () => {
  const other = tempHome();
  const place = path.join(other, "github/acme/app.git");
  mkdirSync(place, { recursive: true });
  writeFileSync(path.join(place, "notes"), "keep\n");
  const host = new Pan({ config: testConfig(other), drivers: fakeDrivers().drivers });
  try {
    await expect(host.review(source())).rejects.toThrow("not a Pan cache");
    expect(readdirSync(place)).toEqual(["notes"]);
  } finally {
    await host.dispose();
  }
});
