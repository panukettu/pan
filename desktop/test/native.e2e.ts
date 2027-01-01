import { expect, test } from "bun:test";
import { cp, rename } from "node:fs/promises";

import { fakeDrivers } from "../../test/fake-driver.ts";
import { token, withHost } from "./harness.ts";

const page = `
import { view } from "./pan.js";
async function find(selector) {
  while (!document.querySelector(selector)) await new Promise((done) => setTimeout(done, 20));
  return document.querySelector(selector);
}
(await find("aside .row")).click();
(await find(".thread-prompts .deny")).click();
await find(".thread-history article:not(.user)");
void view.rpc.request.ask({ text: "SLOW", keep: true, cwd: "/" });
setTimeout(() => { document.title = "done"; }, 150);
`;

const main = `
import { window as desk } from "./pan.js";
setInterval(() => desk.title === "done" && desk.requestClose(), 50);
`;

async function prepare(home: string) {
  const built = `${import.meta.dir}/../build/dev-macos-${process.arch}/pan-dev.app/Contents`;
  const contents = home + "/smoke.app/Contents";
  await cp(built, contents, { recursive: true });
  for (const name of ["Info.plist", "Resources/version.json"]) {
    const file = Bun.file(`${contents}/${name}`);
    await file.write((await file.text()).replace("dev.pk.pan", "dev.pk.pan.smoke"));
  }
  for (const [dir, script] of Object.entries({ bun: main, "views/desk": page })) {
    const app = `${contents}/Resources/app/${dir}`;
    await rename(app + "/index.js", app + "/pan.js");
    await Bun.write(app + "/index.js", script);
  }
  return contents + "/MacOS";
}

test("the built app answers a session over its native bridge and quits without ending it", async () => {
  const { world, drivers } = fakeDrivers();
  await withHost(async (pan, port) => {
    const { home } = pan.config;
    await Bun.write(home + "/daemon.json", JSON.stringify({ port, token }));
    await pan.start({ agents: [{ profile: "codex" }], text: "PERMIT", cwd: home });
    const cwd = await prepare(home);
    const env = { ...process.env, PAN_HOME: home, PAN_PROJECT: home, PAN_DESKTOP_HOST: "" };
    const app = Bun.spawn(["./bun", "../Resources/main.js"], { cwd, env, timeout: 10_000 });
    expect(await app.exited).toBe(0);
    const sessions = await pan.sessions();
    expect(world.alive).toContain("codex:" + sessions[0]!.nativeId);
    const { items } = await pan.detail(sessions[0]!.id);
    expect(items.at(-1)).toMatchObject({ text: "codex heard: PERMIT (deny)" });
  }, drivers);
}, 15_000);
