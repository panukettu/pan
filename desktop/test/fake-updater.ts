import type { Component } from "../../src/shared/version.ts";
import { createUpdater, type Exec, type NativeUpdater } from "../updater.ts";

export interface UpdateWorld {
  latest: Record<Component, string>;
  installed: { core: string; desktop: string };
  host: string;
  native: "stable" | "dev" | "missing";
  ready: boolean;
  fail: string;
  apply: "relaunch" | "drain" | "failed";
  log: string[];
}

const BIN = "/opt/pan/bin";

export function updateWorld(changes: Partial<UpdateWorld> = {}): UpdateWorld {
  return {
    latest: { core: "0.24.0", desktop: "0.24.0" },
    installed: { core: "0.23.0", desktop: "0.23.0" },
    host: "0.23.0",
    native: "stable",
    ready: false,
    fail: "",
    apply: "relaunch",
    log: [],
    ...changes,
  };
}

function nativeInfo(world: UpdateWorld) {
  return {
    version: world.latest.desktop,
    hash: "",
    updateAvailable: world.latest.desktop !== world.installed.desktop,
    updateReady: world.ready,
    error: world.apply === "failed" && world.log.includes("apply") ? "apply failed" : "",
  };
}

function fakeNative(world: UpdateWorld): NativeUpdater {
  return {
    getLocalInfo: async () => {
      if (world.native === "missing") {
        throw new Error("The native core updater is unavailable or could not be configured");
      }
      return {
        version: world.installed.desktop,
        hash: "",
        baseUrl: "",
        channel: world.native,
        name: "pan",
        identifier: "dev.pk.pan",
        updateAuthority: "direct",
      };
    },
    checkForUpdate: async () => nativeInfo(world),
    updateInfo: () => nativeInfo(world),
    downloadUpdate: async () => {
      world.log.push("download");
      world.ready = true;
    },
    applyUpdate: async () => {
      world.log.push("apply");
      if (world.apply !== "failed") {
        world.installed.desktop = world.latest.desktop;
      }
      return world.apply === "drain";
    },
  };
}

function exec(code: number, stdout: string, stderr = ""): Exec {
  return { code, stdout, stderr };
}

function fakeRun(world: UpdateWorld) {
  return async ([file = "", arg, target]: string[]) => {
    if (arg === "--version") {
      return exec(0, `${file.slice(BIN.length + 1)} ${world.installed.core}\n`);
    }
    if (arg === "update" && target === "core") {
      world.log.push("update core");
      if (world.fail === "core") {
        return exec(1, "", "core download failed\n");
      }
      world.installed.core = world.latest.core;
      return exec(0, "");
    }
    return exec(2, "", "unexpected command");
  };
}

export function fakeUpdater(world: UpdateWorld, hostVersion = async () => world.host) {
  return createUpdater({
    native: fakeNative(world),
    fetch: async () =>
      Response.json({
        core: `v${world.latest.core}`,
        desktop: `v${world.latest.desktop}-desktop`,
      }),
    manifestUrl: "https://updates.test/versions.json",
    run: fakeRun(world),
    hostVersion,
    desktopVersion: world.installed.desktop,
    bin: BIN,
  });
}
