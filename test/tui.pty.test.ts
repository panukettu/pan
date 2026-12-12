import { expect, test } from "bun:test";
import { chmodSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { MASCOT_SLOT } from "../src/tui/mascot.ts";
import { tempHome } from "./tui-harness.ts";
import { Screen } from "./vt.ts";

const COLS = 100;
const ROWS = 30;
const REX_BLOCK = "block:pty";
const STATUS_QUERY = "\x1b]7501;?";
/** Rex's answer to the OSC 7501 query */
const STATUS_REPLY =
  "\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\";

/** Stands in for Rex's CLI on PATH: records its arguments. */
function fakeRex(home: string) {
  const rex = path.join(home, "rex");
  writeFileSync(rex, `#!/bin/sh\nprintf '%s\\n' "$@" > "${home}/rex-args"\n`);
  chmodSync(rex, 0o755);
  return path.join(home, "rex-args");
}

/** The real TUI in a pseudo-terminal on an offline fake core (test/tui-entry.ts), driven by keys. */
test("PTY: start a session, a background prompt rings, titles and reports to Rex, answer only the selected prompt, open the native CLI here and in a Rex pane", async () => {
  const home = tempHome("pty-");
  const screen = new Screen(COLS, ROWS);
  const decoder = new TextDecoder();
  const rexArgs = fakeRex(home);
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "tui-entry.ts")], {
    cwd: path.join(import.meta.dir, ".."),
    env: { ...process.env, PAN_HOME: home, PATH: home, REX_BLOCK },
    timeout: 15_000,
    terminal: {
      cols: COLS,
      rows: ROWS,
      data: (term, data) => {
        const text = decoder.decode(data, { stream: true });
        screen.write(text);
        if (text.includes(STATUS_QUERY)) term.write(STATUS_REPLY);
      },
    },
  });
  const term = child.terminal!;
  const waitFor = async (seen: () => boolean, what: string) => {
    const deadline = Date.now() + 5000;
    while (!seen()) {
      if (Date.now() > deadline)
        throw new Error(`timed out waiting for ${what}:\n${screen.text()}`);
      await Bun.sleep(20);
    }
    return screen.text();
  };
  const until = async (what: string | RegExp) =>
    waitFor(
      () => (typeof what === "string" ? screen.text().includes(what) : what.test(screen.text())),
      String(what),
    );
  const type = async (keys: string) => {
    term.write(keys);
    await Bun.sleep(80);
  };
  try {
    const first = await until("日本語のレビュー");
    const row = first.split("\n").find((l) => l.includes("日本語"))!;
    expect(Bun.stringWidth(row.trimEnd())).toBe(COLS);
    expect(
      screen
        .lines()
        .findLast((line) => line.includes("│› "))
        ?.indexOf("│"),
    ).toBe(MASCOT_SLOT);
    expect(screen.lines().at(-1)).toMatch(/^ask +.*enter write/u);
    await type("j");
    await type("k");
    await type("\t");
    await type("/new claude hello from the pty\r");
    await until("claude heard: hello from the pty");
    expect(screen.title).toBe("pan");
    // mark claude, move to the other session and send to the marked one: its prompt waits in the background
    await type("\x1b");
    await type(" ");
    await type("\t");
    await type("PERMIT rm build\r");
    await until("1 waiting elsewhere: claude");
    expect(screen.bells).toBe(1);
    expect(screen.title).toBe("pan · 1 waiting");
    // ctrl+y must not approve another session's request
    await type("\x19");
    await until("nothing waiting here");
    expect(screen.text()).not.toContain("(allow)");
    await type("\x07");
    await until("⚠ run Bash");
    await type("\x19");
    await until("claude heard: PERMIT rm build (allow)");
    expect(screen.text()).not.toContain("waiting elsewhere");
    expect(screen.title).toBe("pan");
    expect(screen.bells).toBe(1);
    const waiting = Buffer.from("claude · title claude").toString("base64");
    expect(screen.statuses).toEqual([
      "state=working:app=pan",
      "state=done:app=pan",
      "state=working:app=pan",
      `state=blocked:kind=permission:app=pan:msg=${waiting}`,
      "state=working:app=pan",
      "state=done:app=pan",
    ]);
    // o hands the terminal to the native CLI, which sets its own title; pan's comes back after it exits
    await type("\x1b");
    await type("o");
    await waitFor(() => screen.titles.includes("native"), "the native CLI's title");
    await waitFor(() => screen.title === "pan", "pan's title again");
    // O opens it in a Rex pane beside pan's, through `pan open`
    await type("O");
    await waitFor(() => Bun.file(rexArgs).size > 0, "rex run");
    const args = (await Bun.file(rexArgs).text()).trim().split("\n");
    const [rex, pan] = [args.slice(0, args.indexOf("--")), args.slice(args.indexOf("--") + 1)];
    expect(rex.join(" ")).toStartWith(`run --split right -b ${REX_BLOCK} --env PAN_HOME`);
    expect(pan.slice(0, 3)).toEqual([
      process.execPath,
      path.join(import.meta.dir, "..", "src", "cli", "cli.ts"),
      "open",
    ]);
    expect(pan[3]).toStartWith("claude:");
    await type("q");
    expect(await child.exited).toBe(0);
  } finally {
    term.close();
    child.kill();
    rmSync(home, { recursive: true, force: true });
  }
}, 20_000);
