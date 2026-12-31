import type {
  ExperimentalConfig,
  ExperimentalSettings,
  GeneralSettings,
  HostSettings,
  ModelCatalogMap,
  Settings,
} from "../types.ts";
import {
  CATEGORIZATION_LEVELS,
  IMG_ASPECT_RATIOS,
  IMG_PROVIDERS,
  PERMISSION_MODES,
  WEB_PROVIDERS,
  WORKTREE_MODES,
} from "./modes.ts";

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

export type HostRow = { [K in keyof GeneralSettings]: HostSetting<K> }[keyof GeneralSettings];

export const EXPERIMENTAL_DEFAULTS: ExperimentalConfig = {
  arena: false,
  mascotReactions: false,
  swarmMap: false,
};

export function experimentalSettings(values: ExperimentalConfig): ExperimentalSettings {
  return {
    "experimental.arena": values.arena,
    "experimental.mascotReactions": values.mascotReactions,
    "experimental.swarmMap": values.swarmMap,
  };
}

export function experimentalConfig(settings: ExperimentalSettings): ExperimentalConfig {
  return {
    arena: settings["experimental.arena"] ?? false,
    mascotReactions: settings["experimental.mascotReactions"] ?? false,
    swarmMap: settings["experimental.swarmMap"] ?? false,
  };
}

export const EXPERIMENTAL_ROWS = [
  {
    key: "experimental.arena",
    label: "Blind Agent Arena",
    about: "/arena compares answers from several profiles without revealing names",
  },
  {
    key: "experimental.mascotReactions",
    label: "Mascot reactions",
    about: "pan reacts to test, build and merge results and long streaks",
  },
  {
    key: "experimental.swarmMap",
    label: "Swarm map",
    about: "live graph of a panchestrator and its workers",
  },
] as const;

const DEFAULT = "default";
const LEVEL_NAMES = ["fewer", "projects", "topics"];

export function settingLabel(key: keyof Settings, value: Settings[keyof Settings]) {
  if (key.startsWith("experimental.")) {
    return value ? "on" : "off";
  }
  if (key === "categorizationLevel") {
    return LEVEL_NAMES[Number(value)] ?? String(value);
  }
  if (key === "compactAt") {
    return value === null ? "off" : `${value}%`;
  }
  return value === null ? DEFAULT : String(value);
}

export const LIST_REFRESHES = [0, 5000, 10_000, 30_000, 60_000];
const TRANSCRIPT_CHARS = [24_000, 48_000, 96_000, 192_000, 384_000];
const COMPACT_PERCENTS = [10, 20, 30, 40, 50, 60, 70, 80, 90];
const MAX_AGENTS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];

/** The counts, `value` among them. */
export function counts(list: number[], value: number) {
  return [...new Set([...list, value])].toSorted((a, b) => a - b);
}

/** null (the default), then `names`, `value` among them; a name "default" would read as null, so it's left out. */
function named(names: string[], value: string | null) {
  return [...new Set([null, ...names.filter((n) => n !== DEFAULT), value])];
}

type Role = "panchestrator" | "handyman";

function profileModels({ models, values }: HostPanel, role: Role) {
  return models[values[`${role}.profile`]] ?? [];
}

function modelEfforts(panel: HostPanel, role: Role, model: string | null) {
  const models = profileModels(panel, role);
  const picked = models.filter((m) => model === null || m.name === model || m.id === model);
  return [...new Set(picked.flatMap((m) => m.efforts))];
}

function modelRows(role: Role): HostRow[] {
  const profile = `${role}.profile` as const;
  const model = `${role}.model` as const;
  const effort = `${role}.effort` as const;
  return [
    {
      key: profile,
      choices: ({ profiles }: HostPanel) => profiles,
      about:
        role === "handyman"
          ? "the profile for curate, enhance and handoff summaries"
          : "the default panchestrator profile",
    },
    {
      key: model,
      choices: (panel: HostPanel) =>
        named(
          profileModels(panel, role).map((m) => m.name),
          panel.values[model],
        ),
      about: "the model from the profile's last-seen models",
    },
    {
      key: effort,
      choices: (panel: HostPanel) =>
        named(modelEfforts(panel, role, panel.values[model]), panel.values[effort]),
      about: "the effort, among those the model takes",
    },
  ];
}

/** The host's defaults: it applies them as it runs. */
export const HOST_ROWS: HostRow[] = [
  {
    key: "worktree",
    choices: () => WORKTREE_MODES,
    about: "new sessions run in the folder (none) or each in a worktree",
  },
  {
    key: "worktreeCleanup.release",
    choices: () => [false, true],
    about: "releasing a session deletes its worktree when clean",
  },
  {
    key: "worktreeCleanup.archive",
    choices: () => [false, true],
    about: "archiving a session releases it and deletes its worktree when clean",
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
  {
    key: "compactAt",
    choices: ({ values }) => [null, ...counts(COMPACT_PERCENTS, values.compactAt ?? 10)],
    about: "compact a session when a turn ends with its context this full",
  },
  { key: "img.provider", choices: () => IMG_PROVIDERS, about: "what /img generates with" },
  {
    key: "img.aspectRatio",
    choices: ({ values }) => named([...IMG_ASPECT_RATIOS], values["img.aspectRatio"]),
    about: "default aspect ratio for /img",
  },
  {
    key: "web.provider",
    choices: () => WEB_PROVIDERS,
    about: "primary provider for web_search and web_reader",
  },
  ...modelRows("panchestrator"),
  {
    key: "panchestrator.permissions",
    choices: () => [null, ...PERMISSION_MODES],
    about: "permissions for panchestrator runs (default inherits permissions)",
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
  ...modelRows("handyman"),
  {
    key: "categorizationLevel",
    choices: () => CATEGORIZATION_LEVELS,
    about: "how curate groups sessions",
  },
];

/** A profile change resets its model and effort. A model change drops an incompatible effort. */
export function dependentSettings(
  panel: HostPanel,
  patch: Partial<HostSettings>,
): Partial<HostSettings> {
  const changes: Partial<HostSettings> = {};
  for (const role of ["panchestrator", "handyman"] as const) {
    const model = patch[`${role}.model`];
    const effort = panel.values[`${role}.effort`];
    if (patch[`${role}.profile`] !== undefined) {
      changes[`${role}.model`] = null;
      changes[`${role}.effort`] = null;
    } else if (
      model !== undefined &&
      effort !== null &&
      !modelEfforts(panel, role, model).includes(effort)
    ) {
      changes[`${role}.effort`] = null;
    }
  }
  return changes;
}
