import { expect, test } from "bun:test";
import { chmodSync, existsSync, statSync } from "node:fs";
import path from "node:path";

import { tempHome } from "./fake-driver.ts";
import { CLI, startHost, until } from "./host.ts";

async function pan(home: string, args: string[], env: Record<string, string> = {}) {
  const child = Bun.spawn([process.execPath, CLI, ...args], {
    env: { ...process.env, HOME: home, PAN_HOME: home, PAN_PORT: "0", ...env },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 20_000,
  });
  const [out, err] = [new Response(child.stdout).text(), new Response(child.stderr).text()];
  return { out: await out, err: await err, code: await child.exited };
}

test("commands run at the same time start one private host, and kill stops it", async () => {
  const home = tempHome();
  const daemon = path.join(home, "daemon.json");
  await Promise.all([1, 2, 3].map(async () => pan(home, ["stop", "claude:none"])));
  const { pid } = await Bun.file(daemon).json();
  try {
    const log = await Bun.file(path.join(home, "daemon.log")).text();
    expect(log.match(/listening on/gu)).toHaveLength(1);
    expect(statSync(daemon).mode & 0o777).toBe(0o600);
    expect((await pan(home, ["kill"])).out).toContain(`pan host stopped (pid ${pid})`);
    expect(() => process.kill(pid, 0)).toThrow();
    expect(existsSync(daemon)).toBe(false);
  } finally {
    if (existsSync(daemon)) process.kill(pid, "SIGKILL");
  }
}, 30_000);

test("new -w streams a turn through an approval and a host drop; send reaches only its session", async () => {
  await using host = startHost();
  const watching = pan(host.home, ["new", "-w", "-p", "claude", "PERMIT rm build"]);
  await until(async () => (await host.pan.pending()).length, "the permission prompt");
  const { sessionId } = (await host.pan.pending())[0]!;
  await host.down();
  await host.start("codex", "FAST other");
  host.up();
  const answered = await pan(host.home, ["answer", sessionId, "p1", "allow"]);
  expect(answered.code).toBe(0);
  const watched = await watching;
  expect(watched.out.match(/claude heard: PERMIT rm build \(allow\)/gu)).toHaveLength(1);
  expect(watched.out).not.toContain("codex");
  expect(watched.code).toBe(0);

  const escape = "FAST \u001B]52;c;YWJj\u0007copied";
  expect((await pan(host.home, ["send", sessionId, escape])).code).toBe(0);
  expect((await pan(host.home, ["send", "-w", sessionId, "CRASH"])).code).toBe(1);
  expect(host.sent()).toEqual(["PERMIT rm build", "FAST other", escape, "CRASH"]);
  expect(host.world.sent.at(-1)!.nativeId).toBe(host.world.sent[0]!.nativeId);
  const shown = (await pan(host.home, ["show", sessionId])).out;
  expect(shown).toContain("claude heard: FAST copied");
  expect(shown).not.toContain("YWJj");
}, 30_000);

test("config never prints secrets, and --write keeps them and the user's own values", async () => {
  const home = tempHome();
  const file = Bun.file(path.join(home, "config.json"));
  const env = { ANTHROPIC_AUTH_TOKEN: "made-up-secret", OTHER_KEY: "$REF" };
  const headers = { "x-key": "made-up-secret" };
  const mine = {
    askProfile: "agy",
    profiles: [{ id: "keyed", provider: "claude", env }],
    mcpServers: { docs: { type: "http", url: "https://docs.example/mcp", headers } },
  };
  await Bun.write(file, JSON.stringify(mine));
  for (const args of [["config"], ["profiles", "--json"]]) {
    const { out, code } = await pan(home, args);
    expect(code).toBe(0);
    expect(out).toContain("$REF");
    expect(out).not.toContain("made-up-secret");
  }
  expect((await pan(home, ["config", "--write"])).code).toBe(0);
  expect(await file.json()).toMatchObject(mine);
});

test("update agents goes on after one fails, and says which", async () => {
  const home = tempHome();
  for (const [name, code] of Object.entries({ codex: 7, claude: 0 })) {
    const script = `#!/bin/sh\n[ "$1" = --version ] && echo 1.0.0 && exit\necho ${name} >> "$HOME/ran"\nexit ${code}\n`;
    await Bun.write(path.join(home, name), script);
    chmodSync(path.join(home, name), 0o700);
  }
  const run = await pan(home, ["update", "agents"], { PATH: home });
  expect(run.code).toBe(1);
  expect(run.err).toContain("codex update failed: exit 7");
  expect(run.out).toContain("claude: 1.0.0 → 1.0.0");
  expect(await Bun.file(path.join(home, "ran")).text()).toBe("codex\nclaude\n");
});

test("serve -d starts a background host idempotently and --restart replaces it", async () => {
  const home = tempHome();
  const daemon = path.join(home, "daemon.json");
  let activePid = 0;
  try {
    const first = await pan(home, ["serve", "-d"]);
    expect(first.code).toBe(0);
    const { pid: pid1, port: port1 } = await Bun.file(daemon).json();
    activePid = pid1;
    expect(first.out).toContain(`pan host started (pid ${pid1}, port ${port1})`);

    const second = await pan(home, ["serve", "--daemon"]);
    expect(second.code).toBe(0);
    expect(second.out).toContain(`pan host already running (pid ${pid1}, port ${port1})`);
    expect((await Bun.file(daemon).json()).pid).toBe(pid1);

    const bounced = await pan(home, ["serve", "--restart"]);
    expect(bounced.code).toBe(0);
    const { pid: pid2, port: port2 } = await Bun.file(daemon).json();
    activePid = pid2;
    expect(pid2).not.toBe(pid1);
    expect(bounced.out).toContain(`pan host restarted (pid ${pid2}, port ${port2})`);
    expect(() => process.kill(pid1, 0)).toThrow();

    expect((await pan(home, ["serve", "extra"])).code).toBe(1);
    expect((await pan(home, ["kill"])).code).toBe(0);
    activePid = 0;
  } finally {
    if (activePid) {
      try {
        process.kill(activePid, "SIGKILL");
      } catch {}
    }
  }
}, 30_000);
