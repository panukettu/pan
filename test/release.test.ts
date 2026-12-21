import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, statSync } from "node:fs";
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
  await Bun.write(path.join(repo, "versions.json"), JSON.stringify({ core: tag, desktop: tag }));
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
  git(repo, "tag", "v0.13.2-desktop");
  git(repo, "push", "-q", "origin", "v0.13.1");

  const onSide = await preflight(repo, "patch");
  expect(onSide.ok).toBe(false);
  expect(onSide.errors.some((e) => e.includes("must be on main"))).toBe(true);

  git(repo, "checkout", "-q", "main");
  const unmergedTag = await preflight(repo, "patch");
  expect(unmergedTag.ok).toBe(false);
  expect(unmergedTag.errors.join(" ")).toContain("v0.13.1");
  expect(unmergedTag.errors.join(" ")).toContain("v0.13.2-desktop");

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
  const releases = { core: "v0.21.4", desktop: "desktop-v0.21.1" };
  await Bun.write(path.join(repo, "versions.json"), JSON.stringify(releases));
  git(repo, "commit", "-qam", "components");
  git(repo, "tag", releases.desktop);
  git(repo, "tag", "v0.22.1-desktop");
  expect(await preflight(repo, "patch", "desktop")).toMatchObject({
    ok: true,
    tag: "v0.22.2-desktop",
  });
  expect((await preflight(repo, "patch", "core")).tag).toBe("v0.21.5-core");
  expect((await preflight(repo, "patch")).tag).toBe("v0.22.2");

  releases.core = "v0.21.5-core";
  await Bun.write(path.join(repo, "versions.json"), JSON.stringify(releases));
  await Bun.write(path.join(repo, "package.json"), JSON.stringify({ version: "0.21.5" }));
  git(repo, "commit", "-qam", "core patch");
  git(repo, "tag", releases.core);
  git(repo, "tag", "v0.22.2-desktop");
  expect(await preflight(repo, "patch", "desktop")).toMatchObject({
    ok: true,
    tag: "v0.22.3-desktop",
  });
  expect((await preflight(repo, "patch", "core")).tag).toBe("v0.21.6-core");
});

test("the first split release must publish both artifacts", async () => {
  const { repo } = await makeRepoWithOrigin();
  await Bun.write(
    path.join(repo, "versions.json"),
    JSON.stringify({
      core: "v0.13.0",
      desktop: "v0.12.0",
    }),
  );
  git(repo, "commit", "-qam", "prepare first release");
  const partial = await preflight(repo, "patch", "core");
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

const updateManifest = "stable-macos-arm64-update.json";
const updateArchive = "stable-macos-arm64-pan.app.tar.zst";
const desktopZip = "pan-desktop-darwin-arm64.zip";

async function stagingRepo() {
  const repo = tempHome();
  const scripts = { "build:release": "bash build.sh" };
  await Bun.write(path.join(repo, "package.json"), JSON.stringify({ version: "1.0.0", scripts }));
  await Bun.write(path.join(repo, "src/shared/version.ts"), Bun.file("src/shared/version.ts"));
  await Bun.write(path.join(repo, "install.sh"), "");
  await Bun.write(path.join(repo, "build.sh"), 'cp "$1"/* dist/');
  await Bun.write(path.join(repo, "desktop", updateManifest), "built manifest");
  await Bun.write(path.join(repo, "desktop", updateArchive), "built archive");
  const assets = {
    core: "pan-darwin-arm64.gz",
    desktop: desktopZip,
    "v1.0.0-core": "pan-darwin-arm64.gz",
    "v0.9.0-desktop": desktopZip,
    "v0.8.0": desktopZip,
  };
  for (const [dir, asset] of Object.entries(assets)) {
    const body = asset.endsWith(".gz") ? Bun.gzipSync(dir) : dir;
    await Bun.write(path.join(repo, dir, asset), body);
    const digest = new Bun.CryptoHasher("sha256").update(body).digest("hex");
    await Bun.write(path.join(repo, dir, asset + ".sha256"), `${digest}  ${asset}\n`);
  }
  await Bun.write(
    path.join(repo, "gh"),
    `#!/bin/bash
set -eu
source="$3"
shift 3
while (( $# )); do
  case "$1" in
    --dir) dest="$2"; shift ;;
    --pattern) if [[ -f "$source/$2" ]]; then cp "$source/$2" "$dest/"; fi; shift ;;
  esac
  shift
done
`,
  );
  chmodSync(path.join(repo, "gh"), 0o755);
  return repo;
}

async function stageRelease(repo: string, core: string, desktop: string, tag = core) {
  await Bun.write(path.join(repo, "versions.json"), JSON.stringify({ core, desktop }));
  const script = path.resolve(import.meta.dir, "../scripts/stage-release.sh");
  const result = Bun.spawnSync(["bash", script, tag], {
    cwd: repo,
    env: { ...process.env, PATH: `${repo}:${process.env["PATH"]}` },
    stderr: "pipe",
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return result.stderr.toString();
}

test.skipIf(process.platform !== "darwin")(
  "latest release carries the pinned desktop update pair and clears stale assets",
  async () => {
    const repo = await stagingRepo();
    const publish = path.join(repo, "dist/publish");
    const stale = Bun.file(path.join(publish, "pan-tui-darwin-arm64"));
    await Bun.write(stale, "stale");
    const manifest = Bun.file(path.join(publish, updateManifest));
    const archive = Bun.file(path.join(publish, updateArchive));
    await stageRelease(repo, "v1.0.0", "v1.0.0");
    expect(await stale.exists()).toBe(false);
    expect(await Bun.file(path.join(publish, "pan-darwin-arm64.gz")).exists()).toBe(true);
    expect(await Bun.file(path.join(publish, "pan-darwin-arm64")).exists()).toBe(false);
    expect(await Bun.file(path.join(repo, "dist/pan-darwin-arm64")).text()).toBe("core");
    expect(await manifest.text()).toBe("built manifest");
    expect(await archive.text()).toBe("built archive");
    expect(await Bun.file(path.join(publish, desktopZip)).exists()).toBe(true);

    await Bun.write(path.join(repo, "v0.9.0-desktop", updateManifest), "pinned manifest");
    await Bun.write(path.join(repo, "v0.9.0-desktop", updateArchive), "pinned archive");
    await stageRelease(repo, "v1.0.0-core", "v0.9.0-desktop");
    expect(await manifest.text()).toBe("pinned manifest");
    expect(await archive.text()).toBe("pinned archive");
    expect(await Bun.file(path.join(publish, desktopZip)).exists()).toBe(false);

    const warnings = await stageRelease(repo, "v1.0.0-core", "v0.8.0");
    expect(warnings).toContain("v0.8.0");
    expect(await manifest.exists()).toBe(false);
    expect(await archive.exists()).toBe(false);

    await stageRelease(repo, "v1.0.0-core", "v1.0.1-desktop", "v1.0.1-desktop");
    expect(await Bun.file(path.join(publish, "pan-darwin-arm64.gz")).exists()).toBe(false);
    expect(await Bun.file(path.join(publish, "pan-darwin-arm64")).exists()).toBe(false);
    expect(await Bun.file(path.join(repo, "dist/pan-darwin-arm64")).text()).toBe("v1.0.0-core");
    expect(statSync(path.join(repo, "dist/pan-darwin-arm64")).mode & 0o111).not.toBe(0);
  },
);
