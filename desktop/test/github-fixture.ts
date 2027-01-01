import type { Page } from "playwright-core";

import type { Pan } from "../../src/core/pan.ts";
import { account, fakeGitHub, git, pull, type FakeGitHub } from "../../test/fake-github.ts";
import { withDesk } from "./harness.ts";
import { button } from "./review-fixture.ts";

export async function withGitHub(
  run: (page: Page, github: FakeGitHub, pan: Pan, restart: () => Promise<void>) => Promise<void>,
) {
  const github = await fakeGitHub({
    accounts: [account("ada"), account("bob"), { ...account("cy"), state: "refresh_expired" }],
    active: "ada",
    ids: 0,
    pulls: [
      pull(1, { author: "bob", requested: ["ada"], title: "Improve the editor" }),
      pull(2, { requested: ["bob"], assigned: ["ada"], title: "Fix scrolling" }),
    ],
  });
  try {
    await withDesk(async (page, pan, restart) => run(page, github, pan, restart));
  } finally {
    await github.close();
  }
}

export async function togglePulls(page: Page) {
  await page.keyboard.press("Meta+Shift+p");
  await page.getByRole("combobox", { name: "commands" }).fill(">pull requests");
  await page.keyboard.press("Enter");
}

export async function list(page: Page) {
  await togglePulls(page);
  await button(page, "Improve the editor").waitFor();
}

export async function seed(github: FakeGitHub, count = 1) {
  const work = github.root;
  const bare = work + "/acme/app.git";
  git(work, "init", "-q", "--bare", bare);
  git(bare, "config", "uploadpack.allowFilter", "true");
  git(bare, "config", "uploadpack.allowAnySHA1InWant", "true");
  const cwd = work + "/source";
  git(work, "init", "-q", "-b", "main", cwd);
  const files = Array.from({ length: count }, (_, i) =>
    i ? "src/editor/file" + String(i).padStart(3, "0") + ".ts" : "entry.ts",
  );
  for (const path of files) await Bun.write(cwd + "/" + path, "export const title = 'Draft'\n");
  git(cwd, "add", ".");
  git(cwd, "commit", "-qm", "start");
  const base = git(cwd, "rev-parse", "HEAD");
  git(cwd, "push", "-q", bare, "HEAD:refs/heads/main");
  for (const path of files)
    await Bun.write(
      cwd + "/" + path,
      "export const title = 'Published'\nexport const version = 1\n",
    );
  git(cwd, "add", ".");
  git(cwd, "commit", "-qm", "Publish the title");
  const head = git(cwd, "rev-parse", "HEAD");
  git(cwd, "push", "-q", bare, "HEAD:refs/pull/1/head");
  await github.change((state) =>
    Object.assign(state.pulls[0]!, {
      base,
      head,
      files,
      mergeBase: base,
      commits: [{ oid: head, subject: "Publish the title", parent: base }],
    }),
  );
  return files;
}

export async function detail(page: Page) {
  await list(page);
  await button(page, "Improve the editor").click();
  await button(page, "conversation").waitFor();
}

export async function files(page: Page) {
  await detail(page);
  await button(page, "files changed").click();
  await page
    .locator("[data-line]")
    .getByText(/Published/)
    .first()
    .waitFor();
}
