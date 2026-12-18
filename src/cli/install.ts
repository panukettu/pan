import { homedir } from "node:os";
import path from "node:path";

import installer from "../../install.sh" with { type: "text" };
import { HOST_PROTOCOL, VERSION } from "../shared/version.ts";
import { lockLaunch } from "./daemon.ts";

const INSTALL_WAIT_MS = 300_000;
const compiled = Bun.main.startsWith("/$bunfs/");
const bin = path.dirname(process.execPath);
type Component = "core" | "tui" | "desktop";
type Mode = `--${Component}-only` | "--update" | "--ensure-desktop" | "--ensure-tui";

export async function install(mode: Mode) {
  const lock = lockLaunch(path.join(homedir(), "Library/Caches/dev.pk.pan"), INSTALL_WAIT_MS);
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

export async function launchTui(host?: string) {
  const executable = path.join(bin, "pan-tui");
  if (!Bun.which(executable)) {
    await install("--ensure-tui");
  }
  const args = host ? ["--host", host] : [];
  if (!process.execve) {
    throw new Error("pan-tui requires execve support");
  }
  process.execve(executable, [executable, ...args], process.env);
}
