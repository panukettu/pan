import nodePath from "node:path";

export type Bump = "patch" | "minor" | "major";

export interface ReleaseCheck {
  ok: boolean;
  errors: string[];
  warnings: string[];
  current: string;
  next: string;
  tag: string;
}

interface CmdResult {
  ok: boolean;
  out: string;
  err: string;
}

const SEMVER = /^v?(?<major>\d+)\.(?<minor>\d+)\.(?<patch>\d+)$/u;

function parseSemver(raw: string): [number, number, number] | null {
  const g = SEMVER.exec(raw.trim())?.groups;
  return g ? [Number(g["major"]), Number(g["minor"]), Number(g["patch"])] : null;
}

export function compareSemver(a: string, b: string) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    return a.localeCompare(b);
  }
  return pa[0] - pb[0] || pa[1] - pb[1] || pa[2] - pb[2];
}

export function bumpVersion(current: string, bump: Bump) {
  const parsed = parseSemver(current);
  if (!parsed) {
    throw new Error(`invalid semver: ${current}`);
  }
  const [major, minor, patch] = parsed;
  if (bump === "major") {
    return `${major + 1}.0.0`;
  }
  if (bump === "minor") {
    return `${major}.${minor + 1}.0`;
  }
  return `${major}.${minor}.${patch + 1}`;
}

export function highestVersion(pkgVersion: string, tags: string[]) {
  const versions = [pkgVersion, ...tags.map((t) => t.replace(/^v/u, ""))].filter(
    (v) => parseSemver(v) !== null,
  );
  versions.sort(compareSemver);
  return versions.at(-1) ?? pkgVersion;
}

async function runCmd(cwd: string, argv: string[], inherit = false): Promise<CmdResult> {
  const proc = Bun.spawn(argv, {
    cwd,
    stdin: "ignore",
    stdout: inherit ? "inherit" : "pipe",
    stderr: inherit ? "inherit" : "pipe",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  const [out, err, code] = await Promise.all([
    inherit ? Promise.resolve("") : new Response(proc.stdout).text(),
    inherit ? Promise.resolve("") : new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { ok: code === 0, out: out.trim(), err: err.trim() };
}

async function git(repo: string, args: string[]) {
  return runCmd(repo, ["git", ...args]);
}

async function unmergedTags(repo: string, tags: string[]) {
  const bad: string[] = [];
  for (const tag of tags) {
    if (!parseSemver(tag)) {
      continue;
    }
    const anc = await git(repo, ["merge-base", "--is-ancestor", tag, "HEAD"]);
    if (!anc.ok) {
      bad.push(tag);
    }
  }
  return bad;
}

async function siblingWarnings(repo: string) {
  const refs = await git(repo, [
    "for-each-ref",
    "--format=%(refname:short)",
    "refs/heads/pan/main/",
  ]);
  if (!refs.ok || !refs.out) {
    return [];
  }
  const warnings: string[] = [];
  for (const ref of refs.out.split("\n").filter(Boolean)) {
    const count = await git(repo, [
      "rev-list",
      "--cherry-pick",
      "--right-only",
      "--count",
      `HEAD...${ref}`,
    ]);
    const n = Number(count.out);
    if (count.ok && n > 0) {
      warnings.push(`sibling worktree branch ${ref} is ${n} commit(s) ahead of main`);
    }
  }
  return warnings;
}

async function checkRemoteSync(repo: string, errors: string[]) {
  const fetched = await git(repo, ["fetch", "--quiet", "origin", "--tags"]);
  if (!fetched.ok) {
    errors.push(`git fetch origin --tags failed: ${fetched.err}`);
    return;
  }
  const behind = await git(repo, ["rev-list", "--count", "HEAD..origin/main"]);
  if (!behind.ok) {
    errors.push("origin/main ref not found");
    return;
  }
  if (Number(behind.out) > 0) {
    errors.push(`main is ${behind.out} commit(s) behind origin/main`);
  }
}

async function checkNextTag(repo: string, tag: string, tags: string[], errors: string[]) {
  if (tags.includes(tag)) {
    errors.push(`tag ${tag} already exists locally`);
    return;
  }
  const remote = await git(repo, ["ls-remote", "--tags", "origin", `refs/tags/${tag}`]);
  if (remote.ok && remote.out) {
    errors.push(`tag ${tag} already exists on origin`);
  }
}

export async function preflight(repo: string, bump: Bump): Promise<ReleaseCheck> {
  const errors: string[] = [];
  const branch = await git(repo, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (!branch.ok || branch.out !== "main") {
    errors.push(`must be on main (currently on ${branch.out || "unknown"})`);
  }
  const status = await git(repo, ["status", "--porcelain"]);
  if (!status.ok || status.out) {
    errors.push("working tree must be clean before releasing");
  }
  await checkRemoteSync(repo, errors);
  const tagList = await git(repo, ["tag", "-l", "v*"]);
  const tags = tagList.ok && tagList.out ? tagList.out.split("\n").filter(Boolean) : [];
  const unmerged = await unmergedTags(repo, tags);
  if (unmerged.length > 0) {
    errors.push(`unmerged release tag(s) not on main: ${unmerged.join(", ")}`);
  }
  const pkg = (await Bun.file(nodePath.join(repo, "package.json")).json()) as { version: string };
  const current = highestVersion(pkg.version, tags);
  const next = bumpVersion(current, bump);
  const tag = `v${next}`;
  await checkNextTag(repo, tag, tags, errors);
  const warnings = await siblingWarnings(repo);
  return { ok: errors.length === 0, errors, warnings, current, next, tag };
}

async function verifyAll(repo: string) {
  const steps: string[][] = [
    ["bun", "run", "check"],
    ["bun", "run", "lint"],
    ["bun", "run", "fmt:check"],
    ["bun", "test", "test/"],
  ];
  for (const argv of steps) {
    const res = await runCmd(repo, argv, true);
    if (!res.ok) {
      throw new Error(`verification failed: ${argv.join(" ")}`);
    }
  }
}

async function writeVersion(repo: string, next: string) {
  const pkgPath = nodePath.join(repo, "package.json");
  const raw = await Bun.file(pkgPath).text();
  const updated = raw.replace(/"version":\s*"[^"]+"/u, `"version": "${next}"`);
  if (updated === raw) {
    throw new Error("failed to update version in package.json");
  }
  await Bun.write(pkgPath, updated);
}

async function cutAndPush(repo: string, next: string, tag: string) {
  await writeVersion(repo, next);
  const steps = [
    ["add", "package.json"],
    ["commit", "-m", `chore: ${next}`],
    ["tag", tag],
  ];
  for (const args of steps) {
    const res = await git(repo, args);
    if (!res.ok) {
      throw new Error(`git ${args.join(" ")} failed: ${res.err}`);
    }
  }
  const pushed = await git(repo, ["push", "--atomic", "origin", "main", tag]);
  if (!pushed.ok) {
    await git(repo, ["tag", "-d", tag]);
    throw new Error(
      `push failed (deleted local tag ${tag}; undo commit with 'git reset --soft HEAD~1'): ${pushed.err}`,
    );
  }
}

function parseCli(argv: string[]): { bump: Bump; dryRun: boolean } {
  const flags = new Set(argv.filter((a) => a.startsWith("--")));
  const positional = argv.filter((a) => !a.startsWith("--"));
  const [bump] = positional;
  if (bump === "patch" || bump === "minor" || bump === "major") {
    return { bump, dryRun: flags.has("--dry-run") };
  }
  process.stderr.write("usage: bun run release <patch|minor|major> [--dry-run]\n");
  process.exit(1);
}

async function main() {
  const { bump, dryRun } = parseCli(process.argv.slice(2));
  const repo = process.cwd();
  const check = await preflight(repo, bump);
  for (const warning of check.warnings) {
    process.stderr.write(`warning: ${warning}\n`);
  }
  if (!check.ok) {
    for (const error of check.errors) {
      process.stderr.write(`error: ${error}\n`);
    }
    process.exit(1);
  }
  process.stdout.write(`release ${check.current} -> ${check.next} (${check.tag})\n`);
  if (dryRun) {
    return;
  }
  await verifyAll(repo);
  await cutAndPush(repo, check.next, check.tag);
  process.stdout.write(`pushed main and ${check.tag}\n`);
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
