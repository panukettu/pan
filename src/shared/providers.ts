import type { ProviderStatus } from "../types.ts";

export function versionLabel({ installed, version }: ProviderStatus) {
  return installed ? (version ?? "version unknown") : "not installed";
}

export function versionChange(before: string | null, after: string | null) {
  if (!before || !after) {
    return "update finished";
  }
  return before === after ? "version unchanged" : `${before} → ${after}`;
}
