import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";

import { wire } from "../shared/wire.ts";
import { NAMES_LIMIT } from "./branch-review.ts";
import { git, type GitOptions } from "./files.ts";
import { listChanged } from "./review.ts";

/** What a pull request was at one time: a commit, and where it left the base. */
export interface Stand {
  base: string;
  commit: string;
}

export interface Moved {
  /** the tree of the old commit's changes on the new base */
  tree: string;
  /** files whose changes couldn't be moved: `tree` has the old commit's, not what the base brought */
  mixed: string[];
}

const MERGE_MS = 30_000;
const FILES_LIMIT = 1000;
const BYTES_LIMIT = 64 * 1024 * 1024;
const TOO_MUCH =
  "too much changed in the pull request and its base branch since then: review the whole pull request";
const TOO_LONG =
  "comparing with that commit took too long: try again, or review the whole pull request";

/**
 * The content is a stranger's, and a merge driver is a program that a user's settings name. Without
 * attributes no file has one, and the name of the default one stands for nothing.
 */
function harmless({ config = [], env = {} }: GitOptions): GitOptions {
  const person = { NAME: "pan", EMAIL: "pan", DATE: "@0 +0000" };
  const people = ["AUTHOR", "COMMITTER"].flatMap((role) =>
    Object.entries(person).map(([key, value]) => [`GIT_${role}_${key}`, value]),
  );
  const { GIT_ATTR_SOURCE: _source, ...kept } = env;
  return {
    config: [
      ...config,
      "core.attributesFile=/dev/null",
      "merge.default=pan-none",
      "merge.renormalize=false",
      "merge.directoryRenames=false",
      "merge.renameLimit=1000",
    ],
    env: { ...kept, ...Object.fromEntries(people), GIT_ATTR_NOSYSTEM: "1" },
    timeout: MERGE_MS,
    maxBuffer: NAMES_LIMIT,
  };
}

function fields(output: string) {
  return output.split("\0").filter(Boolean);
}

async function changedOnBoth(root: string, { base, commit }: Stand, newBase: string) {
  const list = ["diff-tree", "-r", "--no-renames", "--name-only", "-z", base];
  const [was, now] = await Promise.all(
    [commit, newBase].map(async (to) =>
      fields(await git(root, [...list, to], { maxBuffer: NAMES_LIMIT })),
    ),
  );
  const moved = new Set(now);
  return was?.filter((path) => moved.has(path)) ?? [];
}

/** A repository, and how git is run in it. */
interface Place {
  root: string;
  options: GitOptions;
}

interface Entry {
  path: string;
  bytes: number;
  /** as `update-index --cacheinfo` takes it */
  info: string;
}

/** `<mode> <type> <id> <size>\t<path>`; a submodule has no size. */
async function entries({ root, options }: Place, commit: string, paths: string[]) {
  const list = ["ls-tree", "-r", "-l", "-z", commit, "--", ...paths];
  return fields(await git(root, list, options)).map((row): Entry => {
    const tab = row.indexOf("\t");
    const [mode, , id, size] = row.slice(0, tab).split(/ +/u);
    const path = row.slice(tab + 1);
    return { path, bytes: Number(size) || 0, info: `${mode},${id},${path}` };
  });
}

/** Fetches what both sides changed. For files that were moved, the merge itself fetches more. */
export async function fetchBothSides(
  root: string,
  was: Stand,
  newBase: string,
  signIn: GitOptions,
) {
  const both = await changedOnBoth(root, was, newBase);
  if (both.length > FILES_LIMIT) {
    throw new Error(TOO_MUCH);
  }
  await listChanged(root, { from: was.base, to: was.commit }, signIn);
  if (both.length > 0) {
    await listChanged(root, { from: was.base, to: newBase }, signIn, both);
  }
}

async function checkSize(place: Place, { base, commit }: Stand, newBase: string) {
  const both = await changedOnBoth(place.root, { base, commit }, newBase);
  if (both.length === 0) {
    return;
  }
  const sides = await Promise.all(
    [base, commit, newBase].map(async (id) => entries(place, id, both)),
  );
  if (sides.flat().reduce((sum, { bytes }) => sum + bytes, 0) > BYTES_LIMIT) {
    throw new Error(TOO_MUCH);
  }
}

interface GitFailure {
  code?: unknown;
  signal?: unknown;
  stdout?: string;
}

/** Exits with 1 when there are conflicts, 129 when it doesn't know `--write-tree`. */
async function mergeTree({ root, options }: Place, ours: string, theirs: string) {
  const merge = ["merge-tree", "--write-tree", "-z", "--name-only", "--no-messages", ours, theirs];
  try {
    return await git(root, merge, options);
  } catch (error) {
    const { code, signal, stdout = "" } = wire<GitFailure>(error);
    if (code === 1) {
      return stdout;
    }
    if (code === 129) {
      throw new Error("changes since a review needs git 2.38 or newer on the host", {
        cause: error,
      });
    }
    throw signal ? new Error(TOO_LONG, { cause: error }) : error;
  }
}

async function orphan({ root, options }: Place, commit: string, parent?: string) {
  const args = ["commit-tree", `${commit}^{tree}`, "-m", "pan", ...(parent ? ["-p", parent] : [])];
  const id = await git(root, args, options);
  return id.trim();
}

/** Where one side has a folder, git puts the other side's file at `<path>~<commit of that side>`. */
function realName(name: string, sides: string[]) {
  const { path = name, side = "" } =
    /^(?<path>.+)~(?<side>[0-9a-f]+)(?:_\d+)?$/su.exec(name)?.groups ?? {};
  return sides.includes(side) ? path : name;
}

/** The files of a tree at `paths` and in folders of that name. */
async function filesAt({ root, options }: Place, tree: string, paths: string[]) {
  const list = ["ls-tree", "-r", "--name-only", "-z", tree, "--", ...paths];
  return paths.length === 0 ? [] : fields(await git(root, list, options));
}

interface Replacement {
  tree: string;
  remove: string[];
  add: Entry[];
}

async function writeReplaced({ root, options }: Place, { tree, remove, add }: Replacement) {
  const folder = await mkdtemp(nodePath.join(tmpdir(), "pan-since-"));
  const env = { ...options.env, GIT_INDEX_FILE: nodePath.join(folder, "index") };
  const run = async (...args: string[]) => git(root, args, { ...options, env });
  const infos = add.flatMap(({ info }) => ["--cacheinfo", info]);
  try {
    await run("read-tree", tree);
    await run("update-index", "--force-remove", "--", ...remove);
    await run("update-index", "--add", "--replace", ...infos);
    const written = await run("write-tree", "--missing-ok");
    return written.trim();
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

interface Conflicts {
  tree: string;
  /** as git names them */
  names: string[];
  sides: string[];
}

/** The merged tree, with the files that have conflicts as `commit` has them. */
async function withFiles(place: Place, commit: string, { tree, names, sides }: Conflicts) {
  const paths = [...new Set(names.map((name) => realName(name, sides)))];
  const found = await entries(place, commit, paths);
  const add = found.filter(({ path }) => paths.includes(path));
  // A file that comes back takes the place of the base's folder.
  const places = add.map(({ path }) => path);
  const replaced = await filesAt(place, tree, places);
  return {
    tree: await writeReplaced(place, { tree, remove: [...names, ...paths], add }),
    mixed: [...new Set([...paths, ...replaced])],
  };
}

/**
 * Puts an earlier stand of a pull request on its present base, so that comparing it with the head shows
 * neither what the base brought nor what a rebase moved.
 */
export async function onNewBase(
  root: string,
  was: Stand,
  newBase: string,
  signIn: GitOptions,
): Promise<Moved> {
  const place = { root, options: harmless(signIn) };
  await checkSize(place, was, newBase);
  const base = await orphan(place, was.base);
  const sides = [newBase, was.commit].map(async (commit) => orphan(place, commit, base));
  const [ours = "", theirs = ""] = await Promise.all(sides);
  const [tree = "", ...names] = fields(await mergeTree(place, ours, theirs));
  return names.length === 0
    ? { tree, mixed: [] }
    : withFiles(place, was.commit, { tree, names, sides: [ours, theirs] });
}
