import type {
  AgentOutput,
  ComposerStyle,
  Delivery,
  HandoffWorkers,
  ImgProvider,
  PanLocation,
  PermissionMode,
  ProviderId,
  StartAgent,
  WebProvider,
  WorktreeCleanup,
  WorktreeMode,
} from "../types.ts";

const PROVIDERS: readonly ProviderId[] = ["claude", "codex", "agy"];
export const CATEGORIZATION_LEVELS = [0, 1, 2] as const;
export const IMG_PROVIDERS: readonly ImgProvider[] = ["openrouter", "agy"];
export const WEB_PROVIDERS: readonly WebProvider[] = ["exa", "zai"];
export const IMG_ASPECT_RATIOS = ["1:1", "3:2", "2:3", "4:3", "3:4", "16:9", "9:16"] as const;
export const PERMISSION_MODES: readonly PermissionMode[] = ["ask", "auto", "full"];
export const HANDOFF_WORKERS: readonly HandoffWorkers[] = ["none", "same-profile", "all"];
export const DELIVERIES: readonly Delivery[] = ["queue", "steer"];
export const AGENT_OUTPUTS: readonly AgentOutput[] = ["default", "compact", "task-list"];
export const COMPOSER_STYLES: readonly ComposerStyle[] = [
  "classic",
  "docked",
  "docked-chips",
  "docked-tinted",
  "docked-borders",
  "chips-border",
  "chips-toolbar",
  "chips-soft",
];
export const PAN_LOCATIONS: readonly PanLocation[] = ["left", "right"];
export const WORKTREE_MODES: readonly WorktreeMode[] = ["none", "worktree"];
export const WORKTREE_CLEANUPS: readonly WorktreeCleanup[] = ["keep", "delete"];

export function agentOutputMode(value: string | null) {
  return AGENT_OUTPUTS.find((mode) => mode === value);
}

export function isProvider(value: string): value is ProviderId {
  return PROVIDERS.some((p) => p === value);
}

export function isImgProvider(value: string): value is ImgProvider {
  return IMG_PROVIDERS.some((p) => p === value);
}

export function isWebProvider(value: string): value is WebProvider {
  return WEB_PROVIDERS.some((p) => p === value);
}

export function isPermissionMode(value: string): value is PermissionMode {
  return PERMISSION_MODES.some((m) => m === value);
}

export function isWorktreeMode(value: string): value is WorktreeMode {
  return WORKTREE_MODES.some((m) => m === value);
}

export function isHandoffWorkers(value: string): value is HandoffWorkers {
  return HANDOFF_WORKERS.some((w) => w === value);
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

/** Each agent once, `all` expanded to the three agents, each taking the model and effort it was given with. */
export function expandAgents(agents: StartAgent[]) {
  const expanded = agents.flatMap((a) =>
    expandAll([a.profile]).map((profile) => ({ ...a, profile })),
  );
  return expanded.filter((a, i) => expanded.findIndex((b) => b.profile === a.profile) === i);
}

/** An agent written `profile[/model][@effort]`, e.g. `codex/gpt-6.2-astra@high`. */
export function parseAgent(text: string): StartAgent {
  const at = text.lastIndexOf("@");
  const head = at === -1 ? text : text.slice(0, at);
  const slash = head.indexOf("/");
  return {
    profile: slash === -1 ? head : head.slice(0, slash),
    ...(slash === -1 ? {} : { model: head.slice(slash + 1) }),
    ...(at === -1 ? {} : { effort: text.slice(at + 1) }),
  };
}
