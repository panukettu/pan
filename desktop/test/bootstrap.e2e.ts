import { expect, test } from "bun:test";
import { existsSync } from "node:fs";

import type { Page } from "playwright-core";

import { tempHome } from "../../test/fake-driver.ts";
import { withDesk } from "./harness.ts";

const setup = { copy: ["key"], commands: [["cp", "key", "ready"]] };

async function repo() {
  const root = tempHome();
  await Bun.write(root + "/.gitignore", "key\nready\n");
  await Bun.write(root + "/key", "private-data");
  for (const args of [
    ["init", "-qb", "main"],
    ["add", ".gitignore"],
    ["commit", "-qm", "base"],
  ]) {
    const run = Bun.spawnSync(
      ["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
      { cwd: root },
    );
    expect(run.success, run.stderr.toString()).toBe(true);
  }
  return root;
}

function prompt(page: Page) {
  return page.getByRole("textbox", { name: "message", exact: true });
}

async function submit(page: Page, text: string) {
  await prompt(page).fill(text);
  await prompt(page).press("Enter");
}

async function enterRepo(page: Page, root: string) {
  await submit(page, "/cd " + root);
  await page
    .locator(".compose .path")
    .getByText(root.split("/").at(-1)!)
    .first()
    .waitFor({ state: "attached" });
}

function dialog(page: Page) {
  return page.getByRole("dialog", { name: "Worktree setup" });
}

async function configureDesktop(page: Page, root: string, file: string) {
  const existing = { "/another/project": { commands: [["false"]] } };
  await Bun.write(file, JSON.stringify(existing));
  await page.keyboard.press("Meta+,");
  await page.getByRole("button", { name: "host", exact: true }).click();
  await page.getByRole("button", { name: "Worktree setup" }).click();
  await page.getByText(file, { exact: true }).waitFor();
  await page.getByLabel("Project setup JSON").fill(JSON.stringify(setup));
  await page.getByRole("button", { name: "Save setup" }).click();
  await page.getByText("Setup saved", { exact: true }).waitFor();
  expect(await Bun.file(file).json()).toEqual({ ...existing, [root]: setup });
  await page.keyboard.press("Escape");
}

test("desktop edits host setup and cancels without losing input, then approves once for create and reviews changes on restore", async () => {
  await withDesk(async (page, pan) => {
    const root = await repo();
    const file = pan.config.home + "/bootstrap.json";
    await pan.settings({
      worktree: "worktree",
      "worktreeCleanup.release": true,
      permissions: "ask",
    });
    await enterRepo(page, root);
    await configureDesktop(page, root, file);
    await submit(page, "FAST build once");
    const modal = dialog(page);
    await modal.getByText(root, { exact: true }).waitFor();
    const text = await modal.innerText();
    expect(text).toContain("key");
    expect(text).toContain("cp");
    expect(text).toContain("ready");
    expect(text).not.toContain("private-data");
    await modal.getByRole("button", { name: "Cancel" }).click();
    await page.getByText("Worktree setup cancelled", { exact: true }).waitFor();
    expect(await prompt(page).inputValue()).toBe("FAST build once");
    expect(await pan.sessions()).toHaveLength(0);
    await prompt(page).press("Enter");
    await modal.getByRole("button", { name: "Approve" }).click();
    await page.getByText("codex heard: FAST build once").waitFor();
    const sessions = await pan.sessions();
    expect(sessions).toHaveLength(1);
    const session = sessions[0]!;
    expect(await Bun.file(session.cwd + "/ready").text()).toBe("private-data");
    await pan.release(session.id);
    expect(existsSync(session.cwd)).toBe(false);
    await Bun.write(file, JSON.stringify({ [root]: { commands: [["touch", "ready"]] } }));
    await submit(page, "FAST restored");
    await modal.getByText(/touch/).waitFor();
    await modal.getByRole("button", { name: "Approve" }).click();
    await page.getByText("codex heard: FAST restored").waitFor();
    expect(await Bun.file(session.cwd + "/ready").text()).toBe("");
  });
}, 18000);

test("remote desktop reviews a worker request and cannot approve an edit made while the dialog is open", async () => {
  await withDesk(async (page, pan) => {
    const root = await repo();
    const file = pan.config.home + "/bootstrap.json";
    await page.goto(page.url() + "&remote=box");
    await page.getByText("connected", { exact: true }).waitFor();
    await enterRepo(page, root);
    await configureDesktop(page, root, file);
    const parent = await pan.start({
      cwd: root,
      agents: [{ profile: "claude" }],
      text: "FAST parent",
      worktree: "none",
    });
    const worker = pan.start({
      cwd: root,
      agents: [{ profile: "codex" }],
      text: "FAST worker",
      worktree: "worktree",
      permissions: "ask",
      parentId: parent.sessions[0]!.id,
    });
    const modal = dialog(page);
    await modal.getByText(/cp/).waitFor();
    expect(await modal.innerText()).toContain("box");
    await Bun.write(file, JSON.stringify({ [root]: { commands: [["touch", "different"]] } }));
    await modal.getByRole("button", { name: "Approve" }).click();
    await modal.getByText(/different/).waitFor();
    expect(await pan.sessions()).toHaveLength(1);
    await modal.getByRole("button", { name: "Approve" }).click();
    const result = await worker;
    expect(result.sessions).toHaveLength(1);
    expect(existsSync(result.sessions[0]!.cwd + "/different")).toBe(true);
    expect(existsSync(result.sessions[0]!.cwd + "/ready")).toBe(false);
  });
}, 15000);

test("repeated Escape during remote approval sends only the first decision", async () => {
  await withDesk(async (page, pan) => {
    const root = await repo();
    await page.goto(page.url() + "&remote=box");
    await page.getByText("connected", { exact: true }).waitFor();
    await pan.settings({ worktree: "worktree" });
    await enterRepo(page, root);
    await Bun.write(pan.config.home + "/bootstrap.json", JSON.stringify({ [root]: setup }));
    await submit(page, "FAST remote");
    const modal = dialog(page);
    await modal.waitFor();
    const answers: string[] = [];
    const bootstrap = pan.bootstrap.bind(pan);
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    pan.bootstrap = async (input, owner) => {
      answers.push(input.action);
      await gate;
      return bootstrap(input, owner);
    };
    await modal.getByRole("button", { name: "Approve" }).click();
    expect(await modal.getByRole("button", { name: "Cancel" }).isDisabled()).toBe(true);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    const visible = await modal.isVisible();
    resume();
    await page.getByText("codex heard: FAST remote").waitFor();
    expect(answers).toEqual(["approve"]);
    expect(visible).toBe(true);
  });
}, 12000);

test("Escape cancels a handoff restore and leaves the slash draft intact", async () => {
  await withDesk(async (page, pan) => {
    const root = await repo();
    await pan.settings({ worktree: "worktree", "worktreeCleanup.release": true });
    await enterRepo(page, root);
    await submit(page, "FAST source");
    await page.getByText("codex heard: FAST source").waitFor();
    const [session] = await pan.sessions();
    await pan.release(session!.id);
    await Bun.write(pan.config.home + "/bootstrap.json", JSON.stringify({ [root]: setup }));
    const command = "/handoff claude do this later";
    await submit(page, command);
    await dialog(page).waitFor();
    await page.keyboard.press("Escape");
    await page.getByText("Worktree setup cancelled", { exact: true }).waitFor();
    expect(await prompt(page).inputValue()).toBe(command);
    expect(existsSync(session!.cwd)).toBe(false);
  });
}, 12000);
