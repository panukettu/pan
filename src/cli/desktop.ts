import { homedir } from "node:os";
import path from "node:path";

import type { Config } from "../types.ts";
import { ensureHost, liveDaemon } from "./daemon.ts";
import { install } from "./install.ts";

export async function launchDesktop(config: Config) {
  if (process.platform !== "darwin" || process.arch !== "arm64") {
    throw new Error("pan desktop requires an Apple Silicon Mac");
  }
  const remote = process.env["PAN_DESKTOP_HOST"] ?? "";
  if (!remote && (await liveDaemon(config.home))) {
    const existing = await ensureHost(config);
    existing.close();
  }
  await install("--ensure-desktop");
  if (!remote) {
    const host = await ensureHost(config);
    host.close();
  }
  await openDesktop(config, remote);
}

async function openDesktop(config: Config, remote: string) {
  const app = path.join(homedir(), "Applications/pan.app");
  const args = [
    "open",
    "-n",
    "--env",
    `PAN_HOME=${path.resolve(config.home)}`,
    "--env",
    `PAN_PROJECT=${process.cwd()}`,
    "--env",
    `PAN_DESKTOP_HOST=${remote}`,
    app,
  ];
  const child = Bun.spawn(args, { stdio: ["ignore", "inherit", "inherit"] });
  if ((await child.exited) !== 0) {
    throw new Error(`could not open ${app}`);
  }
}
