import { expect, test } from "bun:test";

import { createTestRenderer } from "@opentui/core/testing";

import { connect } from "../src/client/client.ts";
import { TuiApp } from "../src/tui/app.ts";
import { tuiPersistence } from "../src/tui/persist.ts";
import { CLI, startHost, until } from "./host.ts";

const META = { meta: true };
const CTRL = { ctrl: true };
const TUNE = { meta: true, shift: true };

const terminal = {
  bell() {},
  title() {},
  status() {},
  beside: null,
  openLink: async () => {},
  clipboardImage: async () => null,
};

/** The TUI on a test renderer, connected to `host` as `pan` connects to its daemon. */
async function openTui(host: ReturnType<typeof startHost>) {
  const client = await connect({ url: host.url, token: host.token });
  const t = await createTestRenderer({ width: 120, height: 36, exitOnCtrlC: false });
  const init = {
    ...host.pan.config,
    cwd: host.home,
    filter: "",
    saveConfig: async () => {},
    ...(await tuiPersistence(host.home)),
  };
  const done = new TuiApp(client, t.renderer, init, terminal).run();
  const sees = async (...wanted: string[]) => {
    let frame = "";
    const check = async () => {
      await Bun.sleep(30);
      await t.renderOnce();
      frame = t.captureCharFrame();
      return wanted.every((text) => frame.includes(text));
    };
    await until(check, () => `${wanted.join(" and ")}:\n${frame}`);
    return frame;
  };
  const close = () => {
    t.renderer.destroy();
    client.close();
  };
  return { keys: t.mockInput, sees, done, [Symbol.dispose]: close };
}

test("a full transcript leaves one blank row above the composer with the mascot inside or beside it", async () => {
  await using host = startHost();
  host.pan.config.panLocation = "right";
  await host.start("codex", "FAST " + "output\n".repeat(40));
  for (const style of ["docked-chips", "classic"] as const) {
    host.pan.config.composerStyle = style;
    using tui = await openTui(host);
    const frame = await tui.sees("output", "idle");
    expect(frame).toMatch(/output[^\n]*\n *\n╭─/u);
  }
}, 15_000);

test("user messages keep their side borders in the transcript and collapsed and open timeline", async () => {
  await using host = startHost();
  await host.start("codex", "FAST plan\ncheck 東京");
  using tui = await openTui(host);
  const transcript = await tui.sees("codex heard: FAST plan");
  expect(transcript).toMatch(/▎ FAST plan .*│/u);
  expect(transcript).toMatch(/▎ check 東京 +│/u);
  tui.keys.pressKey("t");
  const timeline = await tui.sees("Timeline", "you");
  expect(timeline).toMatch(/▎[^│\n]*you +FAST plan +│/u);
  tui.keys.pressKey("k");
  tui.keys.pressEnter();
  const open = await tui.sees("check 東京");
  expect(open).toMatch(/▎▾ .*you +FAST plan +│/u);
  expect(open).toMatch(/▎ +check 東京 +│/u);
}, 15_000);

test("send, approve, switch sessions and quit: output streams in, drafts stay with their session", async () => {
  await using host = startHost();
  await host.start("codex", "FAST first");
  using tui = await openTui(host);
  const { keys, sees, done } = tui;
  await sees("sessions (1)", "codex heard: FAST first");
  keys.pressTab();
  await keys.typeText("/new claude PERMIT rm build");
  keys.pressEnter();
  await sees("⚠ run", "rm -rf build");

  keys.pressKey("j", META);
  await sees("codex heard: FAST first", "1 waiting elsewhere: claude");
  keys.pressKey("y", CTRL);
  await sees("nothing waiting here");
  expect(await host.pan.pending()).toHaveLength(1);
  keys.pressKey("g", CTRL);
  await sees("⚠ run");
  keys.pressKey("y", CTRL);
  await sees("claude heard: PERMIT rm build (allow)");

  const claude = host.world.sent.at(-1)!;
  const sink = host.world.sinks.get(`claude:${claude.nativeId}`)!;
  sink({ type: "item", item: { id: "live", kind: "assistant", text: "", at: Date.now() } });
  sink({ type: "delta", itemId: "live", text: "half an " });
  await sees("half an");
  sink({ type: "delta", itemId: "live", text: "answer" });
  await sees("half an answer");

  await keys.typeText("for claude");
  keys.pressKey("j", META);
  expect(await sees("codex heard: FAST first")).not.toContain("for claude");
  await keys.typeText("for codex");
  keys.pressKey("k", META);
  expect(await sees("› for claude")).not.toContain("for codex");
  keys.pressEnter();
  await sees("claude heard: for claude");
  expect(host.sent()).toEqual(["FAST first", "PERMIT rm build", "for claude"]);
  expect(host.world.sent.at(-1)!.nativeId).toBe(claude.nativeId);

  keys.pressKey("j", META);
  await sees("› for codex");
  await keys.typeText(" later");
  keys.pressKey("c", CTRL);
  await done;
  const { drafts } = (await tuiPersistence(host.home)).store;
  expect(JSON.stringify(drafts)).toContain("for codex later");
  using again = await openTui(host);
  await again.sees("sessions (2)", "claude heard: for claude");
  again.keys.pressKey("j");
  await again.sees("codex heard: FAST first", "› for codex later");
}, 20_000);

test("the launch composers switch profile, model and effort", async () => {
  await using host = startHost();
  await host.start("codex", "FAST first");
  await host.start("claude", "FAST second");
  using tui = await openTui(host);
  const { keys, sees } = tui;
  await sees("sessions (2)", "claude heard: FAST second");
  keys.pressTab();
  await keys.typeText("/new claude");
  keys.pressEnter();
  await sees("new session · claude");
  // Ghostty and Terminal.app send ⌥← and ⌥→ as ESC b and ESC f.
  keys.pressKey("f", META);
  await sees("new session · codex");
  keys.pressKey("b", META);
  await sees("new session · claude");
  keys.pressArrow("right", TUNE);
  await sees("new session · claude/fake-opus");
  keys.pressArrow("up", TUNE);
  await sees("new session · claude/fake-opus@low");
  await keys.typeText("/effort h");
  await sees("high");
  keys.pressTab();
  keys.pressEnter();
  await sees("new session · claude/fake-opus@high");
  await keys.typeText("FAST tuned");
  keys.pressEnter();
  await sees("claude heard: FAST tuned");
  expect(host.sent()).toEqual(["FAST first", "FAST second", "FAST tuned"]);
  expect(await host.pan.sessions()).toContainEqual(
    expect.objectContaining({
      lastMessage: "claude heard: FAST tuned",
      model: "fake-opus",
      effort: "high",
    }),
  );

  keys.pressKey("p", META);
  await sees("panchestrator · claude · max 4");
  await keys.typeText("/model ");
  keys.pressTab();
  await sees("◈ /model fake-");
  keys.pressTab();
  await keys.typeText("o");
  keys.pressTab();
  await sees("◈ /model fake-opus ");
  keys.pressTab();
  await sees("space toggle");
  keys.pressTab();
  keys.pressEnter();
  await sees("panchestrator · claude/fake-opus");
  keys.pressArrow("down", TUNE);
  await sees("panchestrator · claude/fake-opus@max");
  await keys.typeText("FAST lead");
  keys.pressEnter();
  await sees("panchestrator started (claude)");
  expect(await host.pan.sessions()).toContainEqual(
    expect.objectContaining({ orchestrator: true, model: "fake-opus", effort: "max" }),
  );
}, 20_000);

test("a prompt whose delivery is unknown stays in the composer and is never sent again", async () => {
  await using host = startHost();
  await host.start("codex", "FAST first");
  using tui = await openTui(host);
  const { keys, sees } = tui;
  await sees("codex heard: FAST first");
  const send = host.pan.send.bind(host.pan);
  host.pan.send = async (request) => {
    await send(request);
    return new Promise(() => {});
  };
  keys.pressTab();
  await keys.typeText("deploy now");
  keys.pressEnter();
  await until(() => host.sent().includes("deploy now"), "the host to get the prompt");
  await host.down();
  await sees("Delivery unknown", "› deploy now");
  keys.pressEnter();
  await sees("reconnecting", "› deploy now");
  host.up();
  await sees("codex heard: deploy now", "› deploy now");
  expect(host.sent()).toEqual(["FAST first", "deploy now"]);
}, 20_000);

test("pan in a real terminal starts, sends a prompt, and quits with the terminal restored", async () => {
  await using host = startHost();
  let output = "";
  const decoder = new TextDecoder();
  const child = Bun.spawn([process.execPath, CLI], {
    env: { ...process.env, PAN_HOME: host.home },
    timeout: 15_000,
    terminal: {
      cols: 100,
      rows: 30,
      data: (_, data) => {
        output += decoder.decode(data, { stream: true });
      },
    },
  });
  await until(() => output.includes("sessions"), "the first screen");
  child.terminal!.write("\t");
  await Bun.sleep(100);
  child.terminal!.write("/new claude hello from the pty\r");
  await until(() => output.includes("claude heard:"), "the reply");
  expect(host.sent()).toEqual(["hello from the pty"]);
  output = "";
  child.terminal!.write("\u0003");
  expect(await child.exited).toBe(0);
  await until(() => output.includes("\u001B[?1049l"), "the normal screen");
  expect(output).toContain("\u001B[?25h");
}, 20_000);
