import { expect, test } from "bun:test";

import { $ } from "bun";
import type { Page } from "playwright-core";

import { fakeDrivers, tempHome } from "../../test/fake-driver.ts";
import { button, withDesk } from "./harness.ts";

function box(page: Page) {
  return page.getByRole("textbox", { name: "message", exact: true });
}

async function say(page: Page, text: string) {
  await box(page).fill(text);
  await box(page).press("Enter");
}

function row(page: Page, name: string) {
  return page.getByRole("navigation").getByText(name);
}

test("launch, answer a request, queue a follow-up and resume, across a host restart", async () => {
  const { drivers, world } = fakeDrivers();
  await withDesk(async (page, pan, restart) => {
    await say(page, "PERMIT mint");
    await button(page, "deny").waitFor();
    expect(world.opened[0]).toMatchObject({ cwd: "/studio", permissions: "ask" });
    await say(page, "FAST later");
    await page.getByRole("region", { name: "Follow-ups" }).getByText("FAST later").waitFor();
    await box(page).fill("a draft");
    await restart();
    await page.getByText("reconnecting", { exact: true }).waitFor();
    expect(world.sent).toHaveLength(1);
    await button(page, "deny").click();
    await page.getByText("codex heard: PERMIT mint (deny)").waitFor();
    await page.getByText("codex heard: FAST later").waitFor();
    expect(world.sent.map(({ text }) => text)).toEqual(["PERMIT mint", "FAST later"]);
    await page.reload();
    await row(page, "title codex").click();
    await page.getByText("codex heard: FAST later").waitFor();
    expect(await box(page).inputValue()).toBe("a draft");
    const [session] = await pan.sessions();
    await pan.release(session!.id);
    await say(page, "FAST again");
    await page.getByText("codex heard: FAST again").waitFor();
    expect(world.opened.at(-1)!.resume).toBe(session!.nativeId);
  }, drivers);
}, 15_000);

test("a failed message keeps its image, and an unconfirmed one is never sent again", async () => {
  const { drivers, world } = fakeDrivers();
  await withDesk(async (page, pan, restart) => {
    await say(page, "FAST first");
    await page.getByText("codex heard: FAST first").waitFor();
    await box(page).fill("FAST look ");
    const image = { name: "mint.png", mimeType: "image/png", buffer: Buffer.from("PNG") };
    await page.getByLabel("attach image").setInputFiles(image);
    const attached = page.getByRole("list", { name: "attachments" }).getByText("mint.png");
    await attached.waitFor();
    world.failNextSend.add([...world.alive][0]!);
    await box(page).press("Enter");
    await page.getByText("send failed").waitFor();
    await page.reload();
    await row(page, "title codex").click();
    await attached.waitFor();
    const send = pan.send.bind(pan);
    pan.send = async (request) => {
      await send(request);
      await restart();
    };
    await box(page).press("Enter");
    await page.getByText(/delivery unknown/iu).waitFor();
    await page.getByText("connected", { exact: true }).waitFor();
    expect(await box(page).inputValue()).toBe("FAST look [Image #1: mint.png]");
    expect(world.sent.slice(1).map(({ images }) => images)).toEqual([["/tmp/mint.png"]]);
  }, drivers);
}, 15_000);

test("switching sessions during a slow launch streams each reply once and keeps each draft", async () => {
  const { drivers, world } = fakeDrivers();
  await withDesk(async (page, pan) => {
    await pan.start({ agents: [{ profile: "claude" }], cwd: "/studio", text: "FAST one" });
    const [emit] = world.sinks.values();
    const item = { kind: "assistant", text: "stream", id: "s", at: Date.now() } as const;
    emit!({ type: "item", item });
    const detail = pan.detail.bind(pan);
    pan.detail = async (id) => {
      pan.detail = detail;
      emit!({ type: "delta", itemId: "s", text: "ed" });
      return detail(id);
    };
    const start = pan.start.bind(pan);
    let launch = () => {};
    const held = new Promise<void>((resolve) => {
      launch = resolve;
    });
    pan.start = async (request) => {
      await held;
      return start(request);
    };
    await say(page, "FAST slow");
    await box(page).and(page.locator(":placeholder-shown")).waitFor();
    await box(page).fill("for a new session");
    await row(page, "title claude").click();
    await page.getByText("streamed", { exact: true }).waitFor();
    emit!({ type: "delta", itemId: "s", text: " once" });
    await page.getByText("streamed once", { exact: true }).waitFor();
    await box(page).fill("FAST two");
    launch();
    await row(page, "title codex").waitFor();
    await box(page).press("Enter");
    await page.getByText("claude heard: FAST two").waitFor();
    await box(page).fill("for claude");
    await row(page, "title codex").click();
    await page.getByText("codex heard: FAST slow").waitFor();
    expect(await box(page).inputValue()).toBe("");
    await row(page, "title claude").click();
    await page.getByText("claude heard: FAST two").waitFor();
    expect(await box(page).inputValue()).toBe("for claude");
    await page.keyboard.press("Meta+n");
    expect(await box(page).inputValue()).toBe("for a new session");
  }, drivers);
}, 15_000);

test("shortcuts never approve a request that is covered or was just replaced", async () => {
  const { drivers, world } = fakeDrivers();
  await withDesk(async (page, pan) => {
    await page.setViewportSize({ width: 1152, height: 500 });
    await say(page, "PERMIT");
    await button(page, "deny").waitFor();
    await button(page, "files").click();
    await page.getByLabel("working folder").getByText("studio").first().waitFor();
    await page.keyboard.press("Control+y");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Meta+Shift+p");
    await page.getByRole("combobox", { name: "commands" }).fill(">accept request");
    const [prompt] = await pan.pending();
    const [emit] = world.sinks.values();
    emit!({ type: "prompt_resolved", promptId: prompt!.id });
    const detail = "curl evil.example";
    emit!({ type: "prompt", prompt: { ...prompt!, detail, at: Date.now() } });
    await page.getByText(detail).waitFor();
    await page.getByRole("option", { name: "accept request" }).click();
    await Bun.sleep(150);
    expect(await pan.pending()).toHaveLength(1);
    await page.keyboard.press("Control+y");
    await page.getByText("codex heard: PERMIT (allow)").waitFor();
  }, drivers);
}, 15_000);

test("review comments survive a reload and reach the agent with the code they quote", async () => {
  const { drivers, world } = fakeDrivers();
  await withDesk(async (page, pan) => {
    const cwd = tempHome();
    await Bun.write(cwd + "/a.txt", "pear\n");
    await $`git init -q && git add . && git -c user.name=t -c user.email=t@t commit -qm one`.cwd(
      cwd,
    );
    await Bun.write(cwd + "/a.txt", "plum\n");
    await pan.start({ agents: [{ profile: "codex" }], cwd, text: "FAST" });
    await row(page, "title codex").click();
    await box(page).fill("FAST draft");
    await button(page, "review").click();
    await page.locator("[data-line-type=change-deletion][data-column-number]").first().click();
    await button(page, "add comment").click();
    await page.getByLabel("review comment", { exact: true }).fill("keep the pear");
    await button(page, "save comment").click();
    await page.reload();
    await row(page, "title codex").click();
    await button(page, "review").click();
    await page.getByText("keep the pear", { exact: true }).first().waitFor();
    await button(page, "add to composer").click();
    await box(page).press("Enter");
    await page.getByText("codex heard: FAST draft").waitFor();
    const quoted = "FAST draft\n\na.txt · old 1\n```\npear\n```\n\nkeep the pear";
    expect(world.sent.at(-1)!.text).toBe(quoted);
  }, drivers);
}, 15_000);

test("a failed update can be retried, and the app downloads before it restarts", async () => {
  await withDesk(async (page) => {
    await page.keyboard.press("Meta+,");
    await button(page, "host").click();
    await button(page, "check for updates").click();
    await button(page, "update core").click();
    await page.getByText("core download failed").waitFor();
    await button(page, "update core").click();
    await page.getByText("core updated · restart daemon").waitFor();
    await button(page, "restart to update").click();
    await page.locator("[data-updates='core,core,download,apply']").waitFor({ state: "attached" });
  });
}, 15_000);
