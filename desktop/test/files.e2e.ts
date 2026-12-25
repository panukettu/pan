import { expect, test, onTestFinished } from "bun:test";
import { mkdtemp, rm, symlink } from "node:fs/promises";

import type { Page } from "playwright-core";

import { tempHome } from "../../test/fake-driver.ts";
import { withDesk } from "./harness.ts";

async function openFiles(page: Page) {
  await page.getByRole("button", { name: "files", exact: true }).click();
  return page.getByRole("region", { name: "working folder" });
}

test("browse the launch folder, then follow a selected session and refresh", async () => {
  await withDesk(async (page, pan) => {
    const cwd = await mkdtemp("/tmp/pan-files-");
    onTestFinished(async () => rm(cwd, { recursive: true }));
    await Bun.write(cwd + "/notes/plan.md", "<script>plants</script>");
    await symlink("/tmp", cwd + "/outside");
    const prompt = page.getByRole("textbox", { name: "message", exact: true });
    await prompt.fill("/cd " + cwd);
    await prompt.press("Enter");
    await page.locator(".compose .path").getByText(cwd).waitFor();
    const files = await openFiles(page);
    await files.getByText("notes", { exact: true }).waitFor();
    expect(await files.getByText("outside").count()).toBe(0);
    await files.getByText("notes", { exact: true }).click();
    await files.getByText("plan.md").click();
    await files.getByText("<script>plants</script>").waitFor();
    expect(await files.getByText(/changes/).count()).toBe(0);
    await page.keyboard.press("Escape");
    await files.waitFor({ state: "hidden" });
    const other = tempHome();
    await Bun.write(other + "/photo.png", new Uint8Array([0, 1, 2]));
    await pan.start({ agents: [{ profile: "codex" }], cwd: other, text: "FAST" });
    await page.getByRole("navigation").getByText("title codex").click();
    await page.getByRole("heading", { level: 1, name: "title codex" }).waitFor();
    await openFiles(page);
    await files.getByText("photo.png").click();
    await files.getByText("binary file").waitFor();
    await Bun.write(other + "/draft.txt", "a draft");
    await files.getByLabel("refresh files").click();
    await files.getByText("draft.txt").waitFor();
    await page.getByLabel("more actions").click();
    await files.waitFor({ state: "hidden" });
    await page.getByRole("button", { name: "open folder in editor" }).waitFor();
  });
}, 15000);

function git(cwd: string, ...args: string[]) {
  const proc = Bun.spawnSync(["git", "-C", cwd, ...args]);
  expect(proc.exitCode, proc.stderr.toString()).toBe(0);
}

async function repository() {
  const root = tempHome();
  const cwd = root + "/src";
  const path = cwd + "/[one] file.txt";
  await Bun.write(path, "first\n");
  await Bun.write(cwd + "/o file.txt", "unrelated\n");
  git(root, "init");
  git(root, "add", ".");
  git(root, "-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-m", "base");
  await Bun.write(path, "second\n");
  git(root, "add", "src");
  await Bun.write(path, "third\n");
  await Bun.write(cwd + "/o file.txt", "fourth\n");
  await Bun.write(cwd + "/new.md", "new note\n");
  await Bun.write(root + "/outside", "hidden");
  return { root, cwd };
}

test("inspect staged, unstaged and untracked changes within a repo subfolder", async () => {
  await withDesk(async (page, pan) => {
    const { root, cwd } = await repository();
    await pan.start({ agents: [{ profile: "codex" }], cwd, text: "FAST" });
    await page.getByRole("navigation").getByText("title codex").click();
    const files = await openFiles(page);
    await files.getByRole("button", { name: /changes/ }).click();
    expect(await files.getByText("outside").count()).toBe(0);
    await files.getByLabel("staged [one] file.txt", { exact: true }).click();
    await files.getByText("-first", { exact: true }).waitFor();
    await files.getByText("+second", { exact: true }).waitFor();
    await files.getByLabel("unstaged [one] file.txt", { exact: true }).click();
    await files.getByText("-second", { exact: true }).waitFor();
    await files.getByText("+third", { exact: true }).waitFor();
    expect(await files.getByText("+fourth").count()).toBe(0);
    await files.getByLabel("untracked new.md").click();
    await files.getByText("+new note", { exact: true }).waitFor();
    await Bun.write(cwd + "/new.md", "amended\n");
    await files.getByLabel("refresh files").click();
    await files.getByText("+amended", { exact: true }).waitFor();
    await page.setViewportSize({ width: 490, height: 560 });
    await files.getByLabel("back to list").click();
    await files.getByLabel("untracked new.md").waitFor();
    await files.getByLabel("untracked new.md").click();
    git(root, "add", "src");
    await files.getByLabel("refresh files").click();
    await files.getByLabel("staged new.md", { exact: true }).waitFor();
  });
}, 15000);

test("reconnecting to a core without files leaves the other tools available", async () => {
  await withDesk(async (page, pan, restart) => {
    const info = await pan.hostInfo();
    pan.hostInfo = async () => ({ ...info, capabilities: [] });
    await restart();
    await page.getByLabel("files", { exact: true }).waitFor({ state: "detached" });
    await page.getByText("connected", { exact: true }).waitFor();
    await page.getByLabel("more actions").click();
    await page.getByRole("button", { name: "open folder in editor" }).waitFor();
  });
}, 15000);

test("files panel toggles via Ctrl+X and /files", async () => {
  await withDesk(async (page) => {
    const files = page.getByRole("region", { name: "working folder" });
    const prompt = page.getByRole("textbox", { name: "message", exact: true });
    await prompt.fill("/files");
    await prompt.press("Enter");
    await files.waitFor({ state: "visible" });
    await page.keyboard.press("Control+x");
    await files.waitFor({ state: "hidden" });
    await page.keyboard.press("Control+x");
    await files.waitFor({ state: "visible" });
  });
}, 15000);

test("the files panel stays while I write, yields Escape to suggestions and lists a turn's files", async () => {
  await withDesk(async (page, pan) => {
    const cwd = tempHome();
    await Bun.write(cwd + "/plan.md", "plants");
    await pan.start({ agents: [{ profile: "codex" }], cwd, text: "FAST" });
    await page.getByRole("navigation").getByText("title codex").click();
    const files = await openFiles(page);
    await files.getByText("plan.md").click();
    const preview = files.getByText("plants", { exact: true });
    await preview.waitFor();
    const prompt = page.getByRole("textbox", { name: "message", exact: true });
    await prompt.click();
    await prompt.fill("/mo");
    const suggestions = page.getByRole("listbox", { name: "suggestions" });
    await suggestions.waitFor();
    await prompt.press("Escape");
    await suggestions.waitFor({ state: "hidden" });
    expect(await preview.isVisible()).toBe(true);
    await Bun.write(cwd + "/made.txt", "by the turn");
    await prompt.fill("SLOW write it");
    await prompt.press("Enter");
    await page.getByText("codex heard: SLOW write it").waitFor();
    await files.getByText("made.txt").waitFor();
    expect(await preview.isVisible()).toBe(true);
    await prompt.press("Escape");
    await files.waitFor({ state: "hidden" });
  });
}, 15000);

test("request shortcuts answer beside an open files panel but not under it", async () => {
  await withDesk(async (page, pan) => {
    const prompt = page.getByRole("textbox", { name: "message", exact: true });
    await prompt.fill("PERMIT");
    await prompt.press("Enter");
    await page.getByRole("button", { name: "deny", exact: true }).waitFor();
    await (await openFiles(page)).getByText("studio").first().waitFor();
    await page.setViewportSize({ width: 1152, height: 500 });
    await prompt.press("Control+n");
    await Bun.sleep(200);
    expect(await pan.pending()).toHaveLength(1);
    await page.setViewportSize({ width: 1152, height: 900 });
    await prompt.press("Control+n");
    await page.getByText("codex heard: PERMIT (deny)").waitFor();
  });
}, 15000);

test("narrow-viewport sidebar actions hide the files popover so it does not cover the sidebar", async () => {
  await withDesk(async (page) => {
    await page.setViewportSize({ width: 700, height: 700 });
    await page.keyboard.press("Meta+b");
    const files = await openFiles(page);
    expect(await files.isVisible()).toBe(true);
    await page.keyboard.press("Meta+Shift+f");
    await files.waitFor({ state: "hidden" });
    expect(await page.getByRole("navigation").isVisible()).toBe(true);
  });
}, 15000);
