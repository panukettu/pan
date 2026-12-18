import { homedir } from "node:os";
import path from "node:path";

import installer from "../../install.sh" with { type: "text" };
import { VERSION } from "../shared/version.ts";
import type { Config } from "../types.ts";
import { ensureHost, lockLaunch } from "./daemon.ts";

const INSTALL_WAIT_MS = 300_000;

async function installDesktop() {
  const lock = lockLaunch(path.join(homedir(), "Library/Caches/dev.pk.pan"), INSTALL_WAIT_MS);
  try {
    const script = Bun.spawn(["/bin/bash", "-c", installer, "pan-desktop.sh", "--desktop-only"], {
      env: { ...process.env, PAN_VERSION: `v${VERSION}` },
      stdio: ["ignore", "inherit", "inherit"],
    });
    if ((await script.exited) !== 0) {
      throw new Error(`could not install pan desktop v${VERSION}`);
    }
  } finally {
    lock.close();
  }
}

export async function launchDesktop(config: Config) {
  if (process.platform !== "darwin" || process.arch !== "arm64") {
    throw new Error("pan desktop requires an Apple Silicon Mac");
  }
  await installDesktop();
  const remote = process.env["PAN_DESKTOP_HOST"] ?? "";
  if (!remote) {
    const host = await ensureHost(config);
    host.close();
  }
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
