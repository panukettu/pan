import { expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import path from "node:path";

import { tempHome } from "./tui-harness.ts";
import { Screen } from "./vt.ts";

async function until(screen: Screen, pattern: RegExp) {
  const end = Date.now() + 3000;
  while (!pattern.test(screen.text())) {
    if (Date.now() > end) throw new Error(`expected ${pattern}\n${screen.text()}`);
    await Bun.sleep(20);
  }
}

function terminal(home: string, visual: string) {
  const screen = new Screen(120, 35);
  const decoder = new TextDecoder();
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "tui-entry.ts")], {
    env: { ...process.env, PAN_HOME: home, VISUAL: visual },
    timeout: 15000,
    terminal: {
      cols: screen.cols,
      rows: screen.height,
      data: (_, data) => screen.write(decoder.decode(data, { stream: true })),
    },
  });
  return {
    screen,
    type: async (keys: string) => {
      child.terminal!.write(keys);
      await Bun.sleep(90);
    },
    close: async () => {
      child.terminal!.close();
      child.kill("SIGKILL");
      await child.exited;
      await rm(home, { recursive: true, force: true });
    },
  };
}

test("startup reports conflicts and reserved chords, keeps valid overrides and protects typed text", async () => {
  const home = tempHome();
  await Bun.write(
    path.join(home, "tui/keybindings.json"),
    JSON.stringify({
      "session.rename": "alt+d",
      "session.archive": "z",
      "session.refresh": "Z",
      "view.groups": "shift+z",
      "view.filter": "ctrl+c",
      "app.quit": "bogus",
      "help.open": "H",
    }),
  );
  const r = terminal(home, "false");
  try {
    await until(r.screen, /H help/u);
    await r.type("H");
    await until(r.screen, /conflict/u);
    expect(r.screen.text()).toContain("reserved");
    expect(r.screen.text()).toContain("bogus");
    await r.type("H");
    await r.type("\t");
    await r.type("HqZ");
    await until(r.screen, /› HqZ/u);
    await r.type("\x1b");
    await r.type("∂");
    await r.type("quiz");
    await until(r.screen, /▌.*quiz/u);
    await r.type("\r");
    await until(r.screen, /codex.*quiz/u);
    expect(r.screen.text()).toContain("› HqZ");
  } finally {
    await r.close();
  }
}, 15000);

test("/keybindings opens seeded local defaults and reloads the edited bindings and help", async () => {
  const home = tempHome();
  const editor = path.join(home, "edit");
  await Bun.write(
    editor,
    `/usr/bin/grep -q 'session.rename' "$1" || exit 1
printf '%s' '{"help.open":"!","view.filter":"ctrl+b","session.rename":"m"}' > "$1"`,
  );
  const r = terminal(home, `/bin/sh "${editor}"`);
  try {
    await until(r.screen, /enter write/u);
    await r.type("/");
    await r.type("keybindings\r");
    await until(r.screen, /keybindings reloaded/u);
    await r.type("\x1b");
    await until(r.screen, /! help/u);
    await r.type("?");
    expect(r.screen.text()).not.toContain("closes this");
    await r.type("!");
    await until(r.screen, /esc or ! closes this/u);
    expect(r.screen.text()).toMatch(/m +rename/u);
    expect(r.screen.text()).toMatch(/ctrl\+b +filter/u);
    await r.type("!");
    await r.type("\x02");
    await until(r.screen, /› \/filter/u);
  } finally {
    await r.close();
  }
}, 15000);

test("the permission bar advertises and accepts the remapped approval key", async () => {
  const home = tempHome();
  await Bun.write(path.join(home, "tui/keybindings.json"), '{"prompt.accept":"ctrl+b"}');
  const r = terminal(home, "false");
  try {
    await until(r.screen, /enter write/u);
    await r.type("\t");
    await r.type("PERMIT check\r");
    await until(r.screen, /Allow ctrl\+b/u);
    await r.type("\x02");
    await until(r.screen, /\(allow\)/u);
  } finally {
    await r.close();
  }
}, 10000);

test("timeline shortcuts only apply in the panel and replace the old key", async () => {
  const home = tempHome();
  await Bun.write(
    path.join(home, "tui/keybindings.json"),
    '{"timeline.close":"m","session.rename":"m"}',
  );
  const r = terminal(home, "false");
  try {
    await until(r.screen, /m rename/u);
    await r.type("t");
    await until(r.screen, /Timeline/u);
    await r.type("q");
    expect(r.screen.text()).toContain("Timeline");
    await r.type("m");
    await until(r.screen, /enter write/u);
    await r.type("m");
    await until(r.screen, /enter save/u);
  } finally {
    await r.close();
  }
}, 10000);
