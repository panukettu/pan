import { expect, test } from "bun:test";

import { startHost, until } from "./host.ts";

test("a cancelled !command and everything it started are killed, even when they ignore SIGTERM", async () => {
  await using host = startHost();
  const { pan, home: cwd } = host;
  const command = `exec /bin/sh -c '(
    trap "" TERM
    touch ready
    sleep 0.6
    touch survived
  ) >/dev/null 2>&1 &
  trap "" TERM
  printf partial
  while [ ! -f survived ]; do sleep 0.01; done'`;
  const running = pan.shell({ id: "stubborn", cwd, command });
  await until(async () => Bun.file(`${cwd}/ready`).exists(), "the command to start");
  expect(await pan.cancelShell("stubborn")).toBe(true);
  expect(await running).toMatchObject({ cancelled: true, signal: "SIGKILL", stdout: "partial" });
  await Bun.sleep(700);
  expect(await Bun.file(`${cwd}/survived`).exists()).toBe(false);
});
