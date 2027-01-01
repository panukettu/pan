import { expect, test } from "bun:test";

import { wsUrl } from "../../src/client/client.ts";
import { fakeDrivers, tempHome } from "../../test/fake-driver.ts";
import { connectLocal, DesktopConnection } from "../connection.ts";
import { token, withHost } from "./harness.ts";

test("quitting drops temporary answers and shells past a stuck ask, and leaves sessions running", async () => {
  const { drivers, world } = fakeDrivers();
  await withHost(async (pan, port) => {
    const cwd = tempHome();
    const desktop = new DesktopConnection(
      async () => connectLocal(async () => ({ url: wsUrl(port), token })),
      () => {},
    );
    await desktop.connect();
    const { sessions } = await pan.start({ agents: [{ profile: "claude" }], cwd, text: "PERMIT" });
    const kept = await desktop.ask({ cwd, text: "keep me", keep: true });
    await desktop.keep(kept.id!);
    await desktop.ask({ cwd, text: "temporary", keep: true });
    pan.ask = async () => new Promise(() => {});
    const unfinished = Promise.allSettled([
      desktop.shell({ cwd, command: "sleep 10" }),
      desktop.ask({ cwd, text: "stuck", keep: true }),
    ]);
    await new Promise<void>((quit) => expect(desktop.beforeQuit(quit)).toBe(false));
    const [shell] = await unfinished;
    expect(shell).toMatchObject({ value: { cancelled: true } });
    const left = [...world.saved.values()].map(({ session }) => session.nativeId);
    expect(left).toEqual([sessions[0]!.nativeId, kept.id!.split(":")[1]!]);
    expect(world.alive).toContain("claude:" + sessions[0]!.nativeId);
    expect(await pan.pending()).toHaveLength(1);
  }, drivers);
}, 8000);
