import { loadConfig } from "../core/config.ts";
import { clientHome } from "../native/categories.ts";
import { saveConfig } from "../native/preferences.ts";
import { connectRemote } from "../native/remote.ts";
import type { TuiInit } from "../tui/state.ts";
import type { Config, ConfigPatch, PanClient } from "../types.ts";
import { ensureHost, SELF } from "./daemon.ts";

function laptopPatch({
  composerStyle,
  panLocation,
  listRefreshMs,
  filter,
  assistantBorder,
  agentOutput,
  midTurn,
}: ConfigPatch): ConfigPatch {
  return {
    ...(composerStyle === undefined ? {} : { composerStyle }),
    ...(panLocation === undefined ? {} : { panLocation }),
    ...(listRefreshMs === undefined ? {} : { listRefreshMs }),
    ...(filter === undefined ? {} : { filter }),
    ...(agentOutput === undefined ? {} : { agentOutput }),
    ...(midTurn === undefined ? {} : { midTurn }),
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
  return {
    home: config.home,
    agentOutput: config.agentOutput,
    midTurn: config.midTurn,
    listRefreshMs,
    filter,
    composerStyle,
    panLocation,
    sessionBackgrounds,
    assistantBorder,
  };
}

async function remoteTui(host: string, config: Config) {
  const { runTui } = await import("../tui/app.ts");
  const { tuiPersistence } = await import("../tui/persist.ts");
  const home = clientHome(config.home, host);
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
      ...(await tuiPersistence(home)),
    };
    await runTui(client, init, SELF);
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
  const { tuiPersistence } = await import("../tui/persist.ts");
  const client = await ensureHost(config);
  try {
    const { permissions, home, panchestrator } = config;
    const save = async (patch: ConfigPatch) => saveConfig(home, patch);
    const init = {
      cwd: process.cwd(),
      permissions,
      panchestrator,
      ...tuiPreferences(config),
      saveConfig: save,
      ...(await tuiPersistence(home)),
    };
    await runTui(client, init, SELF);
  } finally {
    client.close();
  }
}
