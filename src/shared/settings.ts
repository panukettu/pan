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
  label: string;
  choices: (panel: HostPanel) => readonly HostSettings[K][];
  about?: string;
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
    about: "/arena: compare anonymous answers",
  },
  {
    key: "experimental.mascotReactions",
    label: "Mascot reactions",
    about: "test, build, merge and streak reactions",
  },
  {
    key: "experimental.swarmMap",
    label: "Swarm map",
    about: "/swarm: live worker graph",
  },
] as const;

/** Client settings the desktop and the TUI both offer. */
export const CLIENT_LABELS = {
  listRefreshMs: "session refresh",
  assistantBorder: "provider border on replies",
  agentOutput: "agent output mode",
  midTurn: "message during a turn",
} as const;

interface NamedSetting {
  key: keyof Settings;
  label: string;
}

/** The label outside its section: a role's settings say whose they are. */
export function settingName({ key, label }: NamedSetting) {
  const [section] = key.split(".");
  return section === "panchestrator" || section === "handyman" ? `${section} ${label}` : label;
}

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
      label: "profile",
      choices: ({ profiles }: HostPanel) => profiles,
      ...(role === "handyman" ? { about: "curate, enhance, handoff summaries" } : {}),
    },
    {
      key: model,
      label: "model",
      choices: (panel: HostPanel) =>
        named(
          profileModels(panel, role).map((m) => m.name),
          panel.values[model],
        ),
    },
    {
      key: effort,
      label: "effort",
      choices: (panel: HostPanel) =>
        named(modelEfforts(panel, role, panel.values[model]), panel.values[effort]),
    },
  ];
}

/** The host's defaults: it applies them as it runs. */
export const HOST_ROWS: HostRow[] = [
  {
    key: "worktree",
    label: "new worktrees",
    choices: () => WORKTREE_MODES,
    about: "one per session",
  },
  {
    key: "worktreeCleanup.release",
    label: "delete clean worktrees on release",
    choices: () => [false, true],
  },
  {
    key: "worktreeCleanup.archive",
    label: "release and delete clean worktrees on archive",
    choices: () => [false, true],
  },
  { key: "permissions", label: "default permissions", choices: () => PERMISSION_MODES },
  { key: "askProfile", label: "ask profile", choices: ({ profiles }) => profiles },
  {
    key: "handoffChars",
    label: "handoff characters",
    choices: ({ values }) => counts(TRANSCRIPT_CHARS, values.handoffChars),
    about: "transcript limit",
  },
  {
    key: "consultChars",
    label: "consult characters",
    choices: ({ values }) => counts(TRANSCRIPT_CHARS, values.consultChars),
    about: "transcript limit",
  },
  {
    key: "compactAt",
    label: "auto-compact at",
    choices: ({ values }) => [null, ...counts(COMPACT_PERCENTS, values.compactAt ?? 10)],
    about: "context used, at turn end",
  },
  { key: "img.provider", label: "image provider", choices: () => IMG_PROVIDERS },
  {
    key: "img.aspectRatio",
    label: "image aspect ratio",
    choices: ({ values }) => named([...IMG_ASPECT_RATIOS], values["img.aspectRatio"]),
  },
  {
    key: "web.provider",
    label: "web search provider",
    choices: () => WEB_PROVIDERS,
    about: "web_search and web_reader",
  },
  ...modelRows("panchestrator"),
  {
    key: "panchestrator.permissions",
    label: "permissions",
    choices: () => [null, ...PERMISSION_MODES],
    about: "default: inherit",
  },
  {
    key: "panchestrator.maxAgents",
    label: "max agents",
    choices: ({ values }) => counts(MAX_AGENTS, values["panchestrator.maxAgents"]),
  },
  {
    key: "panchestrator.worktree",
    label: "worker worktrees",
    choices: () => WORKTREE_MODES,
    about: "none: shared folder",
  },
  ...modelRows("handyman"),
  {
    key: "categorizationLevel",
    label: "categorization level",
    choices: () => CATEGORIZATION_LEVELS,
    about: "curate",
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
