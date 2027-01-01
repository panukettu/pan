import { test, expect, spyOn } from "bun:test";
import { chmod } from "node:fs/promises";

import type { Page } from "playwright-core";

import type { Pan } from "../../src/core/pan.ts";
import { git, type FakeGitHub } from "../../test/fake-github.ts";
import { seed, togglePulls, withGitHub, detail } from "./github-fixture.ts";
import { button } from "./review-fixture.ts";

async function clone(github: FakeGitHub) {
  await seed(github);
  const cwd = github.root + "/source";
  const bare = github.root + "/acme/app.git";
  git(bare, "config", "http.receivepack", "true");
  git(cwd, "push", "-q", bare, "HEAD:refs/heads/feat/one");
  git(cwd, "remote", "add", "origin", "https://github.com/acme/app");
  await github.change((s) => {
    s.repos = [{ name: "acme/app", permissions: { ada: "WRITE" } }];
  });
  return cwd;
}
test("a session starts at the displayed head and pushes back to the original branch", async () => {
  await withGitHub(async (page, github, pan) => {
    const cwd = await clone(github);
    await detail(page);
    await button(page, "work").click();
    await page.getByLabel("clone folder").fill(cwd);
    await page.getByLabel("task", { exact: true }).fill("FAST");
    await button(page, "start session").click();
    await page
      .locator("aside .row[data-id][aria-current=true]")
      .first()
      .waitFor({ state: "attached" });
    const work = (await pan.sessions())[0]!.cwd;
    expect(work).not.toEqual(cwd);
    expect(git(work, "rev-parse", "HEAD")).toEqual((await github.state()).pulls[0]!.head);
    git(work, "commit", "-qm", "fix editor", "--allow-empty");
    await togglePulls(page);
    await button(page, "back to pull requests").click();
    await button(page, "push session branch").click();
    await page.getByText("fix editor", { exact: true }).waitFor();
    expect(await page.locator(".pull-plan").innerText()).toContain("updates acme/app#1");
    const pushed = git(work, "rev-parse", "HEAD");
    const push = pan.pushBranch.bind(pan);
    spyOn(pan, "pushBranch").mockImplementation(async (request) => {
      const result = await push(request);
      if (result.kind === "done") {
        await github.change((s) => {
          s.pulls[0]!.head = pushed;
        });
      }
      return result;
    });
    const seen = spyOn(pan, "seePullRequest");
    await button(page, "push branch").click();
    await button(page, "confirm push branch").click();
    await page.getByText("branch pushed").waitFor();
    for (let i = 0; i < 80 && !seen.mock.calls.length; i++) await Bun.sleep(20);
    const fresh = await pan.pullRequest({ login: "ada", owner: "acme", repo: "app", number: 1 });
    if (fresh.kind !== "ok") throw Error(fresh.kind);
    expect(seen.mock.calls.map(([shown]) => shown)).toEqual([
      { pr: fresh.value.pr, head: pushed, updatedAt: fresh.value.updatedAt },
    ]);
    expect(git(github.root + "/acme/app.git", "rev-parse", "feat/one")).toBe(
      git(work, "rev-parse", "HEAD"),
    );
  });
}, 20000);
test("fork launch and setup both identify the fork before code runs", async () => {
  await withGitHub(async (page, github, pan) => {
    const cwd = await clone(github);
    await github.change((s) => {
      s.pulls[0]!.headOwner = "bob";
    });
    await Bun.write(
      pan.config.home + "/bootstrap.json",
      JSON.stringify({ [cwd]: { copy: [], commands: [["echo", "test"]] } }),
    );
    await detail(page);
    await button(page, "work").click();
    await page.getByLabel("clone folder").fill(cwd);
    await page.getByLabel("task", { exact: true }).fill("FAST");
    await button(page, "start session on fork").click();
    const confirm = page.getByRole("dialog");
    expect(await confirm.innerText()).toContain("bob:feat/one");
    expect(await confirm.innerText()).toContain("agent instructions and settings");
    expect(await pan.sessions()).toHaveLength(0);
    const fetch = spyOn(pan, "pullRequest");
    await button(page, "confirm start session on fork").click();
    const setup = page.getByRole("dialog", { name: "Worktree setup" });
    const head = (await github.state()).pulls[0]!.head;
    const sha = setup.locator(`[title="${head}"]`);
    await sha.waitFor({ timeout: 1800 });
    expect(await sha.innerText()).toBe(head.slice(0, 10));
    expect(await setup.innerText()).toContain("bob/app");
    expect(await setup.innerText()).toContain("feat/one");
    expect(fetch).not.toHaveBeenCalled();
    expect(await setup.innerText()).toContain("stranger’s code");
    expect(await setup.innerText()).toContain("agent instructions and settings");
    await button(page, "Cancel").click();
    expect(await pan.sessions()).toHaveLength(0);
  });
}, 20000);

async function forkSession(github: FakeGitHub, pan: Pan) {
  const cwd = await clone(github);
  git(cwd, "clone", "-q", "--bare", github.root + "/acme/app.git", github.root + "/bob/app.git");
  await github.change((s) => {
    Object.assign(s.pulls[0]!, { headOwner: "bob", maintainersPush: true });
    s.repos!.push({ name: "bob/app", parent: "acme/app", permissions: { ada: "WRITE" } });
  });
  const pr = { login: "ada", owner: "acme", repo: "app", number: 1 };
  const head = (await github.state()).pulls[0]!.head;
  const { sessions, errors } = await pan.start({
    agents: [{ profile: "codex" }],
    cwd,
    text: "FAST",
    pr: { pr, head },
  });
  const [work] = sessions;
  if (!work) throw Error(errors.join());
  git(work.cwd, "commit", "-qm", "fork update", "--allow-empty");
  return work;
}
async function hook(cwd: string, folder: string) {
  const path = cwd + "/" + folder + "/pre-push";
  await Bun.write(path, "#!/bin/sh\nexit 1\n");
  await chmod(path, 0o755);
  git(cwd, "config", "core.hooksPath", folder);
  return path;
}
async function pushDialog(page: Page, id: string) {
  await page.locator(`aside .row[data-id="${id}"]`).click();
  await togglePulls(page);
  await button(page, "push session branch").click();
  await button(page, "push branch").click();
  return page.getByRole("dialog", { name: "push branch" });
}
test("a fork push names the hook and source PR in the confirmation", async () => {
  await withGitHub(async (page, github, pan) => {
    const work = await forkSession(github, pan);
    const original = await hook(work.cwd, ".hooks");
    const dialog = await pushDialog(page, work.id);
    expect(await dialog.innerText()).toContain("code from acme/app#1");
    expect(await dialog.innerText()).toContain("code from uncommitted files");
    expect(await dialog.getByTitle(original).innerText()).toBe("./.hooks/pre-push");
    expect(github.pushes()).toEqual([]);
  });
}, 15000);
test("changing the hook makes the push stale and requires fresh confirmation", async () => {
  await withGitHub(async (page, github, pan) => {
    const work = await forkSession(github, pan);
    const original = await hook(work.cwd, ".hooks");
    const push = spyOn(pan, "pushBranch");
    const dialog = await pushDialog(page, work.id);
    const replacement = await hook(work.cwd, "changed hooks");
    await button(page, "confirm push branch").click();
    await page.getByText("push plan changed", { exact: true }).waitFor();
    await page.locator(".pull-plan").getByTitle(replacement).waitFor();
    expect(await dialog.count()).toBe(0);
    expect(push).toHaveBeenCalledTimes(1);
    expect(push.mock.calls[0]![0].target.forkHook).toBe(original);
    await button(page, "push branch").click();
    expect(await dialog.getByTitle(replacement).innerText()).toBe("./changed hooks/pre-push");
    expect(github.pushes()).toEqual([]);
  });
}, 20000);
test("a child creating a branch sees the fork warning without a PR and a wrapped isolated hook", async () => {
  await withGitHub(async (page, github, pan) => {
    const work = await forkSession(github, pan);
    const folder = "hooks " + "x".repeat(90) + " \u202eodd";
    const path = await hook(work.cwd, folder);
    const { sessions } = await pan.start({
      agents: [{ profile: "codex" }],
      parentId: work.id,
      cwd: work.cwd,
      worktree: "none",
      text: "FAST",
    });
    await page.locator(`aside .row[data-id="${work.id}"][aria-expanded]`).press("ArrowRight");
    const dialog = await pushDialog(page, sessions[0]!.id);
    await page.setViewportSize({ width: 540, height: 780 });
    expect(await dialog.innerText()).toContain("code from a fork");
    expect(await dialog.innerText()).not.toContain("acme/app#1");
    const label = dialog.getByTitle(path);
    expect(await label.innerText()).toBe("./hooks " + "x".repeat(90) + " \\u202eodd/pre-push");
    expect(await label.evaluate((el) => !!el.closest("bdi"))).toBe(true);
    expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(github.pushes()).toEqual([]);
  });
}, 20000);
test("a fork with no executable hook leaves the push confirmation unchanged", async () => {
  await withGitHub(async (page, github, pan) => {
    const work = await forkSession(github, pan);
    const dialog = await pushDialog(page, work.id);
    expect(await dialog.innerText()).not.toMatch(/This runs|pre-push|code from/);
    expect(await button(page, "confirm push branch").isEnabled()).toBe(true);
    expect(github.pushes()).toEqual([]);
  });
}, 15000);

test("hook paths escape control characters and line separators in the plan and confirmation", async () => {
  await withGitHub(async (page, github, pan) => {
    const work = await forkSession(github, pan);
    await hook(work.cwd, "ok\nline\t\u0085\u2028\u2029.hooks");
    const dialog = await pushDialog(page, work.id);
    const label = "./ok\\u000aline\\u0009\\u0085\\u2028\\u2029.hooks/pre-push";
    expect(await dialog.locator(".pull-hook").textContent()).toBe(label);
    await button(page, "cancel").click();
    expect(await page.locator(".pull-plan .pull-hook").textContent()).toBe(label);
  });
}, 15000);

test("a refused fork push shows the refusal without a hook warning", async () => {
  await withGitHub(async (page, github, pan) => {
    const work = await forkSession(github, pan);
    await hook(work.cwd, ".hooks");
    await github.change((state) => {
      state.pulls[0]!.state = "CLOSED";
    });
    await page.locator(`aside .row[data-id="${work.id}"]`).click();
    await togglePulls(page);
    await button(page, "push session branch").click();
    await page.locator(".pull-plan").getByRole("alert").waitFor();
    expect(await button(page, "push branch").count()).toBe(0);
    expect(await page.locator(".pull-plan").innerText()).not.toContain("This runs");
  });
}, 15000);
