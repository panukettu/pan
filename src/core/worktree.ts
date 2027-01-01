import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  type BigIntStats,
} from "node:fs";
import nodePath from "node:path";

import { errorText } from "../shared/errors.ts";
import { twoDigits } from "../shared/format.ts";
import type { BootstrapSetup, PruneResult, Worktree } from "../types.ts";
import { initializeCheckout, prepareDestination } from "./bootstrap-run.ts";
import {
  approvedBootstrap,
  beginSetup,
  clearSetupMarker,
  incompleteCheckout,
  type SetupHost,
} from "./bootstrap.ts";
import { canonicalPath, hooksWith, isInsideDir } from "./files.ts";
import { mapConcurrent } from "./proc.ts";
import type { PullRequestStart } from "./pull-request-start.ts";

/** Where and for whom a new session's worktree is made. */
export interface WorktreeSpec extends SetupHost {
  /** the folder the session was started in */
  cwd: string;
  /** names the branch, e.g. the profile id */
  label: string;
  pinned?: string;
  /** starts on its head instead of the current commit */
  pull?: PullRequestStart;
  /** of the worktree that `cwd` is in */
  fork?: Worktree["fork"];
  at: Date;
  /** branches still referenced by existing sessions (e.g. after clean release) */
  reserved?: ReadonlySet<string>;
}

interface GitRun {
  ok: boolean;
  out: string;
  err: string;
}

const FETCH_TIMEOUT_MS = 4000;
const FETCH_TTL_MS = 30_000;
const SIBLING_CONCURRENCY = 8;
interface BaseFetch {
  at: number;
  done: Promise<GitRun>;
}

const fetches = new Map<string, BaseFetch>();

interface SiblingRef {
  ref: string;
  sha: string;
  time: number;
}

function gitEnv() {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_SSH_COMMAND: process.env["GIT_SSH_COMMAND"] ?? "ssh -o BatchMode=yes",
  };
}

async function git(cwd: string, args: string[], timeoutMs = 0): Promise<GitRun> {
  const proc = Bun.spawn(["git", "-C", cwd, "-c", "core.fsmonitor=false", ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: gitEnv(),
  });
  const timer = timeoutMs > 0 ? setTimeout(() => proc.kill(), timeoutMs) : null;
  try {
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { ok: code === 0, out: out.replace(/\n$/u, ""), err: err.trim() };
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

async function gitOrThrow(cwd: string, args: string[]) {
  const run = await git(cwd, args);
  if (!run.ok) {
    throw new Error(`git ${args.join(" ")}: ${run.err}`);
  }
  return run.out;
}

/** `dd-mm/hh-mm` */
function stamp(at: Date) {
  const day = `${twoDigits(at.getDate())}-${twoDigits(at.getMonth() + 1)}`;
  return `${day}/${twoDigits(at.getHours())}-${twoDigits(at.getMinutes())}`;
}

async function branchExists(repo: string, branch: string) {
  const run = await git(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
  return run.ok;
}

/** `name`, else `name-2`, `name-3`… whichever no branch or recorded session uses yet. */
async function freeBranch(repo: string, name: string, reserved?: ReadonlySet<string>) {
  let branch = name;
  for (let n = 2; reserved?.has(branch) || (await branchExists(repo, branch)); n += 1) {
    branch = `${name}-${n}`;
  }
  return branch;
}

/** The checked-out branch, or the short commit on a detached HEAD. */
async function baseName(repo: string) {
  const branch = await gitOrThrow(repo, ["rev-parse", "--abbrev-ref", "HEAD"]);
  return branch === "HEAD" ? gitOrThrow(repo, ["rev-parse", "--short", "HEAD"]) : branch;
}

function splitUpstream(upstream: string): [string, string] | null {
  const slash = upstream.indexOf("/");
  if (slash <= 0 || slash === upstream.length - 1) {
    return null;
  }
  return [upstream.slice(0, slash), upstream.slice(slash + 1)];
}

async function upstreamTarget(cwd: string) {
  const repo = await git(cwd, ["rev-parse", "--show-toplevel"]);
  if (!repo.ok) {
    return null;
  }
  const base = await git(repo.out, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (!base.ok || base.out === "HEAD" || base.out.startsWith("pan/")) {
    return null;
  }
  const upstream = await git(repo.out, ["rev-parse", "--abbrev-ref", "@{upstream}"]);
  const parts = upstream.ok ? splitUpstream(upstream.out) : null;
  return parts ? { repo: repo.out, upstream: upstream.out, parts } : null;
}

/** Best-effort narrow fetch of the checked-out branch's upstream; safe to run outside the worktree lock. */
export async function fetchBase(cwd: string, fork: Worktree["fork"]) {
  try {
    const target = await upstreamTarget(cwd);
    if (!target) {
      return;
    }
    await fetchUpstream(target, fork);
  } catch {
    return;
  }
}

type Upstream = NonNullable<Awaited<ReturnType<typeof upstreamTarget>>>;

async function fetchUpstream(target: Upstream, fork: Worktree["fork"]) {
  const key = `${target.repo}\0${target.upstream}`;
  const at = Date.now();
  const previous = fetches.get(key);
  if (previous && at - previous.at < FETCH_TTL_MS) {
    return previous.done;
  }
  const args = [...hooksWith(fork), "fetch", "--quiet", ...target.parts];
  const done = git(target.repo, args, FETCH_TIMEOUT_MS);
  fetches.set(key, { at, done });
  return done;
}

type CheckoutBranch = "new" | "existing";

interface CheckoutAttempt {
  home: string;
  mode: CheckoutBranch;
  destination: string;
  checkout: "absent" | "occupied" | BigIntStats;
}

/** A checkout made under the worktree lock; `setup`, when there is one, still has to run. */
export interface Checkout {
  baseFetch?: Promise<void>;
  tree: Worktree;
  setup: BootstrapSetup | null;
  attempt: CheckoutAttempt;
}

interface Registrations {
  registered: boolean;
  onBranch: boolean;
  inUse: boolean;
}

/** Every checkout of the repo as the fields `git worktree list` prints; null when Git fails. */
async function worktreeRecords(repo: string) {
  const list = await git(repo, ["worktree", "list", "--porcelain", "-z"]);
  return list.ok ? list.out.split("\0\0").map((record) => record.split("\0")) : null;
}

async function registrations(
  { repo, branch }: Worktree,
  destination: string,
): Promise<Registrations | null> {
  const records = await worktreeRecords(repo);
  if (!records) {
    return null;
  }
  const atPath = records.find(([field]) => field === `worktree ${destination}`);
  const ref = `branch refs/heads/${branch}`;
  return {
    registered: Boolean(atPath),
    onBranch: atPath?.includes(ref) ?? false,
    inUse: records.some((record) => record.includes(ref)),
  };
}

function ownsCheckout({ checkout, destination }: CheckoutAttempt, onBranch: boolean) {
  if (typeof checkout === "string") {
    // A failing post-checkout hook can leave a registered checkout after add exits nonzero.
    return checkout === "absent" && onBranch && existsSync(destination);
  }
  const current = lstatSync(destination, { bigint: true, throwIfNoEntry: false });
  return !current || (checkout.dev === current.dev && checkout.ino === current.ino);
}

async function commonDir(cwd: string) {
  const run = await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  return run.ok ? run.out : null;
}

/**
 * Where git changes the repository. Without a main checkout, `repo` can be a worktree Pan made with a
 * fork's code, whose hooks git would find there but not in the repository's own folder.
 */
async function changing({ repo, path }: Worktree) {
  const made = canonicalPath(nodePath.dirname(nodePath.dirname(path)));
  const common = isInsideDir(made, canonicalPath(repo)) ? await commonDir(repo) : null;
  return common ? ["-C", common, "--git-dir=."] : [];
}

async function removeFailedCheckout(tree: Worktree, attempt: CheckoutAttempt) {
  const { destination } = attempt;
  const state = await registrations(tree, destination);
  if (!state?.registered || !ownsCheckout(attempt, state.onBranch)) {
    return state;
  }
  const removed = await git(tree.repo, ["worktree", "remove", "--force", destination]);
  return removed.ok ? registrations(tree, destination) : null;
}

function checkoutGone(
  { destination, mode, checkout }: CheckoutAttempt,
  state: Registrations | null,
) {
  if (!state || state.registered) {
    return false;
  }
  if (state.inUse && (mode === "new" || typeof checkout !== "string")) {
    return false;
  }
  return checkout === "occupied" || !existsSync(destination);
}

async function rollbackCheckout({ tree, attempt }: Checkout) {
  const remaining = await removeFailedCheckout(tree, attempt);
  if (!checkoutGone(attempt, remaining)) {
    throw new Error(
      `Worktree cleanup failed at ${JSON.stringify(tree.path)}. Inspect it before retrying.`,
    );
  }
  if (attempt.checkout !== "occupied") {
    clearSetupMarker(attempt.home, tree.path);
  }
  if (attempt.mode === "new") {
    const ref = `refs/heads/${tree.branch}`;
    const args = [...(await changing(tree)), "update-ref", "-d", ref, tree.baseCommit];
    const removed = await git(tree.repo, args);
    if (!removed.ok) {
      throw new Error(
        `Worktree branch cleanup failed for ${JSON.stringify(tree.branch)}. Inspect it before retrying.`,
      );
    }
  }
}

/** Under the worktree lock: removes what `checkouts` still own, then throws `cause` with any cleanup failures. */
export async function rollbackCheckouts(checkouts: Checkout[], cause: unknown): Promise<never> {
  const failures: string[] = [];
  for (const checkout of checkouts) {
    try {
      await rollbackCheckout(checkout);
    } catch (error) {
      failures.push(errorText(error));
    }
  }
  if (failures.length === 0) {
    throw cause;
  }
  throw new Error(`${errorText(cause)}. ${failures.join(" ")}`, { cause });
}

/** The setup, when it may run on the commit `ref` names in `folder`. */
async function approvedSetup(
  { repo, fork }: Worktree,
  host: SetupHost,
  folder: string,
  ref: string,
) {
  const head = await gitOrThrow(folder, ["rev-parse", "--verify", `${ref}^{commit}`]);
  return approvedBootstrap(host, repo, fork && { ...fork, head });
}

async function prepareCheckout(tree: Worktree, host: SetupHost, mode: CheckoutBranch) {
  const { home } = host;
  const { repo, branch, baseCommit } = tree;
  const start = mode === "new" ? baseCommit : `refs/heads/${branch}`;
  const setup = await approvedSetup(tree, host, repo, start);
  const parent = nodePath.dirname(tree.path);
  if (setup) {
    prepareDestination(home, tree);
  } else {
    mkdirSync(parent, { recursive: true });
  }
  const destination = nodePath.join(realpathSync(parent), nodePath.basename(tree.path));
  if (mode === "new") {
    await gitOrThrow(repo, [...(await changing(tree)), "branch", branch, baseCommit]);
  }
  return { setup, destination };
}

/** Making a folder through a link to a missing place would make that place. */
function leadsOutside(root: string, folder: string) {
  try {
    return !isInsideDir(root, realpathSync.native(folder));
  } catch {
    return true;
  }
}

/** A link in the repository can lead a session out of its worktree, so nothing is made before this. */
function checkFolder({ path, cwd }: Worktree) {
  const root = nodePath.join(canonicalPath(nodePath.dirname(path)), nodePath.basename(path));
  let folder = path;
  for (const name of nodePath.relative(path, cwd).split(nodePath.sep)) {
    folder = nodePath.join(folder, name);
    if (!lstatSync(folder, { throwIfNoEntry: false })) {
      return;
    }
    if (leadsOutside(root, folder)) {
      const link = JSON.stringify(folder);
      throw new Error(`The session's folder is behind ${link}, which leads outside its worktree.`);
    }
  }
}

async function addCheckout({ tree, setup, attempt }: Checkout, host: SetupHost) {
  if (setup) {
    beginSetup(attempt.home, tree.path);
  }
  // The user's own post-checkout hook can run code it finds there, such as with npm install.
  const flags = [...(await changing(tree)), ...hooksWith(tree.fork)];
  await gitOrThrow(tree.repo, [...flags, "worktree", "add", "-q", tree.path, tree.branch]);
  attempt.checkout = lstatSync(attempt.destination, { bigint: true });
  checkFolder(tree);
  if (!setup) {
    mkdirSync(tree.cwd, { recursive: true });
  } else if (tree.fork) {
    // The branch can move until it is checked out.
    await approvedSetup(tree, host, tree.path, "HEAD");
  }
}

async function checkout(tree: Worktree, host: SetupHost, mode: CheckoutBranch): Promise<Checkout> {
  const { setup, destination } = await prepareCheckout(tree, host, mode);
  const attempt: CheckoutAttempt = {
    home: host.home,
    mode,
    destination,
    checkout: existsSync(destination) ? "occupied" : "absent",
  };
  const added = { tree, setup, attempt };
  try {
    await addCheckout(added, host);
  } catch (error) {
    await rollbackCheckouts([added], error);
  }
  return added;
}

async function setUpCheckout(
  { tree, setup }: Checkout,
  signal: AbortSignal,
  failed: AbortController,
) {
  try {
    if (setup) {
      await initializeCheckout(tree, setup, signal);
    }
  } catch (error) {
    failed.abort(error);
  }
}

/**
 * Outside the worktree lock: sets every checkout up at the same time. The first failure or shutdown stops the
 * others, and it throws once all of them have settled, so nothing writes to a checkout its caller then rolls back.
 */
export async function setUpCheckouts(checkouts: Checkout[], shutdown: AbortSignal) {
  const failed = new AbortController();
  const signal = AbortSignal.any([shutdown, failed.signal]);
  await Promise.all(checkouts.map(async (added) => setUpCheckout(added, signal, failed)));
  signal.throwIfAborted();
  for (const { tree, attempt } of checkouts) {
    clearSetupMarker(attempt.home, tree.path);
  }
}

async function primaryRepo(cwd: string) {
  const toplevel = await git(cwd, ["rev-parse", "--show-toplevel"]);
  if (!toplevel.ok) {
    return null;
  }
  const common = await commonDir(cwd);
  return common && nodePath.basename(common) === ".git" ? nodePath.dirname(common) : toplevel.out;
}

function branchBase(base: string, pinned?: string) {
  if (pinned) {
    return "arena";
  }
  return base.startsWith("pan/") ? base.slice("pan/".length).replaceAll("/", "-") : base;
}

/** What a new branch starts from. */
async function startingPoint({ cwd, pinned, pull, fork }: WorktreeSpec, head: string) {
  if (pull) {
    const { pr, head: baseCommit } = pull;
    return { base: `pr-${pr.number}`, baseCommit, pr, ...(pull.fork && { fork: pull.fork }) };
  }
  return { base: await baseName(cwd), baseCommit: pinned ?? head, ...(fork && { fork }) };
}

/**
 * A new branch `pan/<base>/<label>/<dd-mm>/<hh-mm>` off the current commit, checked out under
 * `<home>/worktrees/<repo>/`. Null outside a git repo or in one without commits: the session runs in place.
 */
export async function createWorktree(spec: WorktreeSpec): Promise<Checkout | null> {
  const repo = await primaryRepo(spec.cwd);
  const head = await git(spec.cwd, ["rev-parse", "--verify", "HEAD"]);
  if (!repo || !(head.ok || spec.pull)) {
    return null;
  }
  const start = await startingPoint(spec, head.out);
  const branch = await freeBranch(
    repo,
    `pan/${branchBase(start.base, spec.pinned)}/${spec.label}/${stamp(spec.at)}`,
    spec.reserved,
  );
  const path = worktreePath(spec.home, repo, branch);
  const prefix = await gitOrThrow(spec.cwd, ["rev-parse", "--show-prefix"]);
  const cwd = nodePath.join(path, prefix);
  return checkout({ repo, path, cwd, branch, ...start }, spec, "new");
}

/** `<home>/worktrees/<repo folder>/<branch without pan/, slashes as dashes>` */
function worktreePath(home: string, repo: string, branch: string) {
  const leaf = branch.slice("pan/".length).replaceAll("/", "-");
  return nodePath.join(home, "worktrees", nodePath.basename(repo), leaf);
}

async function commitTime(repo: string, ref: string) {
  const res = await git(repo, ["log", "-1", "--format=%ct", ref]);
  return res.ok ? Number(res.out) : 0;
}

async function upstreamNotice(tree: Worktree) {
  if (tree.base.startsWith("pan/")) {
    return null;
  }
  const upstream = await git(tree.repo, ["rev-parse", "--abbrev-ref", `${tree.base}@{upstream}`]);
  if (!upstream.ok) {
    return null;
  }
  const ahead = await git(tree.repo, [
    "rev-list",
    "--count",
    `${tree.baseCommit}..${upstream.out}`,
  ]);
  const n = Number(ahead.out);
  return ahead.ok && n > 0 ? `${upstream.out} is ${n} commit(s) ahead of ${tree.base}` : null;
}

async function taggedShas(repo: string) {
  const res = await git(repo, [
    "for-each-ref",
    "--format=%(objectname)%09%(*objectname)",
    "refs/tags/v*",
    "refs/tags/v*/**",
  ]);
  const shas = new Set<string>();
  if (!res.ok || !res.out) {
    return shas;
  }
  for (const line of res.out.split("\n")) {
    const [direct = "", peeled = ""] = line.split("\t");
    const target = peeled || direct;
    if (target) {
      shas.add(target);
    }
  }
  return shas;
}

function parseSiblingRefs(out: string, ownBranch: string): SiblingRef[] {
  const refs: SiblingRef[] = [];
  for (const line of out.split("\n")) {
    const [ref = "", sha = "", rawTime = "0"] = line.split("\t");
    if (ref && ref !== ownBranch) {
      refs.push({ ref, sha, time: Number(rawTime) });
    }
  }
  return refs;
}

async function siblingAhead(tree: Worktree, ref: string) {
  const count = await git(tree.repo, [
    "rev-list",
    "--cherry-pick",
    "--right-only",
    "--count",
    `${tree.baseCommit}...${ref}`,
  ]);
  const n = Number(count.out);
  return count.ok && n > 0 ? `${ref} (+${n})` : null;
}

async function siblingNotice(tree: Worktree) {
  const refs = await git(tree.repo, [
    "for-each-ref",
    "--format=%(refname:short)%09%(objectname)%09%(committerdate:unix)",
    `refs/heads/pan/${tree.base}/`,
  ]);
  if (!refs.ok || !refs.out) {
    return null;
  }
  const siblings = parseSiblingRefs(refs.out, tree.branch).filter((s) => s.sha !== tree.baseCommit);
  if (siblings.length === 0) {
    return null;
  }
  const [baseTime, tagged] = await Promise.all([
    commitTime(tree.repo, tree.baseCommit),
    taggedShas(tree.repo),
  ]);
  const candidates = siblings.filter((s) => s.time > baseTime || tagged.has(s.sha));
  const results = await mapConcurrent(candidates, SIBLING_CONCURRENCY, async (s) =>
    siblingAhead(tree, s.ref),
  );
  const labels = results.filter((label): label is string => label !== null);
  return labels.length > 0 ? `Other worktrees ahead of ${tree.base}: ${labels.join(", ")}` : null;
}

/** UI-only notices when `tree`'s base lags its upstream or newer/tagged sibling pan worktrees. */
export async function worktreeNotices(tree: Worktree): Promise<string[]> {
  const [upstream, siblings] = await Promise.all([upstreamNotice(tree), siblingNotice(tree)]);
  return [upstream, siblings].filter((note): note is string => note !== null);
}

async function hasCommits(tree: Worktree) {
  const ahead = await git(tree.repo, ["rev-list", "--count", `${tree.baseCommit}..${tree.branch}`]);
  return !ahead.ok || ahead.out !== "0";
}

/** True only when `branch` is provably merged into local `refs/heads/<base>`; conservative on uncertainty. */
async function isMerged(repo: string, base: string, branch: string) {
  if (!branch.startsWith("pan/") || !(await branchExists(repo, base))) {
    return false;
  }
  const baseRef = `refs/heads/${base}`;
  const ancestor = await git(repo, ["merge-base", "--is-ancestor", branch, baseRef]);
  if (ancestor.ok) {
    return true;
  }
  const merges = await git(repo, ["rev-list", "--merges", "--count", `${baseRef}..${branch}`]);
  if (!merges.ok || merges.out !== "0") {
    return false;
  }
  const cherry = await git(repo, ["cherry", baseRef, branch]);
  return cherry.ok && !cherry.out.split("\n").some((line) => line.startsWith("+"));
}

async function branchDeletable(tree: Worktree) {
  if (!tree.branch.startsWith("pan/")) {
    return false;
  }
  return !(await hasCommits(tree)) || (await isMerged(tree.repo, tree.base, tree.branch));
}

/** Records the tip of a branch about to be deleted: null when it held no commits beyond its base. */
export type KeepHead = (tree: Worktree, head: string | null) => void;

async function committedTip(tree: Worktree) {
  if (!(await hasCommits(tree))) {
    return null;
  }
  const tip = await git(tree.repo, ["rev-parse", "--verify", `refs/heads/${tree.branch}^{commit}`]);
  return tip.ok ? tip.out : null;
}

async function deleteBranch(tree: Worktree, keepHead: KeepHead) {
  if ((await branchExists(tree.repo, tree.branch)) && (await branchDeletable(tree))) {
    keepHead(tree, await committedTip(tree));
    await gitOrThrow(tree.repo, [...(await changing(tree)), "branch", "-D", tree.branch]);
  }
}

/** Removes a new worktree whose session failed to open, leaving unowned checkouts alone. */
export async function discardWorktree({ tree, attempt }: Checkout, keepHead: KeepHead) {
  if (existsSync(tree.path)) {
    if (!ownsCheckout(attempt, true) || !(await ownsFolder(tree))) {
      return;
    }
    await gitOrThrow(tree.repo, ["worktree", "remove", "--force", tree.path]);
  }
  await deleteBranch(tree, keepHead);
}

/** Removes the worktree, and its branch when that has no unmerged commits beyond the base; false when Git refuses, say for a file saved just now. */
async function removeWorktree(tree: Worktree, keepHead: KeepHead) {
  if (isOccupied(tree.path)) {
    const removed = await git(tree.repo, [
      ...hooksWith(tree.fork),
      "worktree",
      "remove",
      tree.path,
    ]);
    if (!removed.ok) {
      return false;
    }
  } else if (isLeftover(tree.path)) {
    rmSync(tree.path, { recursive: true });
  }
  await deleteBranch(tree, keepHead);
  return true;
}

async function isClean(path: string) {
  const status = await git(path, ["--no-optional-locks", "status", "--porcelain"]);
  return status.ok && !status.out;
}

/** Whether a session, a restore or a shell command still works in the tree. */
export type InUse = (tree: Worktree) => boolean;

/** The checkout's registration; undefined when a link, another repo or another branch's checkout is at its path. */
async function ownRegistration({ repo, path, branch }: Worktree, records: string[][]) {
  const folder = lstatSync(path, { throwIfNoEntry: false });
  const dir = folder?.isDirectory() ? await commonDir(path) : null;
  if (!dir || dir !== (await commonDir(repo))) {
    return undefined;
  }
  const registered = `worktree ${realpathSync(path)}`;
  return records.find(
    (record) => record.includes(registered) && record.includes(`branch refs/heads/${branch}`),
  );
}

async function ownsFolder(tree: Worktree) {
  const records = await worktreeRecords(tree.repo);
  return Boolean(records && (await ownRegistration(tree, records)));
}

/** `removeWorktree`, unless the folder is in use, no longer the tree's, or has changes or untracked files (ignored ones go with it). */
export async function removeCleanWorktree(tree: Worktree, isInUse: InUse, keepHead: KeepHead) {
  if (!existsSync(tree.path)) {
    return true;
  }
  if ((await isClean(tree.path)) && (await ownsFolder(tree)) && !isInUse(tree)) {
    return removeWorktree(tree, keepHead);
  }
  return true;
}

/** A folder at a removed checkout's path: an agent's exit hook can write there after the removal. */
function isLeftover(path: string) {
  const folder = lstatSync(path, { throwIfNoEntry: false });
  return Boolean(folder?.isDirectory()) && !existsSync(nodePath.join(path, ".git"));
}

function hasOnlyFolders(path: string) {
  return readdirSync(path, { recursive: true, withFileTypes: true }).every((e) => e.isDirectory());
}

/** Whether the path holds a checkout, or files that aren't pan's to remove. */
function isOccupied(path: string) {
  return existsSync(path) && !(isLeftover(path) && hasOnlyFolders(path));
}

/** Checks the tree out where a leftover folder is, and puts the folder's files back beside the checkout's own. */
async function checkoutOver(tree: Worktree, add: () => Promise<Checkout>) {
  const aside = `${tree.path}.${crypto.randomUUID()}`;
  renameSync(tree.path, aside);
  try {
    return await add();
  } finally {
    cpSync(aside, tree.path, { recursive: true, force: false });
    rmSync(aside, { recursive: true });
  }
}

async function restoreCommit(tree: Worktree) {
  if (tree.pr) {
    return tree.baseCommit;
  }
  const base = await git(tree.repo, ["rev-parse", "--verify", `refs/heads/${tree.base}`]);
  return base.ok ? base.out : tree.baseCommit;
}

async function checkoutAgain(tree: Worktree, host: SetupHost) {
  await gitOrThrow(tree.repo, ["worktree", "prune"]);
  if (!(await branchExists(tree.repo, tree.branch))) {
    return checkout({ ...tree, baseCommit: await restoreCommit(tree) }, host, "new");
  }
  return checkout(tree, host, "existing");
}

/** Checks a removed worktree out again where it was, on its branch, or on a new one off current base; null when it is still there. */
export async function restoreWorktree(tree: Worktree, host: SetupHost): Promise<Checkout | null> {
  if (!existsSync(tree.path)) {
    return checkoutAgain(tree, host);
  }
  if (incompleteCheckout(host.home, tree.path)) {
    throw new Error(
      `Worktree setup is incomplete at ${JSON.stringify(tree.path)}. Inspect and remove the failed checkout before retrying.`,
    );
  }
  if (isLeftover(tree.path)) {
    return checkoutOver(tree, async () => checkoutAgain(tree, host));
  }
  checkFolder(tree);
  mkdirSync(tree.cwd, { recursive: true });
  return null;
}

/** The folder is not the tree's own or is locked in Git, or another checkout has the branch. */
async function heldByGit(tree: Worktree) {
  const records = await worktreeRecords(tree.repo);
  const hasDir = isOccupied(tree.path);
  const own = records && hasDir ? await ownRegistration(tree, records) : undefined;
  if (!records || (hasDir && !own)) {
    return true;
  }
  return records.some((record) =>
    record === own
      ? record.some((field) => field.startsWith("locked"))
      : record.includes(`branch refs/heads/${tree.branch}`) &&
        !record.some((field) => field.startsWith("prunable")),
  );
}

async function mustKeep(tree: Worktree, hasDir: boolean, hasBranch: boolean) {
  return (
    (hasDir && !(await isClean(tree.path))) ||
    (hasBranch && !(await branchDeletable(tree))) ||
    heldByGit(tree)
  );
}

type PruneOutcome = "removable" | "kept" | "skip";

async function pruneOutcome(tree: Worktree): Promise<PruneOutcome> {
  if (!tree.branch.startsWith("pan/")) {
    return "skip";
  }
  const hasDir = isOccupied(tree.path);
  const hasBranch = await branchExists(tree.repo, tree.branch);
  if (!existsSync(tree.path) && !hasBranch) {
    return "skip";
  }
  return (await mustKeep(tree, hasDir, hasBranch)) ? "kept" : "removable";
}

/** The unused trees, newest first: one started inside another goes before the repo and base it needs. */
function pruneCandidates(trees: Worktree[], isInUse: InUse) {
  const seen = new Map<string, Worktree>();
  for (const tree of trees) {
    if (!seen.has(tree.path)) {
      seen.set(tree.path, tree);
    }
  }
  return [...seen.values()].filter((tree) => !isInUse(tree)).toReversed();
}

async function pruneRepoMetadata(trees: Worktree[]) {
  const repos = new Set(trees.map((t) => t.repo));
  for (const repo of repos) {
    await git(repo, ["worktree", "prune"]);
  }
}

type RemoveTree = (tree: Worktree) => Promise<boolean>;

async function safePruneOne(tree: Worktree, isInUse: InUse, remove?: RemoveTree) {
  try {
    const outcome = await pruneOutcome(tree);
    if (isInUse(tree)) {
      return "skip";
    }
    if (outcome === "removable" && remove && !(await remove(tree))) {
      return "kept";
    }
    return outcome;
  } catch {
    return "kept";
  }
}

async function pruneEach(trees: Worktree[], isInUse: InUse, remove?: RemoveTree) {
  const result: PruneResult = { removed: [], kept: 0 };
  for (const tree of trees) {
    const outcome = await safePruneOne(tree, isInUse, remove);
    if (outcome === "removable") {
      result.removed.push(tree.branch);
    } else if (outcome === "kept") {
      result.kept += 1;
    }
  }
  return result;
}

/** What `pruneWorktrees` would return, without changing anything. */
export async function previewPrune(trees: Worktree[], isInUse: InUse): Promise<PruneResult> {
  return pruneEach(pruneCandidates(trees, isInUse), isInUse);
}

/** Removes clean, unused pan worktrees and branches already merged into their local base. */
export async function pruneWorktrees(
  trees: Worktree[],
  isInUse: InUse,
  keepHead: KeepHead,
): Promise<PruneResult> {
  const candidates = pruneCandidates(trees, isInUse);
  await pruneRepoMetadata(candidates);
  return pruneEach(candidates, isInUse, async (tree) => removeWorktree(tree, keepHead));
}
