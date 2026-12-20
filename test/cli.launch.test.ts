import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

import { readDaemonInfo, removeDaemonInfo, writeDaemonInfo } from "../src/cli/daemon.ts";
import { Pan } from "../src/core/pan.ts";
import { serve } from "../src/server/server.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";

const ENTRY = path.join(import.meta.dir, "launch-entry.ts");
const CLI = path.join(import.meta.dir, "..", "src", "cli", "cli.ts");
const home = tempHome();
const daemonJson = path.join(home, "daemon.json");

afterAll(async () => {
  const info = await readDaemonInfo(home);
  if (info) process.kill(info.pid, "SIGTERM");
});

function spawnLauncher(dir: string, port: number) {
  return Bun.spawn([process.execPath, ENTRY], {
    env: { ...process.env, PAN_HOME: dir, PAN_PORT: String(port) },
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function panCli(dir: string, args: string[]) {
  const proc = Bun.spawn([process.execPath, CLI, ...args], {
    env: { ...process.env, PAN_HOME: dir },
    stdout: "pipe",
  });
  const out = await new Response(proc.stdout).text();
  expect(await proc.exited).toBe(0);
  return out;
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function launcher() {
  const proc = spawnLauncher(home, 0);
  const out = await new Response(proc.stdout).text();
  expect(await proc.exited).toBe(0);
  return out;
}

describe("daemon launcher", () => {
  test("concurrent launchers in separate processes start one daemon and all reach it", async () => {
    const pids = await Promise.all([launcher(), launcher(), launcher()]);
    const info = await readDaemonInfo(home);
    expect([...new Set(pids)]).toEqual([String(info?.pid)]);
    const log = await Bun.file(path.join(home, "daemon.log")).text();
    expect(log.match(/listening on/gu)?.length).toBe(1);
    expect(statSync(daemonJson).mode % 0o1000).toBe(0o600);
  }, 30_000);

  test("a repeated SIGTERM doesn't run the shutdown twice; it stops the daemon and removes daemon.json", async () => {
    const info = await readDaemonInfo(home);
    if (!info) throw new Error("no daemon.json");
    // hold the launch lock so the first shutdown is still waiting when the second signal arrives
    const lock = new Database(path.join(home, "launch.db"));
    lock.run("BEGIN IMMEDIATE");
    process.kill(info.pid, "SIGTERM");
    await Bun.sleep(200);
    process.kill(info.pid, "SIGTERM");
    await Bun.sleep(100);
    expect(existsSync(daemonJson)).toBe(true);
    lock.run("COMMIT");
    lock.close();
    const deadline = Date.now() + 5000;
    while (alive(info.pid) && Date.now() < deadline) await Bun.sleep(50);
    expect(alive(info.pid)).toBe(false);
    expect(existsSync(daemonJson)).toBe(false);
    const log = await Bun.file(path.join(home, "daemon.log")).text();
    expect(log).not.toMatch(/error/iu);
  }, 10_000);

  test("a daemon that can't start fails the launcher at once, with the log's tail", async () => {
    const taken = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("taken") });
    const started = Date.now();
    const proc = spawnLauncher(tempHome(), Number(taken.port));
    const stderr = await new Response(proc.stderr).text();
    expect(await proc.exited).not.toBe(0);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(stderr).toContain("pan host exited");
    expect(stderr).toMatch(/EADDRINUSE|in use/iu);
    await taken.stop(true);
  }, 10_000);

  test("`version` names the CLI's and the running host's version; `kill` stops the host", async () => {
    const dir = tempHome();
    const launched = spawnLauncher(dir, 0);
    const pid = Number(await new Response(launched.stdout).text());
    const { version } = await Bun.file(path.join(import.meta.dir, "..", "package.json")).json();
    expect(await panCli(dir, ["-v"])).toBe(`pan ${version}\nhost ${version}\n`);
    expect(await panCli(dir, ["kill"])).toBe(`pan host stopped (pid ${pid})\n`);
    expect(alive(pid)).toBe(false);
    expect(await panCli(dir, ["version"])).toBe(`pan ${version}\nhost not running\n`);
    expect(await panCli(dir, ["kill"])).toBe("no pan host is running\n");
  }, 20_000);

  test("daemon.json naming another process is left alone", async () => {
    const dir = tempHome();
    const info = { port: 1, pid: process.pid + 1_000_000, token: "t", home: dir };
    writeFileSync(path.join(dir, "daemon.json"), JSON.stringify(info));
    await removeDaemonInfo(dir);
    expect(await readDaemonInfo(dir)).toEqual(info);
  });

  test("a compatible host can differ in version, but incompatible protocols block commands", async () => {
    const dir = tempHome();
    const pan = new Pan({ config: testConfig(dir), drivers: fakeDrivers().drivers });
    pan.version = async () => Promise.resolve("0.4.3");
    const token = "mismatch-token";
    const server = serve(pan, 0, { token });
    writeDaemonInfo({ port: server.port ?? 0, pid: process.pid, token, home: dir });
    try {
      const { version } = await Bun.file(path.join(import.meta.dir, "..", "package.json")).json();
      expect(await panCli(dir, ["version"])).toBe(`pan ${version}\nhost 0.4.3\n`);
      const discovered = await panCli(dir, ["discover"]);
      expect(discovered.trim().split("\n")).toHaveLength(1);
      expect(JSON.parse(discovered)).toEqual({ port: server.port, version: "0.4.3", token });
      await panCli(dir, ["ls"]);
      const info = await pan.hostInfo();
      pan.hostInfo = async () => ({ ...info, protocol: 99 });
      const proc = Bun.spawn([process.execPath, CLI, "ls"], {
        env: { ...process.env, PAN_HOME: dir },
        stdout: "pipe",
        stderr: "pipe",
      });
      const stderr = await new Response(proc.stderr).text();
      expect(await proc.exited).toBe(1);
      expect(stderr).toContain("protocol");
      expect(stderr).toContain("pan kill");
    } finally {
      await server.stop(true);
      await pan.dispose();
    }
  });
});

test("missing, truncated and malformed daemon records count as absent", async () => {
  const dir = tempHome();
  expect(await readDaemonInfo(dir)).toBeNull();
  for (const record of ['{"port":', '{"pid":42,"port":"wrong"}']) {
    await Bun.write(path.join(dir, "daemon.json"), record);
    expect(await readDaemonInfo(dir)).toBeNull();
  }
});

test("serve still terminates by signal if the shutdown lock fails", async () => {
  const dir = tempHome();
  mkdirSync(path.join(dir, "launch.db"));
  const child = Bun.spawn([process.execPath, CLI, "serve"], {
    env: { ...process.env, PAN_HOME: dir, PAN_PORT: "0" },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 3000,
    killSignal: "SIGKILL",
  });
  const { value } = await child.stdout.getReader().read();
  expect(new TextDecoder().decode(value)).toContain("pan listening");
  child.kill("SIGTERM");
  await child.exited;
  expect(child.signalCode).toBe("SIGTERM");
  expect(await new Response(child.stderr).text()).toContain("shutdown");
});
