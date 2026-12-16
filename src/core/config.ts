import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import nodePath from "node:path";

import { isEnvRef } from "../shared/env.ts";
import {
  COMPOSER_STYLES,
  IMG_PROVIDERS,
  PAN_LOCATIONS,
  PERMISSION_MODES,
  WORKTREE_CLEANUPS,
  WORKTREE_MODES,
} from "../shared/modes.ts";
import { panchestratorWith } from "../shared/panchestrator.ts";
import type {
  Config,
  ConfigPatch,
  HandymanConfig,
  HostSettings,
  ImgConfig,
  InstructionsConfig,
  ImgProvider,
  PanchestratorConfig,
  Profile,
  Settings,
} from "../types.ts";

/** The keys whose value is an object of its own, filled in key by key. */
type Nested = "home" | "profiles" | "img" | "panchestrator" | "handyman" | "instructions";

type ConfigFile = Partial<Omit<Config, "home" | "profiles">> & { profiles?: Profile[] };

const BUILTIN_PROFILES: Profile[] = [
  { id: "claude", provider: "claude" },
  { id: "codex", provider: "codex" },
  { id: "agy", provider: "agy" },
];

const KEYED_PROFILES: { key: string; profile: Profile }[] = [
  {
    key: "ZAI_API_KEY",
    profile: {
      id: "zai",
      provider: "claude",
      env: {
        ANTHROPIC_BASE_URL: "https://api.z.ai/api/anthropic",
        ANTHROPIC_AUTH_TOKEN: "$ZAI_API_KEY",
        ANTHROPIC_API_KEY: "",
        ANTHROPIC_DEFAULT_OPUS_MODEL: "glm-5.4[1m]",
        ANTHROPIC_DEFAULT_SONNET_MODEL: "glm-5.4[1m]",
        ANTHROPIC_DEFAULT_HAIKU_MODEL: "glm-5.3-flash[1m]",
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: "1000000",
        CLAUDE_CODE_MAX_CONTEXT_TOKENS: "1000000",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        DISABLE_TELEMETRY: "1",
        CLAUDE_CODE_SIMPLE_SYSTEM_PROMPT: "0",
        API_TIMEOUT_MS: "3000000",
      },
    },
  },
  {
    key: "OPENROUTER_API_KEY",
    profile: {
      id: "openrouter",
      provider: "claude",
      env: {
        ANTHROPIC_BASE_URL: "https://openrouter.ai/api",
        ANTHROPIC_AUTH_TOKEN: "$OPENROUTER_API_KEY",
        ANTHROPIC_API_KEY: "",
      },
    },
  },
];

/** Inherited vars that would point an isolated (keyed) claude profile back at the user's own account. */
const SCRUBBED_PREFIXES = ["ANTHROPIC_", "CLAUDE_CODE_USE_", "CLAUDE_CODE_OAUTH_"];

export function panHome() {
  return process.env["PAN_HOME"] ?? nodePath.join(homedir(), ".pan");
}

export function expandHome(path: string) {
  if (path === "~" || path.startsWith("~/")) {
    return nodePath.join(homedir(), path.slice(1));
  }
  return path;
}

export function expandEnv(value: string) {
  if (!isEnvRef(value)) {
    return value;
  }
  return process.env[value.slice(1)] ?? "";
}

function defaultClaudeDir() {
  return process.env["CLAUDE_CONFIG_DIR"] ?? nodePath.join(homedir(), ".claude");
}

/** A claude profile that talks to another vendor's endpoint: a scrubbed env and, unless set, a config dir of its own. */
export function isIsolated(profile: Profile) {
  return profile.provider === "claude" && Boolean(profile.env?.["ANTHROPIC_BASE_URL"]);
}

/** Where a claude profile's login and sessions live. */
export function claudeDir(profile: Profile) {
  if (profile.config) {
    return expandHome(profile.config);
  }
  return isIsolated(profile)
    ? nodePath.join(panHome(), "profiles", profile.id)
    : defaultClaudeDir();
}

/** The claude profile's own config dir; null on the default one, which Claude Code finds by itself. */
export function ownClaudeDir(profile: Profile) {
  if (profile.provider !== "claude") {
    return null;
  }
  const dir = claudeDir(profile);
  return dir === defaultClaudeDir() ? null : dir;
}

/** Every claude profile's config dir, so listing/history/resume find their sessions. */
export function claudeDirs(profiles: Profile[]) {
  return [...new Set(profiles.filter((p) => p.provider === "claude").map(claudeDir))];
}

function mergeProfiles(custom: Profile[]) {
  const keyed = KEYED_PROFILES.filter((k) => process.env[k.key]).map((k) => k.profile);
  const byId = new Map<string, Profile>();
  for (const p of [...BUILTIN_PROFILES, ...keyed, ...custom]) {
    byId.set(p.id, p);
  }
  return [...byId.values()];
}

const DEFAULTS = {
  port: 7433,
  bridge: true,
  permissions: "ask",
  askProfile: "codex",
  listRefreshMs: 10_000,
  handoffChars: 192_000,
  consultChars: 192_000,
  classifierModel: "jev-latest",
  worktree: "none",
  worktreeCleanup: "keep",
  composerStyle: "classic",
  panLocation: "left",
} satisfies Omit<Config, Nested>;

const IMG_PROVIDER: ImgProvider = "openrouter";
const IMG_MODEL = "google/gemini-3.1-flash-image";

const PANCHESTRATOR_DEFAULTS: PanchestratorConfig = {
  profile: "claude",
  maxAgents: 4,
  worktree: "worktree",
};

const HANDYMAN_DEFAULTS: HandymanConfig = {
  profile: "claude",
  model: "claude-sonnet-5-5",
};

export const INSTRUCTIONS_DEFAULTS: InstructionsConfig = {
  curator:
    "Name this coding session in at most 6 words, plain text, no quotes or punctuation. Reply with ONLY the short name.",
  ask: "Answer only: do not create, modify, or delete files, commit, or run anything that changes state. Reading files and read-only commands are fine.",
  consult:
    "Another coding agent wants your independent opinion on its session below. Read what you need and answer concisely.",
  consultQuestion:
    "Review the approach taken so far. What would you do differently, and what risks do you see?",
  handoff:
    "You are taking over a task from another coding agent. The conversation so far is below. Files it mentions are in the working folder; read them rather than trusting the transcript where it matters.",
  handoffTask: "Continue the work where the previous agent left off.",
  orchestrator:
    "You are running in panchestrator mode: plan the task, delegate independent work to worker sessions over pan's MCP tools, verify results, and synthesize the final answer.\n\nTools: start_sessions (spawn new workers, each on its own model/effort when given; supports read_only and worktree), send_to_sessions (follow up, steer, or resume a released worker), read_session (inspect transcript), interrupt_session (stop a stuck worker), release_session (stop an idle worker's process to free RAM/slots and clean worktrees; stays resumable), wait_sessions (rare; short explicit waits only).\n\nAfter dispatching workers, report what is running and end your turn — do not block on wait_sessions. Pan pushes a `[pan] worker update:` message into this session when workers finish, wait on a user prompt, error, or exit.\n\nIf a worker update reports a waiting state (pending user permission or question), inform the user what it is waiting on instead of looping.",
  orchestratorWorktree:
    'Workers run in isolated git worktrees by default (paths returned by start_sessions). Instruct editing workers to commit on their branch so you can diff or merge from the main repo. Pass worktree: "none" for reviews/checks that need shell commands (e.g. git diff/tests) in cwd without a branch, or read_only: true for file-reading research with no edits or shell.\n\nDecide between send_to_sessions and start_sessions rather than always spawning fresh: reuse an idle or released worker via send_to_sessions for follow-ups/fixes on its task or branch, or another pass on a worktree: "none" / read_only worker with relevant context (resuming restores its original branch, not current HEAD). Use start_sessions for parallel work, clean context, or edits needing a fresh branch from HEAD. Release idle workers you are not immediately messaging; send_to_sessions resumes them later.',
  orchestratorShared:
    "Workers share this working folder; partition file ownership so parallel workers do not clobber each other.\n\nDecide between send_to_sessions and start_sessions rather than always spawning fresh: reuse an idle or released worker via send_to_sessions for follow-ups, fixes, or related work that benefits from its context. Use start_sessions for parallel work or clean context. Release idle workers you are not immediately messaging; send_to_sessions resumes them later.",
  enhance:
    "Rewrite the following draft into a clearer, more specific prompt for a coding agent.\n\nPreserve the original intent, language, file paths, identifiers, and constraints.\n\nOutput ONLY the rewritten prompt with no preamble, explanation, or surrounding quotes.",
  bridge:
    "You are running inside pan with pan's MCP tools attached. When asked to use, delegate to, review with, consult, or hand off to another agent (claude, codex, agy, …), use pan's MCP tools (`start_sessions` for tracked child sessions, `ask_agents` for a quick read-only opinion, `handoff` to transfer the task) — never run the `claude`, `codex`, or `agy` CLIs from your shell.",
  category:
    "Which category is this coding conversation about? Judge by what the user is asking for and working on, not by the folder, the tools or the agent setup. Pick none when no category clearly fits.",
};

/** Defaults pan records in `defaults.json`; when they change, the config file gets the new and changed ones. */
const TRACKED_DEFAULTS = {
  ...DEFAULTS,
  img: { provider: IMG_PROVIDER, model: IMG_MODEL },
  panchestrator: PANCHESTRATOR_DEFAULTS,
  handyman: HANDYMAN_DEFAULTS,
  instructions: INSTRUCTIONS_DEFAULTS,
};

type Json = Record<string, unknown>;

function defaults(): Omit<Config, Nested> {
  return { ...DEFAULTS, port: Number(process.env["PAN_PORT"] ?? DEFAULTS.port) };
}

function handymanDefaults(raw: Partial<HandymanConfig> | undefined): HandymanConfig {
  return { ...HANDYMAN_DEFAULTS, ...raw };
}

function instructionsDefaults(raw: Partial<InstructionsConfig> | undefined): InstructionsConfig {
  return { ...INSTRUCTIONS_DEFAULTS, ...raw };
}

function panchestratorDefaults(raw: Partial<PanchestratorConfig> | undefined): PanchestratorConfig {
  return { ...PANCHESTRATOR_DEFAULTS, ...raw };
}

function imgDefaults(home: string, raw: Partial<ImgConfig> | undefined): ImgConfig {
  return { provider: IMG_PROVIDER, model: IMG_MODEL, dir: nodePath.join(home, "img"), ...raw };
}

function imgConfig(home: string, raw: Partial<ImgConfig> | undefined): ImgConfig {
  const img = imgDefaults(home, raw);
  return { ...img, dir: expandHome(img.dir) };
}

export function configPath(home = panHome()) {
  return nodePath.join(home, "config.json");
}

function isJson(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The file with missing defaults added and values whose default differs from `seen` set to the current one. */
function withDefaults(file: Json, seen: Json, current: Json): Json {
  const next = { ...file };
  for (const [key, value] of Object.entries(current)) {
    const own = file[key];
    if (isJson(value)) {
      next[key] = withDefaults(isJson(own) ? own : {}, isJson(seen[key]) ? seen[key] : {}, value);
    } else if (!(key in file) || (key in seen && seen[key] !== value)) {
      next[key] = value;
    }
  }
  return next;
}

function jsonText(value: unknown) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/** Records the current defaults; when they changed since the last record, the file gets them (see `withDefaults`). */
async function syncDefaults(home: string, raw: Json) {
  const seenFile = Bun.file(nodePath.join(home, "defaults.json"));
  const seen: Json | null = (await seenFile.exists()) ? await seenFile.json() : null;
  if (jsonText(seen) === jsonText(TRACKED_DEFAULTS)) {
    return raw;
  }
  await Bun.write(seenFile, jsonText(TRACKED_DEFAULTS));
  const next = seen ? withDefaults(raw, seen, TRACKED_DEFAULTS) : raw;
  if (jsonText(next) !== jsonText(raw)) {
    await Bun.write(configPath(home), jsonText(next));
  }
  return next;
}

async function readConfigFile(home: string): Promise<ConfigFile> {
  const file = Bun.file(configPath(home));
  if (!(await file.exists())) {
    return {};
  }
  return syncDefaults(home, await file.json());
}

/** The published schema of `config.json`; editors fetch it from the repository. */
export const SCHEMA_URL =
  "https://raw.githubusercontent.com/panukettu/pan/main/schemas/config.schema.json";

function withSchema<T extends Json>(config: T) {
  return { $schema: SCHEMA_URL, ...config };
}

/** The file with the patch's keys set, a `parent.key` one inside its parent beside the parent's other keys. */
function patched(raw: Json, patch: ConfigPatch) {
  const next = { ...raw };
  for (const [key, value] of Object.entries(patch)) {
    const [parent = key, child] = key.split(".");
    const own = next[parent];
    next[parent] = child ? childPatched(isJson(own) ? own : {}, child, value) : value;
  }
  return next;
}

/** `own` with `child` set; null removes it, and the parent with its last child. */
function childPatched(own: Json, child: string, value: unknown) {
  const kept = Object.entries(own).filter(([key]) => key !== child);
  const next = value === null ? kept : [...kept, [child, value]];
  return next.length > 0 ? Object.fromEntries(next) : null;
}

/** Sets the patch's keys in the config file (null removes one), keeping the rest of it as it is. */
export async function saveConfig(home: string, patch: ConfigPatch) {
  const file = Bun.file(configPath(home));
  const exists = await file.exists();
  if (!exists && Object.values(patch).every((value) => value === null)) {
    return;
  }
  const raw: Json = exists ? await file.json() : {};
  const next = Object.entries(patched(raw, patch)).filter(([, value]) => value !== null);
  await Bun.write(file, jsonText(withSchema(Object.fromEntries(next))));
}

/** Keys whose value is one of a few names. */
const CHOICES: [keyof Settings, readonly unknown[]][] = [
  ["composerStyle", COMPOSER_STYLES],
  ["panLocation", PAN_LOCATIONS],
  ["worktree", WORKTREE_MODES],
  ["worktreeCleanup", WORKTREE_CLEANUPS],
  ["permissions", PERMISSION_MODES],
  ["img.provider", IMG_PROVIDERS],
  ["panchestrator.worktree", WORKTREE_MODES],
];

/** Keys whose value is a whole number of at least 1. */
const COUNTS: (keyof Settings)[] = ["handoffChars", "consultChars", "panchestrator.maxAgents"];

/** Keys that are a name when set. */
const NAMES: (keyof Settings)[] = ["panchestrator.model", "panchestrator.effort"];

/** The config's value at `key`, a `parent.key` one inside its parent. */
function valueAt(config: object, key: string): unknown {
  const [parent = key, child] = key.split(".");
  const value: unknown = Reflect.get(config, parent);
  if (child === undefined) {
    return value;
  }
  return isJson(value) ? value[child] : undefined;
}

function isCount(value: unknown) {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

/** What a key's value must be: `ok` tells, `must` says it. */
interface KeyRule {
  key: keyof Settings;
  ok: (value: unknown) => boolean;
  must: string;
}

const RULES: KeyRule[] = [
  ...CHOICES.map(([key, choices]) => ({
    key,
    ok: (value: unknown) => choices.includes(value),
    must: `one of ${choices.join(", ")}`,
  })),
  ...COUNTS.map((key) => ({ key, ok: isCount, must: "an integer >= 1" })),
  ...NAMES.map((key) => ({ key, ok: isName, must: "a name" })),
];

function isName(value: unknown) {
  return value === null || typeof value === "string";
}

/** Each of those the config (or a change to it) has must name one of its choices, be a count, or a name. */
export function checkConfig(config: object) {
  for (const { key, ok, must } of RULES) {
    const value = valueAt(config, key);
    if (value !== undefined && !ok(value)) {
      throw new Error(`${key} must be ${must}, got ${JSON.stringify(value)}`);
    }
  }
}

/** The host's `/settings` values in the config. */
export function hostSettings(config: Config): HostSettings {
  const { worktree, worktreeCleanup, permissions, askProfile, handoffChars, consultChars } = config;
  return {
    worktree,
    worktreeCleanup,
    permissions,
    askProfile,
    handoffChars,
    consultChars,
    "img.provider": config.img.provider,
    "panchestrator.profile": config.panchestrator.profile,
    "panchestrator.model": config.panchestrator.model ?? null,
    "panchestrator.effort": config.panchestrator.effort ?? null,
    "panchestrator.maxAgents": config.panchestrator.maxAgents,
    "panchestrator.worktree": config.panchestrator.worktree,
  };
}

/** The config with the host's `/settings` values in, a nested one beside its parent's other keys. */
export function withHostSettings(config: Config, settings: HostSettings): Config {
  const { worktree, worktreeCleanup, permissions, askProfile, handoffChars, consultChars } =
    settings;
  return {
    ...config,
    worktree,
    worktreeCleanup,
    permissions,
    askProfile,
    handoffChars,
    consultChars,
    img: { ...config.img, provider: settings["img.provider"] },
    panchestrator: panchestratorWith(config.panchestrator, settings),
  };
}

/** The config file with every default filled in; built-in and keyed profiles stay out. */
export async function filledConfigFile() {
  const home = panHome();
  const path = configPath(home);
  const exists = await Bun.file(path).exists();
  const raw = await readConfigFile(home);
  checkConfig(raw);
  const content = withSchema({
    ...defaults(),
    ...raw,
    img: imgDefaults(home, raw.img),
    panchestrator: panchestratorDefaults(raw.panchestrator),
    handyman: handymanDefaults(raw.handyman),
    instructions: instructionsDefaults(raw.instructions),
    profiles: raw.profiles ?? [],
  });
  return { path, exists, content };
}

export async function loadConfig(): Promise<Config> {
  const home = panHome();
  const raw = await readConfigFile(home);
  checkConfig(raw);
  const { profiles, img, panchestrator, handyman, instructions, filter, ...rest } = raw;
  return {
    ...defaults(),
    ...rest,
    ...(typeof filter === "string" ? { filter } : {}),
    home,
    profiles: mergeProfiles(profiles ?? []),
    img: imgConfig(home, img),
    panchestrator: panchestratorDefaults(panchestrator),
    handyman: handymanDefaults(handyman),
    instructions: instructionsDefaults(instructions),
  };
}

/** Inherited var prefixes an isolated profile must not see, wherever its process is spawned. */
export function scrubbedPrefixes(profile: Profile) {
  return isIsolated(profile) ? SCRUBBED_PREFIXES : [];
}

/** Blank every inherited var that could leak the user's own Anthropic account or provider switch. */
export function scrubbedEnv(inherited: Record<string, string | undefined>) {
  const env: Record<string, string> = {};
  for (const key of Object.keys(inherited)) {
    if (SCRUBBED_PREFIXES.some((p) => key.startsWith(p))) {
      env[key] = "";
    }
  }
  return env;
}

/** Env overrides for a profile's process; the spawner layers them over `process.env`. */
export function profileEnv(
  profile: Profile,
  inherited: Record<string, string | undefined> = process.env,
) {
  const env: Record<string, string> = isIsolated(profile) ? scrubbedEnv(inherited) : {};
  for (const [k, v] of Object.entries(profile.env ?? {})) {
    env[k] = expandEnv(v);
  }
  const dir = ownClaudeDir(profile);
  if (dir) {
    env["CLAUDE_CONFIG_DIR"] = dir;
    mkdirSync(dir, { recursive: true });
  }
  return env;
}
