import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { Pan } from "../src/core/pan.ts";
import type { ReviewSource } from "../src/types.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";
import { account, fakeGitHub, git, pull } from "./fake-github.ts";

const github = await fakeGitHub({ accounts: [account("ada")], active: "ada", ids: 0, pulls: [] });
const home = tempHome();
const pan = new Pan({ config: testConfig(home), drivers: fakeDrivers().drivers });
const work = tempHome();
const bare = path.join(github.root, "acme/app.git");
const MANY = 1001;

const lines = (changes: Record<number, string> = {}) =>
  Array.from({ length: 40 }, (_, i) => `${changes[i + 1] ?? `line ${i + 1}`}\n`).join("");

type Files = Record<string, string | null>;

/** Commits `files` on top of `from`; null removes one. */
function commit(from: string | null, files: Files, ...parents: string[]) {
  if (from) {
    git(work, "checkout", "-q", "-f", "--detach", from);
    git(work, "clean", "-q", "-fd");
  }
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(work, name);
    if (text === null) rmSync(file);
    else {
      mkdirSync(path.dirname(file), { recursive: true });
      rmSync(file, { recursive: true, force: true });
      writeFileSync(file, text);
    }
  }
  git(work, "add", "-A");
  const tree = git(work, "write-tree");
  const all = [from, ...parents].flatMap((parent) => (parent ? ["-p", parent] : []));
  return git(work, "commit-tree", tree, ...all, "-m", "x");
}

const at: Record<string, string> = {};
const oid = (name: string) => at[name] ?? "";

beforeAll(() => {
  git(work, "init", "-q");
  const many = (text: string) =>
    Object.fromEntries(Array.from({ length: MANY }, (_, i) => [`many/${i}`, text]));
  at["old base"] = commit(null, { "both.txt": lines(), "base.txt": "1\n", "moved.txt": lines() });
  at["reviewed"] = commit(oid("old base"), {
    "both.txt": lines({ 5: "reviewed" }),
    "mine.txt": "reviewed\n",
    "undone.txt": "later undone\n",
  });
  at["base"] = commit(oid("old base"), {
    "both.txt": lines({ 35: "from the base" }),
    "base.txt": "2\n",
    "new on base.txt": "x\n",
  });
  at["unrelated"] = commit(null, { "other.txt": "x\n" });
  at["many base"] = commit(oid("old base"), many("base\n"));
  at["many reviewed"] = commit(oid("old base"), many("reviewed\n"));
});

afterAll(async () => {
  await pan.dispose();
  await github.close();
});

/** Pushes commits, and makes `head` that of the pull request; `others` are commits it had before. */
async function given(head: string, base = oid("base"), others = ["reviewed"]) {
  if (!existsSync(bare)) {
    mkdirSync(path.dirname(bare), { recursive: true });
    git(path.dirname(bare), "init", "-q", "--bare", bare);
    git(bare, "config", "uploadpack.allowFilter", "true");
    git(bare, "config", "uploadpack.allowAnySHA1InWant", "true");
  }
  for (const id of [head, base, ...others.map(oid)]) {
    git(work, "push", "-q", "-f", bare, `${id}:refs/kept/${id}`);
  }
  const mergeBase = (id: string) => {
    const run = Bun.spawnSync(["git", "-C", work, "merge-base", base, id]);
    return run.stdout.toString().trim() || null;
  };
  const otherCommits = Object.fromEntries(others.map((name) => [oid(name), mergeBase(oid(name))]));
  await github.change((state) => {
    const mine = { base, head, mergeBase: mergeBase(head) ?? "", otherCommits };
    state.pulls = [pull(1, { author: "bob", ...mine })];
  });
}

const source = (since = oid("reviewed")): ReviewSource => ({
  kind: "pr",
  pr: { login: "ada", owner: "acme", repo: "app", number: 1 },
  since,
});

async function changes(host = pan, since = oid("reviewed")) {
  const review = await host.review(source(since));
  const { root, range, files, mixed } = review;
  const patches: Record<string, string[]> = {};
  for (const { path: file, oldPath } of files) {
    const patch = await host.reviewPatch({ root, range, path: file, ...(oldPath && { oldPath }) });
    const text = patch.kind === "text" ? patch.patch : patch.kind;
    patches[file] = text.split("\n").filter((line) => /^[-+](?![-+])/u.test(line));
  }
  return { patches, mixed };
}

/** The same changes on the new base, and more: what a rebase and a force push leave. */
const rebased = (files: Files = {}) => {
  const all = {
    "both.txt": lines({ 5: "reviewed", 35: "from the base" }),
    "mine.txt": "reviewed\n",
    "undone.txt": "later undone\n",
    ...files,
  };
  const present = Object.entries(all).filter(([, text]) => text !== null);
  return commit(oid("base"), Object.fromEntries(present));
};

const more = { "mine.txt": "reviewed\nand more\n", "undone.txt": null };
const news = {
  patches: { "mine.txt": ["+and more"], "undone.txt": ["-later undone"] },
  mixed: [],
};

test("new commits, a rebase and a merge of the base all show only what the pull request changed since", async () => {
  await given(commit(oid("reviewed"), more), oid("old base"));
  expect(await changes()).toEqual(news);
  await given(commit(oid("reviewed"), more));
  expect(await changes()).toEqual(news);

  await given(rebased(more));
  expect(await changes()).toEqual(news);
  const both = { "both.txt": lines({ 5: "reviewed", 35: "from the base" }) };
  const base = { "base.txt": "2\n", "new on base.txt": "x\n" };
  const merged = commit(oid("reviewed"), { ...both, ...base, ...more }, oid("base"));
  await given(merged);
  expect(await changes()).toEqual(news);

  await given(rebased());
  expect(await changes()).toEqual({ patches: {}, mixed: [] });
});

test("the version changes with a push, and patches and a second look need no fetch", async () => {
  await given(rebased(more));
  const review = await pan.review(source());
  const requests = github.gitRequests();
  expect((await pan.review(source())).range).toEqual(review.range);
  await changes();
  expect(github.gitRequests()).toBe(requests);
  expect(await pan.reviewVersion(source())).toBe(review.version);
  await given(rebased({ ...more, "again.txt": "x\n" }));
  expect(await pan.reviewVersion(source())).not.toBe(review.version);
});

test("where both sides changed the same lines, the file is compared as it was, and says so", async () => {
  const base = commit(oid("old base"), {
    "both.txt": lines({ 5: "base too" }),
    "moved.txt": lines({ 20: "base" }),
    "gone.txt": "x\n",
  });
  const reviewed = commit(oid("reviewed"), {
    "moved.txt": null,
    "new place.txt": lines({ 1: "moved" }),
  });
  at["with a move"] = reviewed;
  const head = commit(base, {
    "both.txt": lines({ 5: "settled" }),
    "mine.txt": "reviewed\n",
    "undone.txt": "later undone\n",
    "moved.txt": null,
    "new place.txt": lines({ 1: "moved", 20: "base" }),
  });
  await given(head, base, ["with a move"]);
  expect(await changes(pan, reviewed)).toEqual({
    patches: { "both.txt": ["-reviewed", "+settled"] },
    mixed: ["both.txt"],
  });
});

/** What is shown when the base and the pull request moved on from `reviewed`; each is given as its changes. */
async function after(sides: Record<"old" | "reviewed" | "base" | "head", Files>) {
  const old = commit(oid("old base"), sides.old);
  const base = commit(old, sides.base);
  at["reviewed side"] = commit(old, sides.reviewed);
  await given(commit(base, sides.head), base, ["reviewed side"]);
  return changes(pan, oid("reviewed side"));
}

test("what the base changed is never left out silently, also when the author undid it", async () => {
  const [old, base] = [{ "a.txt": "old\n" }, { "a.txt": "base\n" }];
  for (const mine of [{ "a.txt": "mine\n" }, { "a.txt": null }]) {
    const found = await after({ old, reviewed: mine, base, head: mine });
    expect(found).toEqual({ patches: {}, mixed: ["a.txt"] });
  }
  const text = { "a.txt": lines() };
  const sides = {
    old: text,
    reviewed: { "a.txt": lines({ 1: "mine" }) },
    base: { "a.txt": null, "b.txt": lines({ 1: "base" }) },
  };
  const { patches, mixed } = await after({ ...sides, head: { "b.txt": null } });
  expect(patches).toEqual({});
  expect(mixed).toContain("b.txt");
});

test("a file where the other side has a folder is named as it is in the repository", async () => {
  const [file, folder] = [{ swap: "file\n" }, { "swap/child.txt": "child\n" }];
  const toFile = { "swap/child.txt": null, ...file };
  const mine = { old: {}, reviewed: file, base: folder };
  const both = ["swap", "swap/child.txt"];
  expect(await after({ ...mine, head: toFile })).toEqual({ patches: {}, mixed: both });
  const added = { "swap/child.txt": ["+child"], swap: ["-file"] };
  expect(await after({ ...mine, head: {} })).toEqual({ patches: added, mixed: both });
  expect(await after({ ...mine, head: { "swap/more.txt": "more\n" } })).toEqual({
    patches: { ...added, "swap/more.txt": ["+more"] },
    mixed: both,
  });

  const theirs = { old: {}, reviewed: folder, base: file };
  const toFolder = { swap: null, ...folder };
  expect(await after({ ...theirs, head: toFolder })).toEqual({ patches: {}, mixed: ["swap"] });
  expect(await after({ ...theirs, head: {} })).toEqual({
    patches: { swap: ["+file"], "swap/child.txt": ["-child"] },
    mixed: ["swap"],
  });
});

test("a file that the base moved is followed", async () => {
  const base = commit(oid("old base"), {
    "both.txt": null,
    "elsewhere/both.txt": lines({ 36: "moved on the base" }),
    "elsewhere/other.txt": lines({ 1: "other" }).repeat(3),
  });
  const head = commit(base, {
    "elsewhere/both.txt": lines({ 5: "reviewed", 20: "news", 36: "moved on the base" }),
    "mine.txt": "reviewed\n",
    "undone.txt": "later undone\n",
  });
  await given(head, base);
  expect(await changes()).toEqual({
    patches: { "elsewhere/both.txt": ["-line 20", "+news"] },
    mixed: [],
  });
});

test("a commit GitHub no longer has is an error that says what to do instead", async () => {
  await given(rebased(more));
  await expect(pan.review(source("e".repeat(40)))).rejects.toThrow(
    "GitHub no longer has eeeeeeeeee: review the whole pull request",
  );
});

test("any other commit gives a true comparison or none", async () => {
  await given(rebased(), oid("base"), ["base", "unrelated"]);
  const whole = await pan.review({
    kind: "pr",
    pr: { login: "ada", owner: "acme", repo: "app", number: 1 },
  });
  const review = await pan.review(source(oid("base")));
  expect(review.files).toEqual(whole.files);
  await expect(pan.review(source(oid("unrelated")))).rejects.toThrow("shares no history");
  await expect(pan.review(source("main"))).rejects.toThrow("full commit id");
  const both = { ...source(), commit: oid("base") } as ReviewSource;
  await expect(pan.review(both)).rejects.toThrow("not both");
});

test("a review that would take too much is refused", async () => {
  const head = commit(oid("many base"), { "mine.txt": "x\n" });
  await given(head, oid("many base"), ["many reviewed"]);
  await expect(pan.review(source(oid("many reviewed")))).rejects.toThrow("too much changed");
});

test("nothing of the user's or the author's runs during the comparison", async () => {
  const folder = tempHome();
  const [program, ran] = [path.join(folder, "spy"), path.join(folder, "ran")];
  writeFileSync(program, `#!/bin/sh\necho "$@" >> "${ran}"\nexit 1\n`);
  chmodSync(program, 0o755);
  const attributes = path.join(folder, "attributes");
  const rule = "* merge=spy filter=spy diff=spy\n";
  writeFileSync(attributes, rule);
  const config = `
[core]
	attributesFile = ${attributes}
	hooksPath = ${folder}
[merge]
	default = spy
	renormalize = true
[merge "spy"]
	driver = ${program} merge
[merge "text"]
	driver = ${program} text
[filter "spy"]
	clean = ${program} clean
	smudge = ${program} smudge
	required = true
[diff "spy"]
	command = ${program} diff
	textconv = ${program} textconv`;
  for (const hook of ["post-index-change", "reference-transaction"]) {
    writeFileSync(path.join(folder, hook), `#!/bin/sh\n"${program}" ${hook}\n`, { mode: 0o755 });
  }
  const reviewed = commit(oid("reviewed"), { ".gitattributes": rule });
  at["with rules"] = reviewed;
  await given(rebased({ ".gitattributes": rule, ...more }), oid("base"), ["with rules"]);
  const env = { GIT_CONFIG_PARAMETERS: "'merge.default'='spy'", GIT_ATTR_SOURCE: reviewed };
  await github.configured(config, env, async () => {
    const host = new Pan({ config: testConfig(tempHome()), drivers: fakeDrivers().drivers });
    try {
      expect(await changes(host, reviewed)).toEqual(news);
    } finally {
      await host.dispose();
    }
  });
  expect(existsSync(ran) ? readFileSync(ran, "utf8") : "").toBe("");
});

test("an old git, and a comparison that takes too long, say so", async () => {
  await given(rebased(more));
  const folder = tempHome();
  const real = Bun.which("git");
  const fake = (does: string) =>
    writeFileSync(
      path.join(folder, "git"),
      `#!/bin/sh\ncase "$*" in *merge-tree*) ${does};; esac\nexec ${real} "$@"\n`,
      { mode: 0o755 },
    );
  const before = process.env["PATH"] ?? "";
  try {
    process.env["PATH"] = `${folder}${path.delimiter}${before}`;
    fake("exit 129");
    await expect(pan.review(source())).rejects.toThrow("needs git 2.38 or newer on the host");
    fake("kill -TERM $$");
    await expect(pan.review(source())).rejects.toThrow("took too long");
  } finally {
    process.env["PATH"] = before;
  }
});
