import type { ImgProvider, PermissionMode, ProviderId } from "../types.ts";

const PROVIDERS: readonly ProviderId[] = ["claude", "codex", "agy"];
const IMG_PROVIDERS: readonly ImgProvider[] = ["openrouter", "agy"];
const PERMISSION_MODES: readonly PermissionMode[] = ["ask", "auto", "full"];

export function isProvider(value: string): value is ProviderId {
  return PROVIDERS.some((p) => p === value);
}

export function isImgProvider(value: string): value is ImgProvider {
  return IMG_PROVIDERS.some((p) => p === value);
}

export function isPermissionMode(value: string): value is PermissionMode {
  return PERMISSION_MODES.some((m) => m === value);
}

/** The mode after `mode`, around: ask, auto, full, ask. */
export function nextPermissionMode(mode: PermissionMode): PermissionMode {
  const at = PERMISSION_MODES.indexOf(mode);
  return PERMISSION_MODES[(at + 1) % PERMISSION_MODES.length] ?? mode;
}

/** `all` in a profile list stands for the three agents. */
export function expandAll(profiles: string[]) {
  return [...new Set(profiles.flatMap((p): string[] => (p === "all" ? [...PROVIDERS] : [p])))];
}
