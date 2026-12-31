import { expect, test } from "bun:test";

import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";

import { TuiApp } from "../src/tui/app.ts";
import { arenaRepo, git } from "./arena-fixture.ts";
import { tempHome } from "./fake-driver.ts";
import { fakePan } from "./tui-harness.ts";

async function shown(t: TestRendererSetup, match: RegExp) {
  let frame = "";
  for (let i = 0; i < 70; i++) {
    await Bun.sleep(50);
    await t.renderOnce();
    frame = t.captureCharFrame();
    if (match.test(frame)) return frame;
  }
  throw new Error(frame);
}

async function renderArena() {
  const cwd = await arenaRepo();
  const { pan, world } = fakePan(tempHome());
  const t = await createTestRenderer({ width: 155, height: 32, exitOnCtrlC: false });
  const app = new TuiApp(
    pan,
    t.renderer,
    {
      ...pan.config,
      cwd,
      remote: null,
      filter: "",
      store: { categorized: false, categories: {}, categoryColors: {} },
      saveConfig: async () => {},
      saveStore: async () => {},
    },
    {
      title: () => {},
      bell: () => {},
      status: () => {},
      beside: null,
      openLink: async () => {},
      clipboardImage: async () => null,
    },
  );
  return { pan, t, world, cwd, done: app.run() };
}

function disconnectOnce(pan: ReturnType<typeof fakePan>["pan"]) {
  const arena = pan.arena.bind(pan);
  let fail = true;
  pan.arena = async (req) => {
    if (fail && req.action === "read") {
      fail = false;
      throw new Error("temporary disconnect");
    }
    return arena(req);
  };
}

test("arena starts in the composer, switches from columns to one letter on resize and can pick", async () => {
  const { pan, t, cwd, world, done } = await renderArena();
  try {
    await Bun.sleep(150);
    const input = t.mockInput;
    input.pressTab();
    await input.typeText("/aren");
    expect(await shown(t, /› \/aren/u)).not.toContain("compare blind worktrees");
    await pan.settings({ "experimental.arena": true });
    await shown(t, /compare blind worktrees/);
    disconnectOnce(pan);
    await input.typeText("a claude,codex SLOW compare");
    input.pressEnter();
    await shown(t, /A · running.*B · running/);
    await shown(t, /A · idle.*B · idle/);
    await input.typeText("/arena list");
    input.pressEnter();
    const [run] = await pan.arenas();
    await shown(t, new RegExp("/arena " + run!.id));
    await input.typeText("/arena " + run!.id);
    input.pressEnter();
    await shown(t, /A · idle.*B · idle/);
    t.resize(68, 32);
    expect(await shown(t, /A · idle/)).not.toContain("B · idle");
    await input.typeText("/arena B");
    input.pressEnter();
    await shown(t, /B · idle/);
    pan.config.worktreeCleanup.release = true;
    for (const tree of world.opened) {
      git(cwd, "worktree", "lock", tree.cwd);
    }
    await input.typeText("/arena pick B");
    input.pressEnter();
    expect(await shown(t, /winner B/)).toContain("Cleanup failed");
  } finally {
    t.mockInput.pressCtrlC();
    t.mockInput.pressCtrlC();
    await done;
    await pan.dispose();
  }
}, 12000);
