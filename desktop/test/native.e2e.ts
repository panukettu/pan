import { expect, test } from "bun:test";
import { chmod, cp, rename } from "node:fs/promises";
import path from "node:path";

import { $ } from "bun";

import { Pan } from "../../src/core/pan.ts";
import { serve } from "../../src/server/server.ts";
import { fakeDrivers, tempHome, testConfig } from "../../test/fake-driver.ts";

const browser = `
import { view } from "./pan.js";
async function afterLayout() {
  await new Promise(requestAnimationFrame);
  await new Promise(requestAnimationFrame);
}
async function waitFor(selector) {
  for (let i=0; i<80; i++) {
    const element = document.querySelector(selector);
    if (element) return element;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  document.title = "smoke:missing " + selector;
  throw new Error(selector);
}
async function checkReply() {
  const deny = document.querySelector(".thread-prompts .deny");
  if (deny) {
    await afterLayout();
    deny.click();
  }
  await waitFor(".thread-history article:not(.user)");
  await afterLayout();
  const log = document.querySelector(".thread-scroll");
  const gap = log.scrollHeight - log.clientHeight - log.scrollTop;
  if (gap > 1 || log.querySelector(".thread-jump")) {
    document.title = "smoke:reply below viewport " + gap;
    throw new Error(document.title);
  }
}
function optionU() {
  document.activeElement.dispatchEvent(new KeyboardEvent("keydown", {
    code: "KeyU", key: "Dead", altKey: true, bubbles: true, cancelable: true,
  }));
}
async function checkUsage() {
  const prompt = await waitFor(".entry textarea");
  prompt.focus();
  optionU();
  const usage = await waitFor('dialog[open][aria-label="usage"]');
  optionU();
  await afterLayout();
  if (usage.open || document.activeElement !== prompt) {
    document.title = "smoke:Option-U did not return to the prompt";
    throw new Error(document.title);
  }
}
function pointerDown(target) {
  target.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, composed: true }));
}
async function checkTune() {
  document.querySelector('[aria-label="tune codex"]').click();
  const tune = await waitFor('[aria-label="codex launch"]');
  const effort = await waitFor('[aria-label="codex launch"] select[aria-label="effort"]');
  const rect = effort.getBoundingClientRect();
  if (document.elementFromPoint(rect.x + 8, rect.y + 8) !== effort) {
    document.title = "smoke:launch controls clipped";
    throw new Error(document.title);
  }
  pointerDown(effort);
  document.activeElement.blur();
  await afterLayout();
  if (!tune.matches(":popover-open")) {
    document.title = "smoke:clicking effort closed the launch picker";
    throw new Error(document.title);
  }
  pointerDown(document.body);
  await afterLayout();
  if (tune.isConnected) {
    document.title = "smoke:launch picker stayed open after an outside click";
    throw new Error(document.title);
  }
}
const timer = setInterval(async () => {
  if (!document.querySelector("aside .row")) return;
  clearInterval(timer);
  await checkTune();
  document.querySelector('button[aria-label="files"]').click();
  const file = await waitFor('#files button[title="orchard.txt"]');
  file.click();
  const preview = await waitFor('#files pre');
  if (preview.textContent !== 'plum trees') {
    document.title = "smoke:file preview failed";
    return;
  }
  document.querySelector('[aria-label="close files"]').click();
  document.querySelector('aside .row').click();
  const link = await waitFor('.thread-history .user button.link');
  await afterLayout();
  link.click();
  await checkReply();
  await checkUsage();
  const {cwd} = await view.rpc.request.project();
  void view.rpc.request.ask({text:"SLOW", keep:true, cwd});
  location.href = "views://desk/style.css";
  setTimeout(() => document.title = "smoke:" + window.__electrobunHostSocketPort, 150);
}, 50);
`;

const probe = `
import { window as desk } from "./pan.js";
const frame = desk.getFrame();
if (process.env.RESIZE) desk.setFrame(frame.x + 5, frame.y + 3, 943, 617);
const timer = setInterval(async () => {
  if (!desk.title.startsWith("smoke:")) return;
  clearInterval(timer);
  const current = desk.getFrame();
  await Bun.write(process.env.PAN_HOME + "/result.json", JSON.stringify({frame, current, title: desk.title}));
  desk.requestClose();
}, 50);
`;

async function prepare(home: string, bun = probe, view = browser) {
  const bundle = path.resolve(import.meta.dir, "../build/dev-macos-" + process.arch, "pan-dev.app");
  const contents = path.join(home, "smoke.app/Contents");
  await cp(path.join(bundle, "Contents"), contents, { recursive: true });
  for (const file of ["Info.plist", "Resources/version.json"]) {
    const target = Bun.file(path.join(contents, file));
    await Bun.write(target, (await target.text()).replace("dev.pk.pan", "dev.pk.pan.smoke"));
  }
  for (const [name, script] of Object.entries({ bun, "views/desk": view })) {
    const dir = path.join(contents, "Resources/app", name);
    await rename(path.join(dir, "index.js"), path.join(dir, "pan.js"));
    await Bun.write(path.join(dir, "index.js"), script);
  }
  return path.join(contents, "MacOS");
}

async function launch(home: string, cwd: string, resize: boolean) {
  const result = Bun.file(path.join(home, "result.json"));
  if (await result.exists()) await result.delete();
  const app = Bun.spawn([path.join(cwd, "bun"), "../Resources/main.js"], {
    cwd,
    env: {
      ...process.env,
      PAN_HOME: home,
      PAN_PROJECT: home,
      PAN_DESKTOP_HOST: "",
      PATH: home + ":" + process.env["PATH"],
      RESIZE: resize ? "1" : "",
    },
    stdout: "inherit",
    stderr: "inherit",
  });
  const timer = setTimeout(() => app.kill("SIGKILL"), 8000);
  try {
    expect(await app.exited).toBe(0);
    return await Bun.file(path.join(home, "result.json")).json();
  } finally {
    clearTimeout(timer);
  }
}

const mouseView = `
import { view } from "./pan.js";
const commands = [];
addEventListener("pan-command", event => commands.push(event.detail));
setInterval(() => view.rpc.send.title(commands.join(",") || "mouse-ready"), 50);
`;

const mouseProbe = `
import { dlopen } from "bun:ffi";
import { window as desk } from "./pan.js";
const mouse = dlopen(process.env.PAN_HOME + "/events.dylib", {
  send_mouse_events: { args: [], returns: "i32" },
});
const timer = setInterval(async () => {
  if (desk.title !== "mouse-ready") return;
  clearInterval(timer);
  const received = mouse.symbols.send_mouse_events();
  for (let i = 0; i < 80 && !desk.title.includes("session.forward"); i++) await Bun.sleep(20);
  await Bun.write(process.env.PAN_HOME + "/result.json", JSON.stringify({received, title: desk.title}));
  desk.requestClose();
}, 50);
`;

test.skipIf(process.platform !== "darwin")(
  "AppKit passes through middle click and sends back and forward to WebKit once each",
  async () => {
    const home = tempHome();
    const cwd = await prepare(home, mouseProbe, mouseView);
    await $`clang -shared -fobjc-arc -framework AppKit ${import.meta.dir}/mouse-events.m -o ${home}/events.dylib`;
    const result = await launch(home, cwd, false);
    expect(result.title).toBe("session.back,session.forward");
    expect(result.received).toBe(1 << 2);
  },
  12000,
);

test.skipIf(process.platform !== "darwin")(
  "WebKit follows replies, toggles usage with Option-U, blocks navigation and restores window size",
  async () => {
    const home = tempHome();
    const cwd = await prepare(home);
    const { world, drivers } = fakeDrivers();
    const pan = new Pan({ config: testConfig(home), drivers });
    const token = crypto.randomUUID();
    const daemon = serve(pan, 0, { token });
    try {
      await Bun.write(path.join(home, "daemon.json"), JSON.stringify({ port: daemon.port, token }));
      await Bun.write(path.join(home, "orchard.txt"), "plum trees");
      const file = path.join(home, "plum tree.ts");
      await Bun.write(file, "const plum = 1;");
      const code = path.join(home, "code");
      await Bun.write(code, '#!/bin/sh\nprintf "%s\\n" "$@" > "$PAN_HOME/opened"\n');
      await chmod(code, 0o700);
      const text = `PERMIT [tree.ts:1](vscode://file${encodeURI(file)}:1:7)\n${"line\n".repeat(75)}`;
      await pan.start({ agents: [{ profile: "codex" }], text, cwd: home });
      const first = await launch(home, cwd, true);
      expect(first.title).toBe("smoke:0");
      expect(await Bun.file(path.join(home, "opened")).text()).toBe(`--goto\n${file}:1:7\n`);
      expect(world.sent).toHaveLength(2);
      expect(world.saved.size).toBe(1);
      const second = await launch(home, cwd, false);
      expect(second.title).toBe("smoke:0");
      expect(second.frame).toEqual(first.current);
    } finally {
      await daemon.stop(true);
      await pan.dispose();
    }
  },
  20000,
);
