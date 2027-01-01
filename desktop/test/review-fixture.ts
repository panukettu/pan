import { expect, spyOn } from "bun:test";

import type { Page } from "playwright-core";

import type { Pan } from "../../src/core/pan.ts";
import { tempHome } from "../../test/fake-driver.ts";

export function git(cwd: string, ...args: string[]) {
  const process = Bun.spawnSync([
    "git",
    "-C",
    cwd,
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@t",
    ...args,
  ]);
  expect(process.exitCode, process.stderr.toString()).toBe(0);
  return process.stdout.toString().trim();
}

export async function repository() {
  const cwd = tempHome();
  git(cwd, "init", "-q", "-b", "main");
  await Bun.write(cwd + "/a.txt", "pear\napple\n");
  await Bun.write(cwd + "/before.txt", "renamed\n");
  await Bun.write(cwd + "/gone.txt", "removed\n");
  git(cwd, "add", ".");
  git(cwd, "commit", "-qm", "initial");
  git(cwd, "mv", "before.txt", "after.txt");
  git(cwd, "rm", "-q", "gone.txt");
  await Bun.write(cwd + "/a.txt", "plum\npeach\n");
  await Bun.write(cwd + "/added.txt", "staged\n");
  git(cwd, "add", "added.txt");
  await Bun.write(cwd + "/image.bin", new Uint8Array([0, 1, 2]));
  await Bun.write(cwd + "/new.txt", "untracked content\n");
  return cwd;
}

export async function session(pan: Pan, cwd: string, profile = "codex") {
  const { sessions } = await pan.start({ agents: [{ profile }], text: "FAST", cwd });
  return sessions[0]!.id;
}

export function button(page: Page, name: string) {
  return page.getByRole("button", { name, exact: true });
}

export async function open(page: Page, pan: Pan) {
  const cwd = await repository();
  const id = await session(pan, cwd);
  await page.locator("aside .row").first().click();
  await button(page, "review").click();
  await page.locator("[data-line]").getByText("pear", { exact: true }).first().waitFor();
  return { id, cwd };
}

export async function comment(page: Page) {
  const gutter = page.locator('[data-line-type=change-deletion][data-column-number="1"]').first();
  await gutter.click();
  await button(page, "add comment").click();
  await page.getByLabel("review comment", { exact: true }).fill("keep the pear");
  await button(page, "save comment").click();
}

export function holdPatch(pan: Pan, path: string, failure?: string) {
  const read = pan.reviewPatch.bind(pan);
  let release: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const patch = spyOn(pan, "reviewPatch").mockImplementation(async (request) => {
    if (request.path === path) {
      await hold;
      if (failure) {
        throw new Error(failure);
      }
    }
    return read(request);
  });
  return () => {
    release();
    patch.mockRestore();
  };
}

export function gate() {
  let release: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release: () => release() };
}

export async function begin(page: Page) {
  await page.locator("aside .row").first().click();
  await button(page, "review").click();
  await page.locator(".review-heading").first().waitFor();
}

export async function add(page: Page, text: string) {
  await button(page, "add comment").click();
  await page.getByLabel("review comment", { exact: true }).fill(text);
  await button(page, "save comment").click();
}

export async function setting(page: Page, name: string) {
  await button(page, "review settings").click();
  await button(page, name).click();
}
