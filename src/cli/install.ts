import { homedir } from "node:os";
import path from "node:path";

import installer from "../../install.sh" with { type: "text" };
import { type Component, HOST_PROTOCOL, VERSION } from "../shared/version.ts";
import { lockLaunch } from "./daemon.ts";

const INSTALL_WAIT_MS = 300_000;
const compiled = Bun.main.startsWith("/$bunfs/");
const bin = path.dirname(process.execPath);
type Mode = `--${Component}-only` | "--update" | "--ensure-desktop";

export async function install(mode: Mode) {
  const caches = process.platform === "darwin" ? "Library/Caches" : ".cache";
  const lock = lockLaunch(path.join(homedir(), caches, "dev.pk.pan"), INSTALL_WAIT_MS);
  try {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PAN_VERSION: mode.startsWith("--ensure-")
        ? "latest"
        : (process.env["PAN_VERSION"] ?? "latest"),
      PAN_LOCAL_PROTOCOL:
        mode === "--ensure-desktop" && !process.env["PAN_DESKTOP_HOST"]
          ? String(HOST_PROTOCOL)
          : "",
      PAN_CURRENT_CORE: VERSION,
    };
    if (compiled) {
      env["PAN_INSTALL_DIR"] = bin;
    }
    const script = Bun.spawn(["/bin/bash", "-c", installer, "install.sh", mode], {
      env,
      stdio: ["ignore", "inherit", "inherit"],
    });
    if ((await script.exited) !== 0) {
      throw new Error(`pan installation failed (${mode})`);
    }
  } finally {
    lock.close();
  }
}

export async function update(target?: Component) {
  if (!compiled) {
    throw new Error("run update from the installed pan executable");
  }
  await install(target ? `--${target}-only` : "--update");
}
