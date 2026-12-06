import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import path from "node:path";

import { tempHome } from "./tui-harness.ts";
import { Screen } from "./vt.ts";

const COLS = 100;
const ROWS = 30;

/** The real TUI in a pseudo-terminal on an offline fake core (test/tui-entry.ts), driven by keys. */
test("PTY: start a session, a background prompt rings and titles, answer only the selected prompt, open the native CLI", async () => {
  const home = tempHome("pty-");
  const screen = new Screen(COLS, ROWS);
  const decoder = new TextDecoder();
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "tui-entry.ts")], {
    cwd: path.join(import.meta.dir, ".."),
    env: { ...process.env, PAN_HOME: home, PATH: home },
    timeout: 15_000,
    terminal: {
      cols: COLS,
      rows: ROWS,
      data: (_term, data) => screen.write(decoder.decode(data, { stream: true })),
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
    await until("wants to run Bash");
    await type("\x19");
    await until("claude heard: PERMIT rm build (allow)");
    expect(screen.text()).not.toContain("waiting elsewhere");
    expect(screen.title).toBe("pan");
    expect(screen.bells).toBe(1);
    // o hands the terminal to the native CLI, which sets its own title; pan's comes back after it exits
    await type("\x1b");
    await type("o");
    await waitFor(() => screen.titles.includes("native"), "the native CLI's title");
    await waitFor(() => screen.title === "pan", "pan's title again");
    await type("q");
    expect(await child.exited).toBe(0);
  } finally {
    term.close();
    child.kill();
    rmSync(home, { recursive: true, force: true });
  }
}, 20_000);
