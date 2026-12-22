import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync } from "node:fs";
import path from "node:path";

import { readDaemonInfo } from "../src/cli/daemon.ts";
import { connect, type PanClient, wsUrl } from "../src/client/client.ts";
import { wire } from "../src/shared/wire.ts";
import { tempHome } from "./fake-driver.ts";
import { isAlive, until } from "./fakes/harness.ts";

const cli = path.join(import.meta.dir, "../src/cli/cli.ts");
const model = { name: "work-model", label: "Work", id: "v1", efforts: ["high"] };
let home: string;
let host: Bun.Subprocess;
let client: PanClient;

async function fake(name: string, version: string, update: string) {
  const file = path.join(home, name);
  await Bun.write(
    file,
    `#!/bin/sh
echo "${name} $*" >> "$HOME/calls"
case "$*" in
  --version) ${version} ;;
  update) ${update} ;;
  *) exit 99 ;;
esac
`,
  );
  chmodSync(file, 0o700);
}

beforeEach(async () => {
  home = tempHome();
  const profiles = [
    { id: "work", provider: "claude", args: ["--private"], env: { KEY: "secret" } },
  ];
  await Bun.write(path.join(home, "config.json"), JSON.stringify({ profiles }));
  await Bun.write(
    path.join(home, "model-catalog.json"),
    JSON.stringify({ work: [model], old: [model] }),
  );
  await fake("codex", "echo codex-cli 1.0.0", '/bin/chmod -x "$0"');
  await fake("next/codex", "echo codex-cli 2.0.0 >&2", "exit 99");
  await fake("claude", "exit 2", "echo secret >&2; exit 7");
  host = Bun.spawn([process.execPath, cli, "serve"], {
    cwd: path.join(home, "next"),
    env: {
      HOME: home,
      PAN_HOME: home,
      PAN_PORT: "0",
      REX_SESSION: "private",
      PATH: [home, path.join(home, "next")].join(path.delimiter),
    },
    stdio: ["ignore", "ignore", "inherit"],
  });
  await until(() => existsSync(path.join(home, "daemon.json")) || host.exitCode !== null);
  const info = await readDaemonInfo(home);
  if (!info) throw new Error("test host failed to start");
  client = await connect({ url: wsUrl(info.port), token: info.token });
});

afterEach(async () => {
  client?.close();
  if (host.exitCode === null && host.signalCode === null) {
    host.kill();
    await host.exited;
  }
});

test("provider status probes on demand and groups only configured profiles with last-seen models", async () => {
  expect((await client.hostInfo()).capabilities).toContain("providerUpdates");
  expect(existsSync(path.join(home, "calls"))).toBe(false);
  expect(await client.providerStatus()).toEqual([
    {
      provider: "codex",
      installed: true,
      version: "1.0.0",
      profiles: [{ id: "codex", models: [] }],
    },
    { provider: "agy", installed: false, version: null, profiles: [{ id: "agy", models: [] }] },
    {
      provider: "claude",
      installed: true,
      version: null,
      profiles: [
        { id: "claude", models: [] },
        { id: "work", models: [model] },
      ],
    },
  ]);
  const calls = await Bun.file(path.join(home, "calls")).text();
  expect(calls.trim().split("\n").sort()).toEqual(["claude --version", "codex --version"]);
});

test("the host rejects invalid providers and extra arguments before running anything", async () => {
  await fake("other", "exit 1", "exit 1");
  const update = wire<(...args: unknown[]) => Promise<unknown>>(client.updateProvider);
  for (const args of [
    [],
    ["other"],
    [path.join(home, "codex")],
    [["codex"]],
    ["codex", "--extra"],
  ]) {
    await expect(update(...args)).rejects.toThrow("provider");
  }
  const status = wire<(...args: unknown[]) => Promise<unknown>>(client.providerStatus);
  await expect(status("codex")).rejects.toThrow("no arguments");
  await expect(client.updateProvider("agy")).rejects.toThrow("agy is not installed");
  expect(existsSync(path.join(home, "calls"))).toBe(false);
});

test("updating one provider returns its replacement on the host PATH", async () => {
  expect(await client.updateProvider("codex")).toEqual({
    provider: "codex",
    installed: true,
    version: "2.0.0",
    profiles: [{ id: "codex", models: [] }],
  });
  expect(await Bun.file(path.join(home, "calls")).text()).toBe(
    "codex update\nnext/codex --version\n",
  );
});

test("failed updates omit private output and release the provider for retry", async () => {
  for (let attempt = 0; attempt < 2; attempt++) {
    await expect(client.updateProvider("claude")).rejects.toEqual(
      new Error("claude update failed (exit 7). Run `claude update` in a terminal on that host."),
    );
  }
});

test("a running update leaves the host responsive and blocks duplicates", async () => {
  await fake("agy", "echo 1.2.3", "/bin/sleep 0.3");
  const first = client.updateProvider("agy");
  await until(() => existsSync(path.join(home, "calls")));
  await expect(client.updateProvider("agy")).rejects.toThrow("already running");
  expect((await first).version).toBe("1.2.3");
  expect(await Bun.file(path.join(home, "calls")).text()).toBe("agy update\nagy --version\n");
});

test("a version helper holding a pipe open cannot block other requests or outlive the probe deadline", async () => {
  await fake("agy", "/bin/sleep 7 & echo 9.0.0", "exit 99");
  const pending = client.providerStatus();
  await until(() => existsSync(path.join(home, "calls")));
  expect(await Promise.race([pending, client.version()])).toBeString();
  const status = await pending;
  expect(status.find((entry) => entry.provider === "agy")?.version).toBeNull();
}, 10_000);

test("host updates and probes use the home directory without injecting CI or forwarding Rex", async () => {
  const check = '[ "$PWD" = "$HOME" ] && [ -z "${CI+x}${REX_SESSION+x}" ] || exit 8';
  await fake("agy", `${check}; echo 2.4.0`, check);
  expect((await client.updateProvider("agy")).version).toBe("2.4.0");
});

test("malformed status parameters never trigger provider probes", async () => {
  const info = await readDaemonInfo(home);
  if (!info) throw new Error("test host not running");
  const response = await fetch(`http://127.0.0.1:${info.port}/rpc/providerStatus`, {
    method: "POST",
    headers: { authorization: `Bearer ${info.token}`, "content-type": "application/json" },
    body: JSON.stringify({ provider: "codex" }),
  });
  expect(response.status).toBe(400);
  expect(existsSync(path.join(home, "calls"))).toBe(false);
});

test("shutdown drains the updater and its TERM-resistant helper without probing again", async () => {
  await fake(
    "agy",
    "echo 1.2.3",
    `
    trap 'echo stopped > "$HOME/term"; exit 0' TERM
    echo $$ > "$HOME/parent"
    /bin/sh -c 'trap "" TERM; echo $$ > "$HOME/helper"; exec /bin/sleep 8' &
    wait
  `,
  );
  const pending = Promise.allSettled([client.updateProvider("agy")]);
  await until(() => existsSync(path.join(home, "helper")));
  const parent = Number(await Bun.file(path.join(home, "parent")).text());
  const helper = Number(await Bun.file(path.join(home, "helper")).text());
  try {
    host.kill("SIGTERM");
    await host.exited;
    await pending;
    expect(existsSync(path.join(home, "term"))).toBe(true);
    expect(isAlive(parent)).toBe(false);
    await until(() => !isAlive(helper), 500);
    expect(await Bun.file(path.join(home, "calls")).text()).toBe("agy update\n");
  } finally {
    for (const pid of [parent, helper]) {
      if (pid > 1 && isAlive(pid)) process.kill(pid, "SIGKILL");
    }
  }
});
