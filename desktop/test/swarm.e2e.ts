import { expect, test } from "bun:test";

import type { Page } from "playwright-core";

import type { Pan } from "../../src/core/pan.ts";
import { fakeDrivers } from "../../test/fake-driver.ts";
import { withDesk } from "./harness.ts";

async function openMap(page: Page, pan: Pan) {
  await pan.settings({ "experimental.swarmMap": true });
  const input = page.getByRole("textbox", { name: "message" });
  await input.fill("/new claude FAST coordinate");
  await input.press("Enter");
  await page.getByText("claude heard: FAST coordinate").waitFor();
  await input.fill("/swarm");
  await input.press("Enter");
  const map = page.getByRole("region", { name: "Swarm map" });
  await map.waitFor();
  return map;
}

function steerDrivers() {
  const { drivers } = fakeDrivers();
  const { open } = drivers.codex;
  drivers.codex.open = async (opts, sink) => {
    const handle = await open(opts, sink);
    handle.steer = async () => {};
    return handle;
  };
  return drivers;
}

test("swarm map follows spawns, steers, updates, sends and handoffs, and opens a worker", async () => {
  await withDesk(async (page, pan) => {
    const map = await openMap(page, pan);
    const parentId = (await pan.sessions())[0]!.id;
    const root = map.getByRole("button", { name: /claude.*idle/iu });
    await root.waitFor();
    const before = await root.boundingBox();
    const result = await pan.start({
      agents: [{ profile: "codex" }],
      parentId,
      text: "SLOW inspect",
      cwd: "/studio",
    });
    const child = result.sessions[0]!.id;
    await pan.send({ ids: [child], callerId: parentId, text: "more detail", delivery: "steer" });
    await map.getByLabel("spawn", { exact: true }).waitFor();
    await map.getByLabel("steer", { exact: true }).waitFor();
    await pan.rename({ id: child, name: "inspect tests" });
    await map.getByLabel("update", { exact: true }).waitFor();
    expect((await root.boundingBox())?.y).toBe(before?.y);
    await expect(pan.send({ ids: [child], callerId: parentId, text: "BADSEND" })).rejects.toThrow(
      "send failed",
    );
    expect(await map.getByLabel("send", { exact: true }).count()).toBe(0);
    await pan.send({ ids: [child], callerId: parentId, text: "FAST refine" });
    await map.getByLabel("send", { exact: true }).waitFor();
    await pan.handoff({ from: child, to: "agy", instruction: "check" });
    await map.getByLabel("handoff", { exact: true }).waitFor();
    await map.getByRole("button", { name: /agy/iu }).waitFor();
    await map.getByRole("button", { name: /inspect tests/iu }).click();
    await map.waitFor({ state: "hidden" });
    await page.getByRole("heading", { name: "inspect tests", level: 1 }).waitFor();
  }, steerDrivers());
}, 15000);

test("swarm map shows twelve workers with reduced motion, then closes on disabling", async () => {
  await withDesk(async (page, pan) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    const map = await openMap(page, pan);
    const parentId = (await pan.sessions())[0]!.id;
    for (let i = 0; i < 12; i++) {
      await pan.start({
        agents: [{ profile: "codex" }],
        parentId,
        text: "PERMIT review",
        cwd: "/studio",
      });
    }
    const workers = map.getByRole("button", { name: /codex.*waiting/iu });
    await workers.nth(11).scrollIntoViewIfNeeded();
    expect(await workers.count()).toBe(12);
    expect(await map.evaluate((node) => node.getAnimations({ subtree: true }).length)).toBe(0);
    await pan.settings({ "experimental.swarmMap": false });
    await map.waitFor({ state: "hidden" });
  });
}, 15000);
