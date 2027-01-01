import { expect, spyOn, test } from "bun:test";
import { chmod } from "node:fs/promises";

import { withDesk } from "./harness.ts";
import { setting, begin, button, gate, git, open, repository, session } from "./review-fixture.ts";

test("HEAD version checks and reload stay on the opened revision", async () => {
  await withDesk(async (page, pan) => {
    const { cwd } = await open(page, pan);
    await page.getByLabel("review source").selectOption("commit");
    await page.getByLabel("commit id").fill("HEAD");
    await button(page, "go").click();
    const original = page
      .locator("[data-line-type=change-addition]")
      .filter({ hasText: "pear" })
      .first();
    await original.waitFor();
    git(cwd, "commit", "-qm", "next");
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.waitForTimeout(200);
    expect(await button(page, "changes updated · reload").count()).toBe(0);
    await button(page, "reload review").click();
    await page.locator(".review-top").getByText("loading…").waitFor({ state: "detached" });
    await original.waitFor();
  });
}, 15000);

test("a replacement show_review never shows the previous files on failure", async () => {
  await withDesk(async (page, pan) => {
    const { id, cwd } = await open(page, pan);
    const requested = { sessionId: id, source: { kind: "uncommitted" as const, cwd }, notes: [] };
    await pan.showReview({ ...requested, files: ["a.txt"] });
    await page.locator('.review-heading[title="new.txt"]').waitFor({ state: "detached" });
    await page.locator('.review-heading[title="a.txt"]').first().waitFor();
    const read = pan.review.bind(pan);
    spyOn(pan, "review").mockImplementationOnce(read).mockRejectedValue(new Error("load rejected"));
    await pan.showReview({ ...requested, files: ["new.txt"] });
    await page.getByRole("alert").filter({ hasText: "load rejected" }).waitFor();
    expect(await page.locator(".review-heading").count()).toBe(0);
  });
}, 15000);

test("only the latest version check wins, including shell completion", async () => {
  await withDesk(async (page, pan) => {
    const { cwd } = await open(page, pan);
    const hold = gate();
    const started = gate();
    const read = pan.reviewVersion.bind(pan);
    spyOn(pan, "reviewVersion")
      .mockImplementationOnce(async () => {
        started.release();
        await hold.wait;
        return "late";
      })
      .mockImplementation(read);
    try {
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await started.wait;
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await page.waitForTimeout(150);
    } finally {
      hold.release();
    }
    await page.waitForTimeout(100);
    expect(await button(page, "changes updated · reload").count()).toBe(0);
    await Bun.write(cwd + "/extra", "extra");
    await page.evaluate(() => window.dispatchEvent(new Event("pan-shell-ended")));
    await button(page, "changes updated · reload").waitFor();
  });
}, 15000);

test("choosing commit while the list loads opens its first commit", async () => {
  await withDesk(async (page, pan) => {
    const cwd = await repository();
    const { sessions } = await pan.start({
      agents: [{ profile: "codex" }],
      cwd,
      worktree: "worktree",
      text: "FAST",
    });
    const dir = sessions[0]!.cwd;
    await Bun.write(dir + "/a.txt", "committed text\n");
    git(dir, "commit", "-qam", "change");
    await Bun.write(dir + "/a.txt", "dirty text\n");
    const hold = gate();
    const read = pan.branchReview.bind(pan);
    spyOn(pan, "branchReview").mockImplementation(async (id) => {
      await hold.wait;
      return read(id);
    });
    try {
      await begin(page);
      await page.getByLabel("review source").selectOption("commit");
    } finally {
      hold.release();
    }
    const picker = page.getByLabel("branch commit");
    await picker.waitFor();
    await page
      .locator('[data-line-type="change-addition"]')
      .filter({ hasText: "committed text" })
      .first()
      .waitFor();
    expect(await picker.inputValue()).toBe(git(dir, "rev-parse", "HEAD"));
  });
}, 15000);

test("a commit list error appears only in the commit picker", async () => {
  await withDesk(async (page, pan) => {
    const cwd = await repository();
    await session(pan, cwd);
    spyOn(pan, "branchReview").mockRejectedValue(new Error("no branch tip"));
    await begin(page);
    expect(await page.getByText(/no branch tip/).count()).toBe(0);
    await page.getByLabel("review source").selectOption("commit");
    await page
      .locator(".review-top")
      .getByText(/no branch tip/)
      .waitFor();
    await page.getByLabel("commit id").waitFor();
    await page.getByLabel("review source").selectOption("uncommitted");
    expect(await page.getByText(/no branch tip/).count()).toBe(0);
  });
}, 15000);

test("unreadable paths replace the empty review message", async () => {
  await withDesk(async (page, pan) => {
    const cwd = await repository();
    git(cwd, "add", ".");
    git(cwd, "commit", "-qm", "clean");
    await session(pan, cwd);
    await chmod(cwd + "/a.txt", 0);
    try {
      await page.locator("aside .row").first().click();
      await button(page, "review").click();
      await page
        .getByText(/unreadable.*a\.txt/)
        .first()
        .waitFor();
      expect(await page.getByText("no changes", { exact: true }).count()).toBe(0);
    } finally {
      await chmod(cwd + "/a.txt", 0o600);
    }
  });
}, 15000);

test("the offline banner remains visible above the open review", async () => {
  await withDesk(async (page, pan) => {
    await open(page, pan);
    await page.evaluate(() => window.dispatchEvent(new Event("test-disconnect")));
    await page.getByRole("alert").filter({ hasText: "pan is offline · host stopped" }).waitFor();
    await button(page, "close review").waitFor();
  });
}, 15000);

test("highlight workers survive whitespace changes and reopening the review", async () => {
  await withDesk(async (page, pan) => {
    const workers: string[] = [];
    page.on("worker", (worker) => workers.push(worker.url()));
    await open(page, pan);
    await setting(page, "ignore whitespace");
    await page.locator("[data-line]").getByText("pear", { exact: true }).first().waitFor();
    await button(page, "close review").click();
    await button(page, "review").click();
    await page.locator("[data-line]").getByText("pear", { exact: true }).first().waitFor();
    expect(workers.filter((url) => url.endsWith("review-worker.js"))).toHaveLength(2);
  });
}, 15000);

test("resolving a branch preserves the base being typed and its focus", async () => {
  await withDesk(async (page, pan) => {
    const { cwd } = await open(page, pan);
    const hold = gate();
    const read = pan.review.bind(pan);
    spyOn(pan, "review").mockImplementationOnce(async (source) => {
      await hold.wait;
      return {
        ...(await read(source)),
        source: { kind: "branch", cwd, base: git(cwd, "rev-parse", "HEAD") },
      };
    });
    const base = page.getByLabel("base", { exact: true });
    try {
      await page.getByLabel("review source").selectOption("branch");
      await base.fill("main");
    } finally {
      hold.release();
    }
    await page.getByText("no changes", { exact: true }).waitFor();
    expect(await base.inputValue()).toBe("main");
    expect(await base.evaluate((el) => el.matches(":focus"))).toBe(true);
  });
}, 15000);

test("late commits never restore picker focus twice", async () => {
  await withDesk(async (page, pan) => {
    await open(page, pan);
    const hold = gate();
    const read = pan.branchReview.bind(pan);
    spyOn(pan, "branchReview").mockImplementation(async (id) => {
      await hold.wait;
      return read(id);
    });
    const picker = page.getByLabel("review source");
    try {
      await picker.focus();
      await picker.selectOption("branch");
      await page.getByText("no changes", { exact: true }).waitFor();
      expect(await picker.evaluate((el) => el.matches(":focus"))).toBe(true);
      await page.locator(".review-tools").click();
    } finally {
      hold.release();
    }
    await page.waitForTimeout(200);
    expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
  });
}, 15000);
