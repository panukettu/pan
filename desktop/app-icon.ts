import { dlopen, FFIType, type Library } from "bun:ffi";
import { existsSync } from "node:fs";
import path from "node:path";

import { appIcons, type AppIcon } from "./bridge.ts";
import { nativeLibrary, resources } from "./native.ts";

const symbols = { pan_set_app_icon: { args: [FFIType.cstring], returns: FFIType.void } };
let lib: Library<typeof symbols> | undefined;

function iconFile(home: string) {
  return path.join(home, "desktop", "app-icon");
}

function known(value: unknown) {
  return appIcons.find(({ id }) => id === value)?.id;
}

export async function readAppIcon(home: string) {
  const file = Bun.file(iconFile(home));
  if (!(await file.exists())) {
    return "primary";
  }
  const saved = await file.text();
  return known(saved.trim()) ?? "primary";
}

export async function saveAppIcon(home: string, icon: AppIcon) {
  if (!known(icon)) {
    throw new Error(`unknown app icon: ${icon}`);
  }
  await Bun.write(iconFile(home), icon);
  return icon;
}

/** Sets the running app's Dock icon; primary restores the bundle icon. */
export function applyAppIcon(icon: AppIcon) {
  if (process.platform !== "darwin" || !existsSync(nativeLibrary)) {
    return;
  }
  lib ??= dlopen(nativeLibrary, symbols);
  const image = icon === "primary" ? "" : path.join(resources, `app/views/desk/icons/${icon}.png`);
  lib.symbols.pan_set_app_icon(Buffer.from(`${image}\0`));
}
