import { expect, test } from "bun:test";

import type { Locator, Page } from "playwright-core";

import { CodexHost } from "../../src/providers/codex/host.ts";
import { codexDriver } from "../../src/providers/codex/index.ts";
import { fakeDrivers } from "../../test/fake-driver.ts";
import { fakeCli } from "../../test/fakes/harness.ts";
import { withDesk } from "./harness.ts";

test("the desktop edits and reorders queued messages while approval is pending", async () => {
  const { world, drivers } = fakeDrivers();
  await withDesk(async (page) => {
    const input = page.getByRole("textbox", { name: "message", exact: true });
    await input.fill("PERMIT");
    await input.press("Enter");
    await page.getByRole("button", { name: "interrupt", exact: true }).waitFor();
    const queue = page.getByRole("region", { name: "Follow-ups" });
    for (const text of ["first", "later", "remove me"]) {
      await input.fill(text);
      await input.press("Enter");
      await queue.getByText(text, { exact: true }).waitFor();
    }
    await queue.getByRole("button", { name: "Remove 3" }).click();
    await queue.getByRole("button", { name: "Move 2 up" }).click();
    await queue.locator(".queued-text").first().filter({ hasText: "later" }).waitFor();
    await queue.getByRole("button", { name: "Edit 1" }).click();
    const edit = queue.getByRole("textbox");
    expect(await edit.inputValue()).toBe("later");
    await edit.fill("FAST edited");
    await queue.getByRole("button", { name: "Save" }).click();
    await queue.getByText("FAST edited").waitFor();
    expect(world.sent.map((s) => s.text)).toEqual(["PERMIT"]);
    await page.getByRole("button", { name: "interrupt", exact: true }).click();
    await page.getByRole("button", { name: "interrupt", exact: true }).waitFor({ state: "hidden" });
    const send = page.getByRole("button", { name: "send", exact: true });
    expect(await send.getAttribute("title")).toBe("Queue follow-up");
    await queue.getByRole("button", { name: "Resume" }).click();
    await page.getByText("codex heard: first", { exact: true }).waitFor();
    expect(world.sent.map((s) => s.text)).toEqual(["PERMIT", "FAST edited", "first"]);
    expect(await queue.count()).toBe(0);
  }, drivers);
}, 15000);

test("a queued message steers the running turn, and /queue TEXT queues when Enter steers", async () => {
  const { world, drivers } = fakeDrivers();
  world.steers = true;
  await withDesk(async (page) => {
    await page.evaluate(() => localStorage.setItem("midTurn", "steer"));
    await page.reload();
    const input = page.getByRole("textbox", { name: "message", exact: true });
    await input.fill("PERMIT");
    await input.press("Enter");
    await page.getByRole("button", { name: "deny", exact: true }).waitFor();
    const queue = page.getByRole("region", { name: "Follow-ups" });
    for (const text of ["first", "remove the old tests"]) {
      await input.fill(`/queue ${text}`);
      await input.press("Enter");
      await queue.getByText(text, { exact: true }).waitFor();
    }
    expect(world.sent.map((s) => s.text)).toEqual(["PERMIT"]);
    await queue.getByRole("button", { name: "Steer with 1" }).click();
    await queue.getByText("1 queued").waitFor();
    expect(world.sent.map((s) => s.text)).toEqual(["PERMIT", "first"]);
    await page.getByRole("button", { name: "interrupt", exact: true }).click();
    await queue.getByRole("button", { name: "Resume" }).waitFor();
    expect(await queue.getByRole("button", { name: "Steer with 1" }).count()).toBe(0);
  }, drivers);
}, 15000);

test("a host without follow-ups leaves a pending approval in control of the composer", async () => {
  await withDesk(async (page, pan) => {
    const host = await pan.hostInfo();
    pan.hostInfo = async () => ({ ...host, capabilities: ["files"] });
    await page.reload();
    await page.getByText("connected", { exact: true }).waitFor();
    const input = page.getByRole("textbox", { name: "message", exact: true });
    await input.fill("PERMIT");
    await input.press("Enter");
    await page.getByText("rm -rf build", { exact: false }).first().waitFor();
    await input.fill("later");
    expect(await page.getByRole("button", { name: "send", exact: true }).isDisabled()).toBe(true);
    expect(await page.getByRole("region", { name: "Follow-ups" }).count()).toBe(0);
  });
});

async function attachImage(box: Locator, text: string) {
  await box.fill(text);
  await box.evaluate((node, path) => {
    const data = new DataTransfer();
    data.setData("text/plain", path);
    node.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
    );
  }, `/tmp/${text}.png`);
  await box.page().getByRole("list", { name: "attachments" }).getByText(`${text}.png`).waitFor();
}

test("Steer sends images to the current Codex turn and Enter delivers images on the next", async () => {
  const cli = fakeCli("codex");
  const log = `${cli.root}/rpc`;
  const { drivers } = fakeDrivers();
  drivers.codex = codexDriver({
    codexHome: cli.root,
    host: (env) => new CodexHost({ ...env, FAKE_LOG: log }),
  });
  try {
    await withDesk(async (page) => {
      const box = page.getByRole("textbox", { name: "message", exact: true });
      await box.fill("ASK-ASYNC-ONE");
      await box.press("Enter");
      const steer = page.getByRole("button", { name: "Steer", exact: true });
      await steer.waitFor();
      await attachImage(box, "later");
      await box.press("Enter");
      await page
        .getByRole("region", { name: "Follow-ups" })
        .getByText("later", { exact: true })
        .waitFor();
      await attachImage(box, "blue");
      await steer.click();
      await page.getByText("heard: later", { exact: true }).waitFor();
      await page.getByText("steered: blue", { exact: true }).waitFor();
    }, drivers);
    const calls = (await Bun.file(log).text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter((call) => call.method === "turn/start" || call.method === "turn/steer");
    expect(calls.map((call) => call.method)).toEqual(["turn/start", "turn/steer", "turn/start"]);
    expect(calls[1].params.expectedTurnId).toBe("turn-1");
    expect(calls[1].params.input[1]).toEqual({ type: "localImage", path: "/tmp/blue.png" });
    expect(calls[2].params.input[1]).toEqual({ type: "localImage", path: "/tmp/later.png" });
  } finally {
    cli.remove();
  }
}, 15000);

test("the mid-turn setting makes Enter steer, offers Queue and survives a reload", async () => {
  const cli = fakeCli("codex");
  const { drivers } = fakeDrivers();
  drivers.codex = codexDriver({ codexHome: cli.root, host: (env) => new CodexHost(env) });
  try {
    await withDesk(async (page) => {
      await page.evaluate(() => localStorage.setItem("midTurn", "steer"));
      await page.reload();
      const box = page.getByRole("textbox", { name: "message", exact: true });
      await box.fill("ASK-ASYNC-ONE");
      await box.press("Enter");
      const queue = page.getByRole("button", { name: "Queue", exact: true });
      await queue.waitFor();
      await page.getByText("Enter steers this turn", { exact: true }).waitFor();
      await box.fill("later");
      await queue.click();
      await page
        .getByRole("region", { name: "Follow-ups" })
        .getByText("later", { exact: true })
        .waitFor();
      await box.fill("blue");
      await box.press("Enter");
      await page.getByText("steered: blue", { exact: true }).waitFor();
      await page.getByText("heard: later", { exact: true }).waitFor();
    }, drivers);
  } finally {
    cli.remove();
  }
}, 15000);

test("detach clears a cached queue even without a separate empty queue event", async () => {
  await withDesk(async (page, pan) => {
    const read = pan.detail.bind(pan);
    let id = "";
    pan.detail = async (...args) => {
      const detail = await read(...args);
      if (detail.followups) {
        id = detail.session.id;
        detail.followups.messages.push({ id: "old", text: "cached message" });
      }
      return detail;
    };
    const input = page.getByRole("textbox", { name: "message", exact: true });
    await input.fill("PERMIT");
    await input.press("Enter");
    const queue = page.getByRole("region", { name: "Follow-ups" });
    await queue.getByText("cached message").waitFor();
    await pan.release(id);
    await page.getByRole("button", { name: "interrupt", exact: true }).waitFor({ state: "hidden" });
    expect(await queue.count()).toBe(0);
  });
});

async function queueWhileWaiting(page: Page, text: string) {
  const input = page.getByRole("textbox", { name: "message", exact: true });
  await input.fill("PERMIT");
  await input.press("Enter");
  await page.getByRole("button", { name: "deny", exact: true }).waitFor();
  await input.fill(text);
  await input.press("Enter");
  const queue = page.getByRole("region", { name: "Follow-ups" });
  await queue.getByText(text, { exact: true }).waitFor();
  return { input, queue, edit: queue.getByRole("textbox", { name: "Edit follow-up 1" }) };
}

test("queue edits take the keyboard, survive a session switch and close once saved", async () => {
  await withDesk(async (page, pan) => {
    await pan.start({ agents: [{ profile: "claude" }], cwd: "/studio", text: "FAST other" });
    const { input, queue, edit } = await queueWhileWaiting(page, "original");
    await queue.getByRole("button", { name: "Edit 1" }).click();
    expect(await edit.evaluate((node) => node === document.activeElement)).toBe(true);
    await page.keyboard.press("Escape");
    await edit.waitFor({ state: "hidden" });
    await queue.getByRole("button", { name: "Edit 1" }).click();
    await edit.fill("one");
    await edit.press("Shift+Enter");
    await edit.pressSequentially("two");
    await page.getByRole("navigation").getByText("title claude").click();
    await page.getByText("claude heard: FAST other").waitFor();
    await page.keyboard.press("Meta+[");
    expect(await edit.inputValue()).toBe("one\ntwo");
    await edit.press("Enter");
    await edit.waitFor({ state: "hidden" });
    await queue.getByText("one two").waitFor();
    expect(await input.inputValue()).toBe("");
  });
}, 15000);

test("a queue edit moves to the composer when its message leaves, even if delivery is rejected", async () => {
  await withDesk(async (page) => {
    const { input, queue, edit } = await queueWhileWaiting(page, "BADSEND original");
    await queue.getByRole("button", { name: "Edit 1" }).click();
    await edit.fill("rewritten");
    await page.getByRole("button", { name: "deny", exact: true }).click();
    await queue.getByText("BADSEND original", { exact: true }).waitFor();
    await queue.getByText(/Paused/).waitFor();
    expect(await input.inputValue()).toBe("rewritten");
    expect(await input.evaluate((node) => node === document.activeElement)).toBe(true);
  });
}, 15000);

test("a queue edit stays recoverable beside a composer that already holds text", async () => {
  await withDesk(async (page) => {
    const { input, queue, edit } = await queueWhileWaiting(page, "original");
    await queue.getByRole("button", { name: "Edit 1" }).click();
    await edit.fill("rewritten");
    await input.fill("newer");
    await page.getByRole("button", { name: "deny", exact: true }).click();
    const kept = page.getByRole("region", { name: "kept drafts" });
    await kept.getByText("rewritten", { exact: true }).waitFor();
    expect(await input.inputValue()).toBe("newer");
    await kept.getByRole("button", { name: "restore" }).click();
    expect(await input.inputValue()).toBe("rewritten");
    await kept.getByText("newer", { exact: true }).waitFor();
    await kept.getByRole("button", { name: "discard" }).click();
    await kept.waitFor({ state: "hidden" });
  });
}, 15000);

test("a saved queue edit closes without a copy when the message leaves before the reply", async () => {
  await withDesk(async (page, pan) => {
    const { input, queue, edit } = await queueWhileWaiting(page, "original");
    const update = pan.updateQueue.bind(pan);
    pan.updateQueue = async (request) => {
      await update(request);
      const [prompt] = await pan.pending();
      await pan.answer({ sessionId: request.id, promptId: prompt!.id, optionId: "deny" });
      await Bun.sleep(300);
    };
    await queue.getByRole("button", { name: "Edit 1" }).click();
    await edit.fill("FAST saved");
    await edit.press("Enter");
    await page.getByText("codex heard: FAST saved").waitFor();
    await Bun.sleep(500);
    expect(await input.inputValue()).toBe("");
    expect(await page.getByRole("region", { name: "kept drafts" }).count()).toBe(0);
  });
}, 15000);

test("restoring a kept draft clears recall and clicking Save or Cancel returns focus to the composer", async () => {
  await withDesk(async (page) => {
    const { input, queue, edit } = await queueWhileWaiting(page, "original");
    await queue.getByRole("button", { name: "Edit 1" }).click();
    await edit.fill("edited");
    await queue.getByRole("button", { name: "Cancel" }).click();
    expect(await input.evaluate((node) => node === document.activeElement)).toBe(true);

    await queue.getByRole("button", { name: "Edit 1" }).click();
    await edit.fill("saved-via-button");
    await queue.getByRole("button", { name: "Save" }).click();
    await edit.waitFor({ state: "hidden" });
    await queue.getByText("saved-via-button", { exact: true }).waitFor();
    expect(await input.evaluate((node) => node === document.activeElement)).toBe(true);

    await queue.getByRole("button", { name: "Edit 1" }).click();
    await edit.fill("rewritten");
    await input.fill("");
    await input.press("ArrowUp");
    expect(await input.inputValue()).toBe("original");
    await page.getByRole("button", { name: "deny", exact: true }).click();
    const kept = page.getByRole("region", { name: "kept drafts" });
    await kept.getByText("rewritten", { exact: true }).waitFor();
    await kept.getByRole("button", { name: "restore" }).click();
    expect(await input.inputValue()).toBe("rewritten");
    await input.press("Escape");
    expect(await input.inputValue()).toBe("rewritten");
  });
}, 15000);
