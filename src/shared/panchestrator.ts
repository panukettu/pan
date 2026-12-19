import type { HostSettings, PanchestratorConfig } from "../types.ts";

/** The panchestrator config with the `/settings` values in; a null model, effort or permissions leaves it to the default. */
export function panchestratorWith(
  base: PanchestratorConfig,
  settings: HostSettings,
): PanchestratorConfig {
  const { allowedProfiles } = base;
  const model = settings["panchestrator.model"];
  const effort = settings["panchestrator.effort"];
  const permissions = settings["panchestrator.permissions"];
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
