import type { HostSettings, ModelCatalogMap, SessionModel } from "../types.ts";
import { IMG_PROVIDERS, PERMISSION_MODES, WORKTREE_CLEANUPS, WORKTREE_MODES } from "./modes.ts";

export interface HostPanel {
  values: HostSettings;
  profiles: string[];
  models: ModelCatalogMap;
}

interface HostSetting<K extends keyof HostSettings> {
  key: K;
  choices: (panel: HostPanel) => readonly HostSettings[K][];
  about: string;
}

export type HostRow = { [K in keyof HostSettings]: HostSetting<K> }[keyof HostSettings];

const DEFAULT = "default";
export const LIST_REFRESHES = [0, 5000, 10_000, 30_000, 60_000];
const TRANSCRIPT_CHARS = [24_000, 48_000, 96_000, 192_000, 384_000];
const MAX_AGENTS = [1, 2, 3, 4, 6, 8];

/** The counts, `value` among them. */
export function counts(list: number[], value: number) {
  return [...new Set([...list, value])].toSorted((a, b) => a - b);
}

/** null (the default), then `names`, `value` among them; a name "default" would read as null, so it's left out. */
function named(names: string[], value: string | null) {
  return [...new Set([null, ...names.filter((n) => n !== DEFAULT), value])];
}

function orchestratorModels({ models, values }: HostPanel) {
  return models[values["panchestrator.profile"]] ?? [];
}

/** The efforts the panchestrator's model takes; with the default model, those any of the profile's models take. */
function orchestratorEfforts(panel: HostPanel, model: string | null) {
  const models = orchestratorModels(panel);
  const picked = models.filter((m) => m.name === model || m.id === model);
  return [...new Set((model === null ? models : picked).flatMap((m: SessionModel) => m.efforts))];
}

/** The host's defaults: it applies them as it runs. */
export const HOST_ROWS: HostRow[] = [
  {
    key: "worktree",
    choices: () => WORKTREE_MODES,
    about: "new sessions run in the folder (none) or each in a worktree",
  },
  {
    key: "worktreeCleanup",
    choices: () => WORKTREE_CLEANUPS,
    about: "release keeps a session's worktree, or deletes it when clean",
  },
  { key: "permissions", choices: () => PERMISSION_MODES, about: "the mode new sessions start in" },
  { key: "askProfile", choices: ({ profiles }) => profiles, about: "/ask's profile unless named" },
  {
    key: "handoffChars",
    choices: ({ values }) => counts(TRANSCRIPT_CHARS, values.handoffChars),
    about: "the transcript a handoff carries, in characters",
  },
  {
    key: "consultChars",
    choices: ({ values }) => counts(TRANSCRIPT_CHARS, values.consultChars),
    about: "the transcript a consult carries, in characters",
  },
  { key: "img.provider", choices: () => IMG_PROVIDERS, about: "what /img generates with" },
  {
    key: "panchestrator.profile",
    choices: ({ profiles }) => profiles,
    about: "the profile opt+p launches; its model and effort go back to the default",
  },
  {
    key: "panchestrator.model",
    choices: (panel) =>
      named(
        orchestratorModels(panel).map((m) => m.name),
        panel.values["panchestrator.model"],
      ),
    about: "the panchestrator's model, from the profile's last-seen models",
  },
  {
    key: "panchestrator.effort",
    choices: (panel) =>
      named(
        orchestratorEfforts(panel, panel.values["panchestrator.model"]),
        panel.values["panchestrator.effort"],
      ),
    about: "the panchestrator's effort, among those its model takes",
  },
  {
    key: "panchestrator.maxAgents",
    choices: ({ values }) => counts(MAX_AGENTS, values["panchestrator.maxAgents"]),
    about: "the workers a panchestrator may run",
  },
  {
    key: "panchestrator.worktree",
    choices: () => WORKTREE_MODES,
    about: "a panchestrator's workers share the folder, or each get a worktree",
  },
];

/** A new panchestrator profile resets its model and effort; a new model drops an effort it doesn't take. */
export function orchestratorFollow(
  panel: HostPanel,
  patch: Partial<HostSettings>,
): Partial<HostSettings> {
  if (patch["panchestrator.profile"] !== undefined) {
    return { "panchestrator.model": null, "panchestrator.effort": null };
  }
  const model = patch["panchestrator.model"];
  const effort = panel.values["panchestrator.effort"];
  if (model === undefined || effort === null) {
    return {};
  }
  return orchestratorEfforts(panel, model).includes(effort) ? {} : { "panchestrator.effort": null };
}
