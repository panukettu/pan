import { expect, test } from "bun:test";

import { fakeDrivers } from "../../test/fake-driver.ts";
import { commandResult } from "../../test/reactions.ts";
import { withDesk } from "./harness.ts";

test("the lake celebrates a merge and the thread winces only on a live failed build", async () => {
  const { world, drivers } = fakeDrivers();
  await withDesk(async (page, pan) => {
    await pan.settings({ "experimental.mascotReactions": true });
    const { sessions } = await pan.start({
      agents: [{ profile: "codex" }],
      cwd: "/studio",
      text: "FAST work",
    });
    const id = sessions[0]!.id;
    const emit = world.sinks.get(id)!;
    emit({ type: "item", item: commandResult("git merge --ff-only topic", 0) });
    await page.locator(".lake .pan .celebrate").waitFor();
    await pan.rename({ id, name: "workbench" });
    await page.getByRole("navigation").getByText("workbench").click();
    const sprite = page.locator(".messages .pan");
    await sprite.waitFor();
    expect(await sprite.locator(".celebrate").count()).toBe(0);
    emit({ type: "item", item: commandResult("bun run build", 1) });
    await sprite.locator(".wince").waitFor();
    await sprite.locator(".wince").waitFor({ state: "hidden" });
    for (let run = 0; run < 5; run++) {
      emit({ type: "item", item: commandResult("go test ./...", 0) });
    }
    await sprite.locator(".streak").waitFor();
    emit({ type: "item", item: commandResult("go test ./...", 1) });
    await sprite.locator(".streak").waitFor({ state: "hidden" });
    await page.emulateMedia({ reducedMotion: "reduce" });
    emit({ type: "item", item: commandResult("bun test", 0) });
    await page.getByText("bun test", { exact: false }).first().waitFor();
    expect(await sprite.evaluate((node) => node.getAnimations({ subtree: true }).length)).toBe(0);
  }, drivers);
}, 15000);
