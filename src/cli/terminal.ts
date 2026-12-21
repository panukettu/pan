import path from "node:path";

import { loadConfig } from "../core/config.ts";
import { saveConfig } from "../native/preferences.ts";
import { connectRemote } from "../native/remote.ts";
import { TUI_VERSION } from "../shared/version.ts";
import type { TuiInit, TuiStore } from "../tui/state.ts";
import type { Config, ConfigPatch, PanClient } from "../types.ts";
import { ensureHost, SELF } from "./daemon.ts";

const launcher = Bun.main.startsWith("/$bunfs/")
  ? [path.join(path.dirname(process.execPath), "pan")]
  : SELF;

function laptopPatch({
  composerStyle,
  panLocation,
  listRefreshMs,
  filter,
  assistantBorder,
}: ConfigPatch): ConfigPatch {
  return {
    ...(composerStyle === undefined ? {} : { composerStyle }),
    ...(panLocation === undefined ? {} : { panLocation }),
    ...(listRefreshMs === undefined ? {} : { listRefreshMs }),
    ...(filter === undefined ? {} : { filter }),
    ...(assistantBorder === undefined ? {} : { assistantBorder }),
  };
}

async function remoteHostInfo(client: PanClient, alias: string) {
  try {
    return await client.hostInfo();
  } catch {
    throw new Error(`${alias}: could not read remote pan host information`);
  }
}

function tuiPreferences(config: Config) {
  const { listRefreshMs, filter = "", composerStyle, panLocation, sessionBackgrounds } = config;
  const { assistantBorder } = config;
  return { listRefreshMs, filter, composerStyle, panLocation, sessionBackgrounds, assistantBorder };
}

async function remoteTui(host: string, config: Config) {
  const { runTui } = await import("../tui/app.ts");
  const client = await connectRemote(host);
  try {
    const { homeDir, username, permissions, panchestrator } = await remoteHostInfo(client, host);
    const init: TuiInit = {
      remote: { alias: host, homeDir, username },
      cwd: homeDir,
      permissions,
      panchestrator,
      ...tuiPreferences(config),
      saveConfig: async (patch) => saveConfig(config.home, laptopPatch(patch)),
      store: { categorized: false, categories: {}, categoryColors: {} },
      saveStore: async () => Promise.resolve(),
    };
    await runTui(client, init, launcher);
  } finally {
    client.close();
  }
}

export async function runTerminal(host?: string) {
  const config = await loadConfig();
  if (host) {
    return remoteTui(host, config);
  }
  const { runTui } = await import("../tui/app.ts");
  const { loadTuiStore, saveTuiStore } = await import("../tui/persist.ts");
  const client = await ensureHost(config, { launcher });
  try {
    const { permissions, home, panchestrator } = config;
    const save = async (patch: ConfigPatch) => saveConfig(home, patch);
    const init = {
      cwd: process.cwd(),
      permissions,
      panchestrator,
      ...tuiPreferences(config),
      saveConfig: save,
      store: await loadTuiStore(home),
      saveStore: async (store: TuiStore) => saveTuiStore(home, store),
    };
    await runTui(client, init, launcher);
  } finally {
    client.close();
  }
}

const USAGE = "usage: pan-tui [--host ALIAS]";

async function singleArgument(flag: string) {
  if (flag === "--version" || flag === "-v") {
    process.stdout.write(`pan-tui ${TUI_VERSION}\n`);
    return;
  }
  if (flag === "--help" || flag === "-h") {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  const prefix = "--host=";
  if (flag.startsWith(prefix) && flag.length > prefix.length) {
    return runTerminal(flag.slice(prefix.length));
  }
  throw new Error(USAGE);
}

async function main(args: string[]) {
  const [flag, alias] = args;
  if (!args.length || (args.length === 2 && flag === "--host" && alias)) {
    return runTerminal(alias);
  }
  if (args.length === 1 && flag) {
    return singleArgument(flag);
  }
  throw new Error(USAGE);
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`pan-tui: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
