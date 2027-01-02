import path from "node:path";

import { ahpHandler } from "../src/ahp/server.ts";
import { writeDaemonInfo } from "../src/cli/daemon.ts";
import { Pan } from "../src/core/pan.ts";
import { serve } from "../src/server/server.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";

export const CLI = path.join(import.meta.dir, "..", "src", "cli", "cli.ts");

export async function until(check: () => unknown, what: string | (() => string)) {
  const deadline = Date.now() + 5000;
  while (!(await check())) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${typeof what === "string" ? what : what()}`);
    }
    await Bun.sleep(10);
  }
}

/** A core on fake agents, served and published in a scratch home like a daemon. */
export function startHost(token = "host-secret") {
  const home = tempHome();
  const { world, drivers } = fakeDrivers();
  const bridge = (key: string) => ({ url: "", headers: { token: key }, instructions: "" });
  const pan = new Pan({ config: testConfig(home), drivers, bridge });
  const ahp = ahpHandler(pan, { vscodeStoragePath: path.join(home, "storage.json") });
  const options = { token, ahp, ahpToken: "vscode" };
  let server = serve(pan, 0, options);
  const port = server.port!;
  writeDaemonInfo({ port, pid: process.pid, token, home });
  const down = async () => server.stop(true);
  return {
    home,
    pan,
    world,
    token,
    port,
    url: `ws://127.0.0.1:${port}/ws`,
    down,
    up: () => {
      server = serve(pan, port, options);
    },
    start: async (profile: string, text: string) =>
      (await pan.start({ agents: [{ profile }], cwd: home, text })).sessions[0]!.id,
    sent: () => world.sent.map((message) => message.text),
    async [Symbol.asyncDispose]() {
      ahp.dispose();
      await down();
      await pan.dispose();
    },
  };
}
