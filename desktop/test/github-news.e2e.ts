import { test, expect, spyOn } from "bun:test";

import type { Page } from "playwright-core";

import type { Pan } from "../../src/core/pan.ts";
import type { PullRequestNews } from "../../src/types.ts";
import { withGitHub, list, detail, files, seed } from "./github-fixture.ts";
import { button, gate, session } from "./review-fixture.ts";

async function story(pan: Pan) {
  const result = await pan.pullRequest({ login: "ada", owner: "acme", repo: "app", number: 1 });
  if (result.kind !== "ok") throw Error(result.kind);
  const item: PullRequestNews = { ...result.value, reviewed: true, pushed: true, unread: true };
  return item;
}

async function pollClock(page: Page) {
  // Advance polling intervals without firing the live WebSocket's watchdog.
  const timeouts = await page.evaluateHandle(() => ({
    setTimeout: window.setTimeout,
    clearTimeout: window.clearTimeout,
  }));
  await page.clock.install();
  await timeouts.evaluate((real) => {
    Object.assign(window, real);
  });
}
async function focus(page: Page, focused: boolean) {
  await page.evaluate((on) => {
    document.hasFocus = () => on;
    window.dispatchEvent(new Event(on ? "focus" : "blur"));
  }, focused);
}

test("unread and pushed dots clear for the displayed revision, leaving the Dock alone", async () => {
  await withGitHub(async (page, gh, pan) => {
    await gh.change((state) => {
      const pr = state.pulls[0]!;
      pr.unread = ["ada"];
      pr.reviews.push({
        id: "prior",
        author: "ada",
        body: "looks good",
        commit: "c".repeat(40),
        state: "APPROVED",
      });
    });
    const item = await story(pan);
    const poll = spyOn(pan, "pullRequestNews");
    const seen = spyOn(pan, "seePullRequest");
    expect(poll).not.toHaveBeenCalled();
    await list(page);
    const row = button(page, "Improve the editor"),
      tool = button(page, "opened pull requests");
    const icon = await tool.locator("svg").boundingBox();
    for (const name of ["unread", "new commits"]) {
      await row.getByTitle(name).waitFor();
      const dot = await tool.getByTitle(name).boundingBox();
      expect(dot!.x).toBeGreaterThan(icon!.x + icon!.width);
    }
    expect(await page.evaluate(() => window.dock.badge)).toBe("");
    expect(seen).not.toHaveBeenCalled();
    await row.click();
    await tool.getByTitle("unread").waitFor({ state: "detached" });
    expect(seen.mock.calls[0]![0]).toEqual({
      pr: item.pr,
      head: item.head,
      updatedAt: item.updatedAt,
    });
    await button(page, "new conversation comment").click();
    await page.getByLabel("GitHub draft", { exact: true }).fill("Done");
    await button(page, "post comment as ada").click();
    await page.locator(".pull-post").getByText("Done").waitFor();
    await waitCount(() => seen.mock.calls.length, 2);
    await button(page, "back to pull requests").click();
    expect(await row.getByTitle("new commits").count()).toBe(0);
    const response = await pan.pullRequestNews("ada");
    expect(response.kind === "ok" && response.value.find((i) => i.pr.number === 1)).toMatchObject({
      unread: false,
      pushed: false,
    });
    expect((await gh.state()).pulls[0]!.unread).toEqual(["ada"]);
  });
}, 15000);

test("a PR opened without focus stays unseen until visible and an unseen push keeps its dot", async () => {
  await withGitHub(async (page, _gh, pan) => {
    const item = await story(pan);
    const seen = spyOn(pan, "seePullRequest").mockResolvedValue(undefined);
    spyOn(pan, "pullRequestNews").mockResolvedValue({
      kind: "ok",
      value: [{ ...item, head: "b".repeat(40) }],
    });
    await focus(page, false);
    await detail(page);
    expect(seen).not.toHaveBeenCalled();
    await focus(page, true);
    await button(page, "opened pull requests").getByTitle("new commits").waitFor();
    await waitCount(() => seen.mock.calls.length, 1);
    expect(seen.mock.calls[0]![0].head).toBe(item.head);
    expect(await button(page, "opened pull requests").getByTitle("new commits").isVisible()).toBe(
      true,
    );
  });
}, 15000);

test("showing a newer page clears an older cached push even when the head differs", async () => {
  await withGitHub(async (page, _gh, pan) => {
    const item = await story(pan);
    spyOn(pan, "pullRequestNews").mockResolvedValue({
      kind: "ok",
      value: [{ ...item, updatedAt: "2020-01-01T00:00:00Z", head: "b".repeat(40) }],
    });
    const tool = button(page, "opened pull requests");
    await list(page);
    await tool.getByTitle("new commits").waitFor();
    await button(page, "Improve the editor").click();
    await tool.getByTitle("new commits").waitFor({ state: "detached", timeout: 1400 });
  });
}, 15000);

test("closing the list lets its outstanding poll update the PR tab", async () => {
  await withGitHub(async (page, _gh, pan) => {
    const item = await story(pan);
    const delayed = gate();
    const poll = spyOn(pan, "pullRequestNews").mockImplementation(async () => {
      await delayed.wait;
      return { kind: "ok", value: [item] };
    });
    await list(page);
    await waitCount(() => poll.mock.calls.length, 1);
    await button(page, "close pull requests").click();
    await page.locator(".pull-view").waitFor({ state: "detached" });
    delayed.release();
    await button(page, "opened pull requests").getByTitle("new commits").waitFor({ timeout: 1500 });
  });
}, 15000);

test("only the current account and latest poll can put dots on the PR tab", async () => {
  await withGitHub(async (page, _gh, pan) => {
    const item = await story(pan);
    const delayed = gate();
    const poll = spyOn(pan, "pullRequestNews").mockResolvedValue({ kind: "ok", value: [] });
    poll.mockResolvedValueOnce({ kind: "ok", value: [item] });
    await list(page);
    const dot = button(page, "opened pull requests").getByTitle("unread");
    await dot.waitFor();
    poll.mockImplementationOnce(async () => {
      await delayed.wait;
      return { kind: "ok", value: [item] };
    });
    await focus(page, true);
    await waitCount(() => poll.mock.calls.length, 2);
    await button(page, "GitHub account · ada").click();
    await button(page, "switch to bob").click();
    await button(page, "Fix scrolling").waitFor();
    delayed.release();
    await dot.waitFor({ state: "detached" });
    expect(poll.mock.calls.at(-1)?.[0]).toBe("bob");
  });
}, 15000);

async function waitCount(count: () => number, n: number) {
  for (let i = 0; i < 100 && count() < n; i++) await Bun.sleep(20);
  expect(count()).toBeGreaterThanOrEqual(n);
}
test("the foreground timer pauses while the push plan replaces the list", async () => {
  await withGitHub(async (page, gh, pan) => {
    await session(pan, gh.root);
    await page.locator("aside .row").first().click();
    await pollClock(page);
    const poll = spyOn(pan, "pullRequestNews").mockResolvedValue({ kind: "ok", value: [] });
    await list(page);
    await waitCount(() => poll.mock.calls.length, 1);
    await button(page, "push session branch").click();
    await button(page, "back to list").waitFor();
    await page.clock.fastForward(61000);
    await focus(page, true);
    await page.waitForTimeout(250);
    expect(poll).toHaveBeenCalledTimes(1);
  });
}, 15000);

test("reconnecting starts a fresh, silent poll with the current login", async () => {
  await withGitHub(async (page, _gh, pan, restart) => {
    const item = await story(pan);
    const poll = spyOn(pan, "pullRequestNews").mockResolvedValue({ kind: "ok", value: [item] });
    await alerts(page);
    await list(page);
    const tool = button(page, "opened pull requests");
    await tool.getByTitle("new commits").waitFor();
    poll.mockResolvedValue({
      kind: "ok",
      value: [{ ...item, head: "e".repeat(40), checks: "failing", unread: false }],
    });
    await restart();
    await page.getByText("reconnecting", { exact: true }).waitFor();
    await page.getByText("reconnecting", { exact: true }).waitFor({ state: "detached" });
    expect(await page.getByText("connected", { exact: true }).count()).toBe(0);
    await tool.getByTitle("new commits").waitFor();
    await page.waitForTimeout(150);
    expect(poll).toHaveBeenCalledTimes(2);
    expect(await page.evaluate(() => window.dock.notifications)).toEqual([]);
  });
}, 15000);
test("a focused list asks once a minute and on focus, and stops when closed or blurred", async () => {
  await withGitHub(async (page, _gh, pan) => {
    await pollClock(page);
    const poll = spyOn(pan, "pullRequestNews").mockResolvedValue({ kind: "ok", value: [] });
    await list(page);
    await waitCount(() => poll.mock.calls.length, 1);
    await page.clock.fastForward(61000);
    await waitCount(() => poll.mock.calls.length, 2);
    await focus(page, false);
    await page.clock.fastForward(301000);
    await page.waitForTimeout(100);
    expect(poll).toHaveBeenCalledTimes(2);
    await focus(page, true);
    await waitCount(() => poll.mock.calls.length, 3);
    await button(page, "close pull requests").click();
    await page.locator(".pull-view").waitFor({ state: "detached" });
    await page.clock.fastForward(301000);
    await page.waitForTimeout(100);
    expect(poll).toHaveBeenCalledTimes(3);
  });
}, 15000);
async function alerts(page: Page) {
  await page.keyboard.press("Meta+,");
  const notify = page.getByLabel("notify about pull requests");
  expect(await notify.isChecked()).toBe(false);
  await notify.check();
  expect(await page.getByLabel("notify when waiting").isChecked()).toBe(false);
  await page.keyboard.press("Escape");
}
test("an answer received with focus updates dots without an alert now or on the next background poll", async () => {
  await withGitHub(async (page, _gh, pan) => {
    const item = await story(pan);
    const poll = spyOn(pan, "pullRequestNews").mockResolvedValue({
      kind: "ok",
      value: [{ ...item, pushed: false }],
    });
    await pollClock(page);
    await alerts(page);
    await focus(page, false);
    await page.clock.fastForward(301000);
    const tool = button(page, "opened pull requests");
    await tool.getByTitle("unread").waitFor();
    const delayed = gate();
    const next = { ...item, head: "e".repeat(40) };
    poll.mockImplementationOnce(async () => {
      await delayed.wait;
      return { kind: "ok", value: [next] };
    });
    await page.clock.fastForward(301000);
    await waitCount(() => poll.mock.calls.length, 2);
    await focus(page, true);
    delayed.release();
    await tool.getByTitle("new commits").waitFor();
    expect(await page.evaluate(() => window.dock.notifications)).toEqual([]);
    poll.mockResolvedValue({ kind: "ok", value: [{ ...next, unread: false }] });
    await focus(page, false);
    await page.clock.fastForward(301000);
    await tool.getByTitle("unread").waitFor({ state: "detached" });
    expect(await page.evaluate(() => window.dock.notifications)).toEqual([]);
  });
}, 15000);

test("background polling is opt-in and a private alert opens its PR without touching the badge", async () => {
  await withGitHub(async (page, _gh, pan) => {
    const item = await story(pan);
    const poll = spyOn(pan, "pullRequestNews").mockResolvedValue({ kind: "ok", value: [item] });
    spyOn(pan, "seePullRequest").mockResolvedValue(undefined);
    await pollClock(page);
    await alerts(page);
    await focus(page, false);
    await page.clock.fastForward(301000);
    await waitCount(() => poll.mock.calls.length, 1);
    await button(page, "opened pull requests").getByTitle("new commits").waitFor();
    expect(await page.evaluate(() => window.dock.notifications)).toEqual([]);
    poll.mockResolvedValue({
      kind: "ok",
      value: [{ ...item, head: "e".repeat(40), checks: "failing" }],
    });
    await page.clock.fastForward(298000);
    expect(poll).toHaveBeenCalledTimes(1);
    await page.clock.fastForward(3000);
    await page.waitForFunction(() => window.dock.notifications.length === 1);
    const alert = await page.evaluate(() => window.dock.notifications[0]);
    expect(alert?.showWhenFocused).toBe(false);
    expect(JSON.stringify(alert)).toContain("acme/app#1");
    expect(JSON.stringify(alert)).not.toContain(item.title);
    expect(await page.evaluate(() => window.dock.badge)).toBe("");
    await focus(page, true);
    await button(page, "files").click();
    await page.locator("#files:popover-open").waitFor();
    await page.evaluate(() => window.dock.click(0));
    await page.getByRole("heading", { name: item.title }).waitFor();
    expect(await page.locator("#files:popover-open").count()).toBe(0);
  });
}, 20000);

test("four PR alerts become a single link to the list and a long gap is silent", async () => {
  await withGitHub(async (page, _gh, pan) => {
    const item = await story(pan);
    const items = Array.from({ length: 4 }, (_, i) => ({
      ...item,
      pr: { ...item.pr, number: i + 1 },
    }));
    const poll = spyOn(pan, "pullRequestNews").mockResolvedValue({ kind: "ok", value: items });
    await pollClock(page);
    await alerts(page);
    await list(page);
    await button(page, "opened pull requests").getByTitle("unread").waitFor();
    const delayed = gate();
    const changed = items.map((i) => ({ ...i, head: "f".repeat(40) }));
    poll.mockImplementationOnce(async () => {
      await delayed.wait;
      return { kind: "ok", value: changed };
    });
    await page.clock.fastForward(61000);
    await waitCount(() => poll.mock.calls.length, 2);
    await focus(page, false);
    delayed.release();
    await page.waitForFunction(() => window.dock.notifications.length === 1);
    await button(page, "close pull requests").click();
    await focus(page, true);
    poll.mockResolvedValue({ kind: "ok", value: changed });
    await page.evaluate(() => window.dock.click(0));
    await button(page, "Improve the editor").waitFor();
    await button(page, "close pull requests").click();
    await page.clock.fastForward(611000);
    poll.mockResolvedValue({ kind: "ok", value: items.map((i) => ({ ...i, unread: false })) });
    await focus(page, false);
    await page.clock.fastForward(301000);
    await button(page, "opened pull requests").getByTitle("unread").waitFor({ state: "detached" });
    expect(await page.evaluate(() => window.dock.notifications.length)).toBe(1);
  });
}, 20000);

async function notify(page: Page, pan: Pan, ...numbers: number[]) {
  const first = await story(pan);
  const items = numbers.map((number) => ({ ...first, pr: { ...first.pr, number } }));
  const poll = spyOn(pan, "pullRequestNews").mockResolvedValue({ kind: "ok", value: items });
  await pollClock(page);
  await alerts(page);
  await focus(page, false);
  await page.clock.fastForward(301000);
  await button(page, "opened pull requests").getByTitle("new commits").waitFor();
  poll.mockResolvedValue({
    kind: "ok",
    value: items.map((item) => ({ ...item, head: "e".repeat(40) })),
  });
  await page.clock.fastForward(301000);
  await page.waitForFunction(() => window.dock.notifications.length === 1);
  await focus(page, true);
}

test("a summary alert waits for its account before opening the list", async () => {
  await withGitHub(async (page, _gh, pan) => {
    await notify(page, pan, 1, 2, 3, 4);
    await list(page);
    await button(page, "GitHub account · ada").click();
    await button(page, "switch to bob").click();
    await button(page, "Fix scrolling").waitFor();
    await button(page, "close pull requests").click();
    const read = spyOn(pan, "pullRequests");
    await page.evaluate(() => window.dock.click(0));
    await page.getByRole("alert").filter({ hasText: "ada" }).waitFor({ timeout: 1800 });
    expect(read).not.toHaveBeenCalled();
    await button(page, "GitHub account · bob").click();
    await button(page, "switch to ada").click();
    await button(page, "Improve the editor").waitFor();
  });
}, 20000);

test("a notification belongs to the login that received it until the user switches back", async () => {
  await withGitHub(async (page, _gh, pan) => {
    await notify(page, pan, 1);
    await list(page);
    await button(page, "GitHub account · ada").click();
    await button(page, "switch to bob").click();
    await button(page, "Fix scrolling").waitFor();
    await button(page, "close pull requests").click();
    const read = spyOn(pan, "pullRequest");
    await page.evaluate(() => window.dock.click(0));
    await page.getByRole("alert").filter({ hasText: "ada" }).waitFor({ timeout: 1800 });
    expect(read).not.toHaveBeenCalled();
    await button(page, "GitHub account · bob").click();
    await button(page, "switch to ada").click();
    await page.getByRole("heading", { name: "Improve the editor" }).waitFor();
    expect(read.mock.calls.map(([pr]) => pr.login)).toEqual(["ada"]);
  });
}, 20000);

for (const number of [1, 2]) {
  test(
    "an alert for PR #" +
      number +
      " keeps the GitHub draft and local note on PR #1 intact and unsent",
    async () => {
      await withGitHub(async (page, github, pan) => {
        await seed(github);
        await notify(page, pan, number);
        const write = spyOn(pan, "writePullRequest");
        await files(page);
        await page
          .locator('[data-line-type=change-addition][data-column-number="1"]')
          .first()
          .click();
        await button(page, "add local note").click();
        const local = page.getByLabel("review comment", { exact: true });
        const draft = page.getByLabel("GitHub draft", { exact: true });
        await local.fill("local only");
        await button(page, "comment on file").click();
        await draft.fill("unfinished GitHub reply");
        await page.evaluate(() => window.dock.click(0));
        await draft.waitFor({ state: "detached" });
        if (number === 2) {
          await page.getByRole("heading", { name: "Fix scrolling" }).waitFor();
          await button(page, "back to pull requests").click();
          await button(page, "Improve the editor").click();
        }
        await button(page, "files changed").click();
        await button(page, "drafts · 1").click({ timeout: 1800 });
        await page.locator(".pull-drafts button").click();
        await local.waitFor();
        expect([
          await local.inputValue(),
          await draft.inputValue(),
          write.mock.calls.length,
        ]).toEqual(["local only", "unfinished GitHub reply", 0]);
      });
    },
    20000,
  );
}
