import type { HostSettings, PanchestratorConfig } from "../types.ts";

/** The panchestrator config with the `/settings` values in; a null model or effort leaves it to the default. */
export function panchestratorWith(
  base: PanchestratorConfig,
  settings: HostSettings,
): PanchestratorConfig {
  const { permissions, allowedProfiles } = base;
  const model = settings["panchestrator.model"];
  const effort = settings["panchestrator.effort"];
  return {
    profile: settings["panchestrator.profile"],
    maxAgents: settings["panchestrator.maxAgents"],
    worktree: settings["panchestrator.worktree"],
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(permissions ? { permissions } : {}),
    ...(allowedProfiles ? { allowedProfiles } : {}),
  };
}
