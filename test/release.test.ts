import { expect, test } from "bun:test";
import path from "node:path";

import { preflight } from "../scripts/release.ts";
import { tempHome } from "./fake-driver.ts";

function git(cwd: string, ...args: string[]) {
  const config = ["user.name=t", "user.email=t@t", "commit.gpgsign=false"];
  const flags = config.flatMap((each) => ["-c", each]);
  const run = Bun.spawnSync(["git", ...flags, ...args], { cwd, stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr.toString()}`);
}

test("a release starts only from a clean, synced main that holds every release tag", async () => {
  const root = tempHome();
  const [repo, other] = [path.join(root, "repo"), path.join(root, "other")];
  git(root, "init", "-q", "--bare", "-b", "main", "origin.git");
  git(root, "clone", "-q", "origin.git", "repo");
  git(repo, "checkout", "-q", "-B", "main");
  await Bun.write(path.join(repo, "package.json"), JSON.stringify({ version: "0.13.0" }));
  const versions = { core: "v0.13.0", desktop: "v0.13.0" };
  await Bun.write(path.join(repo, "versions.json"), JSON.stringify(versions));
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "first");
  git(repo, "tag", "v0.13.0");
  git(repo, "push", "-q", "-u", "origin", "main", "v0.13.0");
  expect(await preflight(repo, "patch")).toMatchObject({ ok: true, tag: "v0.13.1" });
  expect((await preflight(repo, "minor", "desktop")).tag).toBe("v0.14.0-desktop");

  const errors = async () => (await preflight(repo, "patch")).errors.join("\n");
  git(repo, "checkout", "-q", "-b", "side");
  git(repo, "commit", "-q", "--allow-empty", "-m", "unmerged release");
  git(repo, "tag", "v0.13.1");
  expect(await errors()).toContain("must be on main");
  git(repo, "checkout", "-q", "main");
  expect(await errors()).toContain("unmerged release tag(s) not on main: v0.13.1");
  git(root, "clone", "-q", "origin.git", "other");
  git(other, "commit", "-q", "--allow-empty", "-m", "ahead");
  git(other, "push", "-q", "origin", "main");
  await Bun.write(path.join(repo, "package.json"), JSON.stringify({ version: "9.0.0" }));
  const all = await errors();
  expect(all).toContain("working tree must be clean");
  expect(all).toContain("behind origin/main");
  expect(all).toContain("versions.json core must match package.json");
});
