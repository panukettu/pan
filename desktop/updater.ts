import type { Updater } from "electrobun/main";

import { type Component, DESKTOP_VERSION } from "../src/shared/version.ts";
import { wire } from "../src/shared/wire.ts";

export type UpdateTarget = Component | "all";
export interface ComponentUpdate {
  current: string | null;
  installed?: string | null;
  latest: string | null;
  available: boolean;
  note?: string;
}
export interface UpdateSnapshot {
  desktop: ComponentUpdate & { native: boolean; ready: boolean };
  core: ComponentUpdate & { restartDaemon: boolean };
  tui: ComponentUpdate;
  checkedAt: number | null;
  error?: string;
}
export type NativeUpdater = Pick<
  typeof Updater,
  "getLocalInfo" | "checkForUpdate" | "updateInfo" | "downloadUpdate"
> & { applyUpdate: () => Promise<boolean> };
export interface Exec {
  code: number;
  stdout: string;
  stderr: string;
}
export interface UpdaterDeps {
  native: NativeUpdater;
  fetch: (url: string) => Promise<Response>;
  manifestUrl: string;
  run: (command: string[]) => Promise<Exec>;
  hostVersion: () => Promise<string>;
  desktopVersion: string;
  bin: string;
}
type Manifest = Record<Component, string | null>;
type Local = Pick<UpdateSnapshot, "core" | "tui">;

const MANIFEST_URL = "https://github.com/panukettu/pan/releases/latest/download/versions.json";

function semver(text: string | undefined) {
  return /\d+\.\d+\.\d+/u.exec(text ?? "")?.[0] ?? null;
}

function newer(latest: string | null, current: string | null) {
  if (!latest || !current) {
    return false;
  }
  const base = current.split(".").map(Number);
  const diff = latest
    .split(".")
    .map((part, index) => Number(part) - (base[index] ?? 0))
    .find((delta) => delta !== 0);
  return (diff ?? 0) > 0;
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

async function manifest(deps: UpdaterDeps): Promise<Manifest> {
  const response = await deps.fetch(deps.manifestUrl);
  if (!response.ok) {
    throw new Error(`versions.json ${response.status}`);
  }
  const versions = wire<Partial<Record<Component, string>>>(await response.json());
  return {
    core: semver(versions.core),
    tui: semver(versions.tui),
    desktop: semver(versions.desktop),
  };
}

async function binaryVersion(deps: UpdaterDeps, name: string) {
  try {
    const { code, stdout } = await deps.run([`${deps.bin}/${name}`, "--version"]);
    return code === 0 ? semver(stdout.split("\n")[0]) : null;
  } catch {
    return null;
  }
}

async function hostVersion(deps: UpdaterDeps) {
  try {
    return semver(await deps.hostVersion());
  } catch {
    return null;
  }
}

async function nativeCheck(native: NativeUpdater) {
  const local = await native.getLocalInfo();
  if (local.channel !== "stable" || local.updateAuthority !== "direct") {
    throw new Error(`${local.channel} · ${local.updateAuthority ?? "none"}`);
  }
  const info = await native.checkForUpdate();
  if (info.error) {
    throw new Error(info.error);
  }
  return info;
}

async function desktop(deps: UpdaterDeps, latest: string | null) {
  const current = deps.desktopVersion;
  try {
    const info = await nativeCheck(deps.native);
    const version = semver(info.version) ?? latest;
    return {
      current,
      latest: version,
      available: info.updateAvailable,
      native: true,
      ready: info.updateReady,
    };
  } catch (error) {
    const available = newer(latest, current);
    return { current, latest, available, native: false, ready: false, note: message(error) };
  }
}

async function local(deps: UpdaterDeps, versions: Manifest | null): Promise<Local> {
  const [current, installed, tui] = await Promise.all([
    hostVersion(deps),
    binaryVersion(deps, "pan"),
    binaryVersion(deps, "pan-tui"),
  ]);
  const core = versions?.core ?? null;
  const latestTui = versions?.tui ?? null;
  return {
    core: {
      current,
      installed,
      latest: core,
      available: newer(core, installed ?? current),
      restartDaemon: newer(installed, current),
    },
    tui: { current: tui, latest: latestTui, available: newer(latestTui, tui) },
  };
}

async function check(deps: UpdaterDeps): Promise<UpdateSnapshot> {
  let versions: Manifest | null = null;
  let error: string | undefined;
  try {
    versions = await manifest(deps);
  } catch (error_) {
    error = message(error_);
  }
  const [app, components] = await Promise.all([
    desktop(deps, versions?.desktop ?? null),
    local(deps, versions),
  ]);
  return { desktop: app, ...components, checkedAt: Date.now(), ...(error ? { error } : {}) };
}

async function updateComponent(deps: UpdaterDeps, target: "core" | "tui") {
  const { code, stderr } = await deps.run([`${deps.bin}/pan`, "update", target]);
  if (code !== 0) {
    throw new Error(stderr.trim() || `pan update ${target} exited ${code}`);
  }
}

async function updateDesktop(native: NativeUpdater, snapshot: UpdateSnapshot) {
  if (!snapshot.desktop.native) {
    throw new Error("native updater requires installed pan.app");
  }
  if (!snapshot.desktop.ready) {
    await native.downloadUpdate();
  }
  throwUpdateError(native);
  const draining = await native.applyUpdate();
  if (!draining) {
    throwUpdateError(native);
  }
  return draining;
}

function throwUpdateError(native: NativeUpdater) {
  const { error } = native.updateInfo();
  if (error) {
    throw new Error(error);
  }
}

function targets(target: UpdateTarget, snapshot: UpdateSnapshot): Component[] {
  if (target !== "all") {
    return [target];
  }
  const { core, tui, desktop } = snapshot;
  const order: [Component, boolean][] = [
    ["core", core.available],
    ["tui", tui.available],
    ["desktop", desktop.available && desktop.native],
  ];
  return order.filter(([, available]) => available).map(([name]) => name);
}

function relaunching(snapshot: UpdateSnapshot, names: Component[]): UpdateSnapshot {
  const { core, tui, desktop } = snapshot;
  const coreDone = { installed: core.latest, available: false };
  return {
    ...snapshot,
    desktop: { ...desktop, ready: true },
    core: names.includes("core")
      ? { ...core, ...coreDone, restartDaemon: newer(core.latest, core.current) }
      : core,
    tui: names.includes("tui") ? { ...tui, current: tui.latest, available: false } : tui,
  };
}

async function apply(deps: UpdaterDeps, target: UpdateTarget) {
  const snapshot = await check(deps);
  const names = targets(target, snapshot);
  let draining = false;
  for (const name of names) {
    if (name === "desktop") {
      draining = await updateDesktop(deps.native, snapshot);
    } else {
      await updateComponent(deps, name);
    }
  }
  return draining ? relaunching(snapshot, names) : check(deps);
}

export function createUpdater(deps: UpdaterDeps) {
  return {
    check: async () => check(deps),
    apply: async (target: UpdateTarget) => apply(deps, target),
  };
}

export async function applyThenQuit(apply: () => Promise<unknown>, quit: () => unknown) {
  await Promise.allSettled([apply()]);
  quit();
}

async function exec(command: string[]): Promise<Exec> {
  const child = Bun.spawn(command, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

export function systemDeps(home: string): Omit<UpdaterDeps, "native" | "hostVersion"> {
  return {
    fetch: async (url) => fetch(url),
    manifestUrl: process.env["PAN_MANIFEST_URL"] ?? MANIFEST_URL,
    run: exec,
    desktopVersion: DESKTOP_VERSION,
    bin: process.env["PAN_INSTALL_DIR"] ?? `${home}/bin`,
  };
}
