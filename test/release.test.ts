import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import path from "node:path";

import { bumpVersion, highestVersion, preflight } from "../scripts/release.ts";
import { tempHome } from "./fake-driver.ts";

function git(cwd: string, ...args: string[]) {
  const run = Bun.spawnSync(["git", "-C", cwd, ...args], { stderr: "pipe" });
  if (run.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")}: ${run.stderr.toString()}`);
  }
  return run.stdout.toString().trim();
}

async function makeRepoWithOrigin(version = "0.13.0") {
  const root = tempHome();
  const origin = path.join(root, "origin.git");
  const repo = path.join(root, "repo");
  mkdirSync(origin, { recursive: true });
  mkdirSync(repo, { recursive: true });
  git(origin, "init", "--bare", "-q", "-b", "main");
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "commit.gpgsign", "false");
  git(repo, "config", "user.name", "t");
  git(repo, "config", "user.email", "t@t");
  git(repo, "remote", "add", "origin", origin);
  await Bun.write(
    path.join(repo, "package.json"),
    `${JSON.stringify({ name: "pan", version }, null, 2)}\n`,
  );
  const tag = "v" + version;
  await Bun.write(
    path.join(repo, "versions.json"),
    JSON.stringify({ core: tag, tui: tag, desktop: tag }),
  );
  git(repo, "add", "package.json", "versions.json");
  git(repo, "commit", "-q", "-m", `chore: ${version}`);
  git(repo, "tag", `v${version}`);
  git(repo, "push", "-q", "-u", "origin", "main", `v${version}`);
  return { root, origin, repo };
}

test("semver bump and highestVersion pick max of package.json and tags", () => {
  expect(bumpVersion("0.13.2", "patch")).toBe("0.13.3");
  expect(bumpVersion("0.13.2", "minor")).toBe("0.14.0");
  expect(bumpVersion("0.13.2", "major")).toBe("1.0.0");
  expect(highestVersion("0.13.0", ["v0.12.9", "v0.13.1", "v0.2.0"])).toBe("0.13.1");
  expect(highestVersion("0.14.0", ["v0.13.9"])).toBe("0.14.0");
});

test("preflight passes on clean main synced with origin and warns on sibling worktree ahead", async () => {
  const { repo } = await makeRepoWithOrigin("0.13.2");
  git(repo, "checkout", "-q", "-b", "pan/main/codex/13-12/01-00");
  git(repo, "commit", "-q", "--allow-empty", "-m", "side work");
  git(repo, "checkout", "-q", "main");

  const result = await preflight(repo, "patch");
  expect(result.ok).toBe(true);
  expect(result.errors).toEqual([]);
  expect(result.next).toBe("0.13.3");
  expect(result.tag).toBe("v0.13.3");
  expect(result.warnings.some((w) => w.includes("pan/main/codex/13-12/01-00"))).toBe(true);
});

test("preflight fails on side branch, dirty tree, behind origin, or unmerged v* tag", async () => {
  const { root, origin, repo } = await makeRepoWithOrigin("0.13.0");

  // Unmerged v0.13.1 tag on a side branch (the exact v0.13.1 incident).
  git(repo, "checkout", "-q", "-b", "pan/main/codex/side");
  git(repo, "commit", "-q", "--allow-empty", "-m", "unmerged release");
  git(repo, "tag", "v0.13.1");
  git(repo, "tag", "v0.13.2-tui");
  git(repo, "push", "-q", "origin", "v0.13.1");

  const onSide = await preflight(repo, "patch");
  expect(onSide.ok).toBe(false);
  expect(onSide.errors.some((e) => e.includes("must be on main"))).toBe(true);

  git(repo, "checkout", "-q", "main");
  const unmergedTag = await preflight(repo, "patch");
  expect(unmergedTag.ok).toBe(false);
  expect(unmergedTag.errors.join(" ")).toContain("v0.13.1");
  expect(unmergedTag.errors.join(" ")).toContain("v0.13.2-tui");

  // Merge side branch, then simulate origin/main advancing ahead of local main.
  git(repo, "merge", "-q", "--ff-only", "pan/main/codex/side");
  git(repo, "push", "-q", "origin", "main");
  const other = path.join(root, "other");
  git(root, "clone", "-q", origin, other);
  git(other, "config", "commit.gpgsign", "false");
  git(other, "config", "user.name", "t");
  git(other, "config", "user.email", "t@t");
  git(other, "commit", "-q", "--allow-empty", "-m", "remote ahead");
  git(other, "push", "-q", "origin", "main");

  await Bun.write(path.join(repo, "dirty.txt"), "x");
  const dirtyAndBehind = await preflight(repo, "patch");
  expect(dirtyAndBehind.ok).toBe(false);
  expect(dirtyAndBehind.errors.some((e) => e.includes("clean"))).toBe(true);
  expect(dirtyAndBehind.errors.some((e) => e.includes("behind origin/main"))).toBe(true);
});

test("component tags put the version first and advance independently", async () => {
  const { repo } = await makeRepoWithOrigin("0.21.4");
  const releases = { core: "v0.21.4", tui: "v0.22.0-tui", desktop: "desktop-v0.21.1" };
  await Bun.write(path.join(repo, "versions.json"), JSON.stringify(releases));
  git(repo, "commit", "-qam", "components");
  git(repo, "tag", releases.desktop);
  git(repo, "tag", releases.tui);
  git(repo, "tag", "v0.22.1-tui");
  expect(await preflight(repo, "patch", "desktop")).toMatchObject({
    ok: true,
    tag: "v0.21.2-desktop",
  });
  expect((await preflight(repo, "patch", "tui")).tag).toBe("v0.22.2-tui");
  expect((await preflight(repo, "patch", "core")).tag).toBe("v0.21.5-core");
  expect((await preflight(repo, "patch")).tag).toBe("v0.22.2");

  releases.core = "v0.21.5-core";
  await Bun.write(path.join(repo, "versions.json"), JSON.stringify(releases));
  await Bun.write(path.join(repo, "package.json"), JSON.stringify({ version: "0.21.5" }));
  git(repo, "commit", "-qam", "core patch");
  git(repo, "tag", releases.core);
  git(repo, "tag", "v0.21.2-desktop");
  expect(await preflight(repo, "patch", "desktop")).toMatchObject({
    ok: true,
    tag: "v0.21.3-desktop",
  });
  expect((await preflight(repo, "patch", "core")).tag).toBe("v0.21.6-core");
});

test("the first split release must publish all three artifacts", async () => {
  const { repo } = await makeRepoWithOrigin();
  await Bun.write(
    path.join(repo, "versions.json"),
    JSON.stringify({
      core: "v0.13.0",
      tui: "v0.12.0",
      desktop: "v0.12.0",
    }),
  );
  git(repo, "commit", "-qam", "prepare first release");
  const partial = await preflight(repo, "patch", "desktop");
  expect(partial.errors.join(" ")).toContain("release all");
  expect((await preflight(repo, "minor")).ok).toBe(true);
});

test("preflight rejects a manifest whose core disagrees with the package", async () => {
  const { repo } = await makeRepoWithOrigin();
  await Bun.write(path.join(repo, "package.json"), JSON.stringify({ version: "3.0.0" }));
  git(repo, "commit", "-qam", "drift");
  const release = await preflight(repo, "patch", "desktop");
  expect(release.errors.join(" ")).toContain("package.json");
});
