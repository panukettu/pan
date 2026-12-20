import { afterAll, expect, test } from "bun:test";

import { connect } from "../src/client/client.ts";
import { Pan } from "../src/core/pan.ts";
import { serve } from "../src/server/server.ts";
import { streamOf } from "../src/server/stream.ts";
import type { PanClient } from "../src/types.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";

const cwd = tempHome();
const pan = new Pan({ config: testConfig(cwd), drivers: fakeDrivers().drivers });

afterAll(async () => pan.dispose());

async function nextOutput(client: PanClient, id: string) {
  return new Promise<string>((resolve) => {
    const off = client.subscribe((event) => {
      if (event.type === "shell" && event.id === id) {
        off();
        resolve(event.chunk);
      }
    });
  });
}

test("runs in the requested directory and captures sanitized stdout and stderr separately", async () => {
  const command = String.raw`pwd; printf '\033[32mout\033[0m'; printf '\033]0;title\007err' >&2`;
  expect(await pan.shell({ cwd, command })).toEqual({
    command,
    cwd,
    exitCode: 0,
    signal: null,
    stdout: `${cwd}\nout`,
    stderr: "err",
    truncated: false,
    cancelled: false,
  });
});

test("flushes the last chunk and returns a nonzero exit status", async () => {
  const id = "failure";
  const chunks: string[] = [];
  const off = pan.subscribe((event) => {
    if (event.type === "shell" && event.id === id) chunks.push(event.chunk);
  });
  const result = await pan.shell({ id, cwd, command: "printf failed >&2; exit 17" });
  off();
  expect(chunks.join("")).toBe("failed");
  expect(result).toMatchObject({ exitCode: 17, signal: null, stderr: "failed", cancelled: false });
});

test("rejects blank commands, missing directories and files as cwd", async () => {
  await expect(pan.shell({ cwd, command: " \t" })).rejects.toThrow("missing shell command");
  await expect(pan.shell({ cwd: `${cwd}/absent`, command: "pwd" })).rejects.toThrow("absent");
  await expect(pan.shell({ cwd: import.meta.path, command: "pwd" })).rejects.toThrow(
    "not a directory",
  );
});

test("caps live and captured output together at 256 KiB while draining both pipes", async () => {
  const command = `bun -e 'process.stdout.write("é".repeat(90000)); process.stderr.write("ö".repeat(90000))'`;
  const chunks: string[] = [];
  const off = pan.subscribe((event) => {
    if (event.type === "shell") chunks.push(event.chunk);
  });
  const result = await pan.shell({ cwd, command });
  off();
  const live = chunks.join("");
  expect(Buffer.byteLength(live)).toBe(256 * 1024);
  expect(Math.max(...chunks.map((chunk) => Buffer.byteLength(chunk)))).toBeLessThanOrEqual(
    16 * 1024,
  );
  expect(live.replaceAll("ö", "") === result.stdout).toBe(true);
  expect(live.replaceAll("é", "") === result.stderr).toBe(true);
  expect(result).toMatchObject({ truncated: true, exitCode: 0 });
  expect(result.stdout).toMatch(/^é+$/u);
  expect(result.stderr).toMatch(/^ö+$/u);
  expect(Buffer.byteLength(result.stdout + result.stderr)).toBe(256 * 1024);
});

test("the last live chunk stops before a partial UTF-8 character and excess output drains", async () => {
  const command = `bun -e 'process.stdout.write("a".repeat(262143) + "🙂" + "b".repeat(1000000))'`;
  let live = "";
  const off = pan.subscribe((event) => {
    if (event.type === "shell") live += event.chunk;
  });
  const result = await pan.shell({ cwd, command });
  off();
  expect(result).toMatchObject({ truncated: true, exitCode: 0 });
  expect(live.length).toBe(256 * 1024 - 1);
  expect(live).toMatch(/^a+$/u);
  expect(live === result.stdout).toBe(true);
});

test("rejects a duplicate active ID and accepts it again after cancellation before spawn", async () => {
  const id = "early";
  const pending = pan.shell({ id, cwd, command: "touch unexpected" });
  const duplicate = pan.shell({ id, cwd, command: "true" });
  const cancelled = pan.cancelShell(id);
  await expect(duplicate).rejects.toThrow("shell already running: early");
  expect(await cancelled).toBe(true);
  expect(await pending).toMatchObject({ cancelled: true, exitCode: null, signal: null });
  expect(await Bun.file(`${cwd}/unexpected`).exists()).toBe(false);
  expect((await pan.shell({ id, cwd, command: "true" })).exitCode).toBe(0);
});

test("cancels a process group even when it ignores SIGTERM and forgets finished IDs", async () => {
  const id = "stubborn";
  const ready = nextOutput(pan, id);
  const command = `exec /bin/sh -c "trap '' TERM; sleep 10 & printf ready; wait"`;
  const pending = pan.shell({ id, cwd, command });
  expect(await ready).toBe("ready");
  expect(await pan.cancelShell("unknown")).toBe(false);
  expect(await pan.cancelShell(id)).toBe(true);
  expect(await pending).toMatchObject({ cancelled: true, signal: "SIGKILL" });
  expect(await pan.cancelShell(id)).toBe(false);
});

test("dispose stops every active shell and prevents new ones from starting", async () => {
  const host = new Pan({ config: testConfig(tempHome()), drivers: fakeDrivers().drivers });
  const ids = ["one", "two"];
  const ready = ids.map((id) => nextOutput(host, id));
  const command = `exec /bin/sh -c "trap '' TERM; sleep 10 & printf ready; wait"`;
  const pending = ids.map((id) => host.shell({ id, cwd, command }));
  await Promise.all(ready);
  await host.dispose();
  for (const shell of pending) {
    const result = await Promise.race([shell, Promise.resolve(null)]);
    expect(result).toMatchObject({ cancelled: true, signal: "SIGKILL" });
  }
  await expect(host.shell({ cwd, command: "pwd" })).rejects.toThrow("pan is shutting down");
});

async function streamAndCancel(client: PanClient) {
  const id = "remote";
  const first = nextOutput(client, id);
  const command = String.raw`
    printf 'first\033[' >&2
    while [ ! -f resume ]; do sleep 0.02; done
    printf '32msecond\033[0m' >&2
    sleep 10
  `;
  const pending = client.shell({ id, cwd, command });
  expect(await first).toBe("first");
  const second = nextOutput(client, id);
  await Bun.write(`${cwd}/resume`, "");
  expect(await second).toBe("second");
  expect(await client.cancelShell(id)).toBe(true);
  expect(await pending).toMatchObject({ cancelled: true, stderr: "firstsecond" });
}

test("WebSocket shell output is live without advancing or replacing session replay history", async () => {
  const token = "shell-test";
  const server = serve(pan, 0, { token });
  const client = await connect({ url: `ws://127.0.0.1:${server.port}/ws`, token });
  try {
    await client.start({ agents: [{ profile: "claude" }], cwd, text: "FAST replay" });
    const stream = streamOf(pan);
    const { seq } = stream;
    const history = [...stream.buffer];
    expect(history.some(({ event }) => event.type === "session")).toBe(true);
    await streamAndCancel(client);
    expect(stream.seq).toBe(seq);
    expect(stream.buffer).toEqual(history);
  } finally {
    client.close();
    await server.stop(true);
  }
});

test("cancellation kills a TERM-ignoring descendant after the shell and pipes exit", async () => {
  const id = "redirected";
  const ready = nextOutput(pan, id);
  const command = `exec /bin/sh -c '(
    trap "" TERM
    touch ready
    sleep 0.6
    touch survived
  ) >/dev/null 2>&1 &
  while [ ! -f ready ]; do sleep 0.01; done
  printf ready
  wait'`;
  const pending = pan.shell({ id, cwd, command });
  await ready;
  await pan.cancelShell(id);
  await pending;
  await Bun.sleep(700);
  expect(await Bun.file(`${cwd}/survived`).exists()).toBe(false);
});
