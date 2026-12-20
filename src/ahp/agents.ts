import { homedir } from "node:os";
import { pathToFileURL } from "node:url";

import type {
  AgentInfo,
  SessionModelInfo,
  SessionConfigState,
  ModelSelection,
} from "@microsoft/agent-host-protocol";

import type { Config, ModelCatalogMap, SessionModel, PermissionMode } from "../types.ts";

export const HOME = pathToFileURL(homedir()).href;
export const COORDINATOR = "panchestrator";

function modelInfo(provider: string, model: SessionModel): SessionModelInfo {
  const { name: id, label: name, efforts } = model;
  const base = { provider, id, name, supportsVision: true };
  if (!efforts.length) {
    return base;
  }
  return {
    ...base,
    configSchema: {
      type: "object",
      properties: {
        reasoningEffort: { type: "string", title: "Reasoning effort", enum: efforts },
      },
    },
  };
}

function models(provider: string, profile: string, catalog: ModelCatalogMap) {
  const offered = catalog[profile] ?? [];
  return offered.length
    ? offered.map((m) => modelInfo(provider, m))
    : [{ id: "default", provider, name: "Default", supportsVision: true }];
}

export function providers(config: Config) {
  const used = new Set([COORDINATOR]);
  const ids = new Map<string, string>();
  for (const { id } of config.profiles) {
    const base = id.replaceAll("-", "_");
    let provider = base;
    let suffix = 1;
    while (used.has(provider)) {
      suffix += 1;
      provider = `${base}_${suffix}`;
    }
    used.add(provider);
    ids.set(id, provider);
  }
  return ids;
}

export function agents(
  config: Config,
  ids: Map<string, string>,
  catalog: ModelCatalogMap,
): AgentInfo[] {
  const profiles: AgentInfo[] = Array.from(ids, ([profile, provider]) => ({
    provider,
    displayName: profile,
    description: `Pan profile ${profile}`,
    protectedResources: [],
    models: models(provider, profile, catalog),
  }));
  if (!config.bridge) {
    return profiles;
  }
  profiles.push({
    provider: COORDINATOR,
    displayName: "Panchestrator",
    description: "Pan multi-agent coordinator",
    protectedResources: [],
    models: models(COORDINATOR, config.panchestrator.profile, catalog),
  });
  return profiles;
}

export function selection(model?: ModelSelection) {
  const effort = model?.config?.["reasoningEffort"];
  return {
    ...(model && model.id !== "default" ? { model: model.id } : {}),
    ...(typeof effort === "string" ? { effort } : {}),
  };
}

export function defaultPermissions(config: Config, provider: string) {
  return provider === COORDINATOR
    ? (config.panchestrator.permissions ?? config.permissions)
    : config.permissions;
}

export function sessionMode(permissions: PermissionMode) {
  return permissions === "full" ? "autopilot" : "interactive";
}

export function sessionConfig(
  provider: string,
  permissions: PermissionMode,
  config?: Record<string, unknown>,
): SessionConfigState {
  const mode = sessionMode(permissions);
  return {
    schema: {
      type: "object",
      properties: {
        mode: {
          type: "string",
          title: "Mode",
          enum:
            provider === COORDINATOR
              ? ["interactive", "autopilot"]
              : ["interactive", "plan", "autopilot"],
          sessionMutable: true,
        },
      },
    },
    values: { mode, ...config },
  };
}

export function permissions(
  mode: unknown,
  fallback: PermissionMode,
  current?: PermissionMode | null,
): PermissionMode {
  if (mode === "autopilot") {
    return "full";
  }
  if (current && current !== "full") {
    return current;
  }
  return fallback === "full" ? "auto" : fallback;
}
