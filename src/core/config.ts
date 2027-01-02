import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import nodePath from "node:path";

import { isJson, type Json, jsonText, withSchema } from "../shared/config.ts";
import { isEnvRef, isMcpEnvRef } from "../shared/env.ts";
import {
  AGENT_OUTPUTS,
  CATEGORIZATION_LEVELS,
  COMPOSER_STYLES,
  DELIVERIES,
  IMG_PROVIDERS,
  PAN_LOCATIONS,
  PERMISSION_MODES,
  WEB_PROVIDERS,
  WORKTREE_MODES,
} from "../shared/modes.ts";
import { panchestratorWith } from "../shared/panchestrator.ts";
import {
  EXPERIMENTAL_DEFAULTS,
  experimentalConfig,
  experimentalSettings,
} from "../shared/settings.ts";
import type {
  Config,
  HandymanConfig,
  HostSettings,
  ImgConfig,
  InstructionsConfig,
  ImgProvider,
  McpRelayConfig,
  PanchestratorConfig,
  Profile,
  SessionBackgrounds,
  Settings,
  WebConfig,
} from "../types.ts";
import { isOAuthEndpoint } from "./mcp-oauth.ts";

/** The keys whose value is an object of its own, filled in key by key. */
type Nested =
  | "home"
  | "profiles"
  | "img"
  | "web"
  | "mcpServers"
  | "panchestrator"
  | "handyman"
  | "instructions";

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

export const SESSION_BACKGROUNDS: SessionBackgrounds = {
  category: "#392a1b",
  active: "#10362b",
  inactive: "none",
  selected: "#2e3452",
};

const DEFAULTS = {
  experimental: EXPERIMENTAL_DEFAULTS,
  sessionBackgrounds: SESSION_BACKGROUNDS,
  port: 7433,
  bridge: true,
  permissions: "ask",
  askProfile: "codex",
  listRefreshMs: 10_000,
  handoffChars: 192_000,
  consultChars: 192_000,
  remoteHosts: [],
  compactAt: null,
  classifierModel: "jev-latest",
  categorizationLevel: 1,
  worktree: "none",
  worktreeCleanup: { release: false, archive: false },
  composerStyle: "classic",
  panLocation: "left",
  assistantBorder: true,
  agentOutput: "default",
  midTurn: "queue",
} satisfies Omit<Config, Nested>;

const IMG_PROVIDER: ImgProvider = "openrouter";
const IMG_MODEL = "google/gemini-3.1-flash-image";

const WEB_DEFAULTS: WebConfig = { provider: "exa" };

export const DEFAULT_MCP_SERVERS: Record<string, McpRelayConfig> = {
  exa: {
    type: "http",
    url: "https://mcp.exa.ai/mcp",
    headers: { "x-api-key": "$EXA_API_KEY" },
  },
  "zai-search": {
    type: "http",
    url: "https://api.z.ai/api/mcp/web_search_prime/mcp",
    headers: { Authorization: "Bearer $ZAI_API_KEY" },
  },
  "zai-reader": {
    type: "http",
    url: "https://api.z.ai/api/mcp/web_reader/mcp",
    headers: { Authorization: "Bearer $ZAI_API_KEY" },
  },
};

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
  compact:
    "Respond in plain language per ISO 24495-1:2023. Lead with what the reader needs. Keep it short and concrete. Omit filler.",
  taskList:
    "Track multi-step work (3+ distinct steps) with the `update_steps` tool so the user sees a live checklist. Skip it for quick questions or 1-2 step tasks. Send the full list of steps on each call, keep step titles short and imperative (2-6 words), call it alongside other tool calls (mark active work `in_progress`, finished steps `done`), and leave every step in a terminal status (`done`, `skipped`, or `failed`) before your final reply.",
  curator:
    "Name the session using at most 5 lowercase, dash-separated words. Output the name on the first line without quotes or preamble.",
  ask: "Answer only. Use read-only tools and commands. Temporary files under /tmp are the only permitted state changes.",
  consult:
    "Give your independent advice on the session below. Verify claims with external sources (e.g. web search) where needed, and keep it concise.",
  consultQuestion:
    "Review the approach taken. What would you do differently, and what risks do you see?",
  handoff:
    "You are handed off the session of another coding agent: The conversation so far is below, verify its claims independently (files, docs, web search) where it matters.",
  handoffTask: "Continue the work where the previous agent left off.",
  handoffSummary:
    "Summarize the earlier conversation for the next agent. Preserve the goal, constraints, decisions, file paths, completed work, remaining tasks, and rejected approaches. Output only the summary.",
  worker:
    "Focus on the assigned task. Stay within scope, verify your work, and report results, remaining issues, and any decisions the coordinator should know about. Avoid delegating further unless instructed.",
  orchestrator:
    "In panchestrator mode, coordinate every turn, including follow-ups. Plan the work, verify important claims as needed (web search, docs, files), and delegate all edits and large reviews. You may handle small reviews, read-only debugging, and Git integration yourself. Reuse workers via send_to_sessions for related work. Use start_sessions for parallel work or fresh context. Choose model and effort as needed. Release idle workers promptly. They remain resumable. After dispatching, report progress and end your turn. Pan sends worker updates automatically. Use wait_sessions only for explicit short waits. If a worker needs input or permission, relay the request and stop polling.",
  orchestratorWorktree:
    'Workers use isolated git worktrees by default. Have editing workers commit their changes for integration. Resumed workers return to their original branch. Start a new worker for edits requiring fresh HEAD. Use worktree: "none" for checks requiring shell access in the current folder, or read_only: true for file inspection without shell access.',
  orchestratorShared:
    "Workers share the current folder. Make sure parallel workers don't edit the same files.",
  enhance:
    "Rewrite the following draft into a clearer, more specific prompt for a coding agent. Preserve the original intent, language, file paths, identifiers, and constraints. Output ONLY the rewritten prompt with no preamble, explanation, or surrounding quotes.",
  image:
    "Generate one image using the image-generator subagent. Do not write a plan or ask clarifying questions.",
  bridge:
    "You are running inside pan with pan's MCP tools attached. When asked to use, delegate to, review with, consult, or hand off to another agent (claude, codex, agy, …), use pan's MCP tools (`start_sessions` for tracked child sessions, `ask_agents` for a quick read-only opinion, `handoff` to transfer the task) — never run the `claude`, `codex`, or `agy` CLIs from your shell. Prefer Pan's `web_search` and `web_reader` tools for web research when available.",
  category:
    "Which category best fits this session? Judge by the user’s work. Ignore tools and agent setup.",
};

/** Defaults pan records in `defaults.json`; when they change, the config file gets the new and changed ones. */
const TRACKED_DEFAULTS = {
  ...DEFAULTS,
  img: { provider: IMG_PROVIDER, model: IMG_MODEL },
  web: WEB_DEFAULTS,
  panchestrator: PANCHESTRATOR_DEFAULTS,
  handyman: HANDYMAN_DEFAULTS,
  instructions: INSTRUCTIONS_DEFAULTS,
};

function defaults(): Omit<Config, Nested> {
  return { ...DEFAULTS, port: Number(process.env["PAN_PORT"] ?? DEFAULTS.port) };
}

function handymanDefaults(raw: Partial<HandymanConfig> | undefined): HandymanConfig {
  return { ...HANDYMAN_DEFAULTS, ...raw };
}

function webDefaults(raw: Partial<WebConfig> | undefined): WebConfig {
  return { ...WEB_DEFAULTS, ...raw };
}

function mcpServersDefaults(
  raw: Record<string, McpRelayConfig> | undefined,
): Record<string, McpRelayConfig> {
  return { ...DEFAULT_MCP_SERVERS, ...raw };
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

function changed(seen: unknown, current: unknown) {
  return JSON.stringify(seen) !== JSON.stringify(current);
}

/** The file with missing defaults added and values whose default differs from `seen` set to the current one. */
function withDefaults(file: Json, seen: Json, current: Json): Json {
  const next = { ...file };
  for (const [key, value] of Object.entries(current)) {
    const own = file[key];
    if (isJson(value)) {
      next[key] = withDefaults(isJson(own) ? own : {}, isJson(seen[key]) ? seen[key] : {}, value);
    } else if (!(key in file) || (key in seen && changed(seen[key], value))) {
      next[key] = value;
    }
  }
  return next;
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

function checkBackgrounds(value: unknown) {
  if (value === undefined) {
    return;
  }
  if (!isJson(value)) {
    throw new Error("sessionBackgrounds must be an object");
  }
  for (const [key, color] of Object.entries(value)) {
    if (!Object.hasOwn(SESSION_BACKGROUNDS, key)) {
      throw new Error(`unknown sessionBackgrounds.${key}`);
    }
    if (color !== "none" && (typeof color !== "string" || !/^#[0-9a-f]{6}$/iu.test(color))) {
      throw new Error(`sessionBackgrounds.${key} must be a #RRGGBB color or "none"`);
    }
  }
}

async function readConfigFile(home: string): Promise<ConfigFile> {
  const file = Bun.file(configPath(home));
  if (!(await file.exists())) {
    return {};
  }
  const raw: Json = await file.json();
  checkBackgrounds(raw["sessionBackgrounds"]);
  checkExperimental(raw["experimental"]);
  checkWorktreeCleanup(raw["worktreeCleanup"]);
  const synced: ConfigFile = await syncDefaults(home, raw);
  return {
    ...synced,
    experimental: { ...EXPERIMENTAL_DEFAULTS, ...synced.experimental },
    sessionBackgrounds: { ...SESSION_BACKGROUNDS, ...synced.sessionBackgrounds },
    worktreeCleanup: { ...DEFAULTS.worktreeCleanup, ...synced.worktreeCleanup },
  };
}

/** Keys whose value is one of a few names. */
const CHOICES: [keyof Settings, readonly unknown[]][] = [
  ["categorizationLevel", CATEGORIZATION_LEVELS],
  ["composerStyle", COMPOSER_STYLES],
  ["panLocation", PAN_LOCATIONS],
  ["assistantBorder", [true, false]],
  ["agentOutput", AGENT_OUTPUTS],
  ["midTurn", DELIVERIES],
  ["worktree", WORKTREE_MODES],
  ["worktreeCleanup.release", [true, false]],
  ["worktreeCleanup.archive", [true, false]],
  ["permissions", PERMISSION_MODES],
  ["img.provider", IMG_PROVIDERS],
  ["web.provider", WEB_PROVIDERS],
  ["panchestrator.permissions", [null, ...PERMISSION_MODES]],
  ["panchestrator.worktree", WORKTREE_MODES],
];

/** Keys whose value is a whole number of at least 1. */
const COUNTS: (keyof Settings)[] = ["handoffChars", "consultChars", "panchestrator.maxAgents"];

/** Keys that are a name when set. */
const NAMES: (keyof Settings)[] = [
  "img.aspectRatio",
  "panchestrator.model",
  "panchestrator.effort",
  "handyman.model",
  "handyman.effort",
];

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

function isPercent(value: unknown) {
  return value === null || (isCount(value) && Number(value) <= 100);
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
  { key: "compactAt", ok: isPercent, must: "null or an integer from 1 to 100" },
];

function isName(value: unknown) {
  return value === null || typeof value === "string";
}

function isFilled(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return isJson(value) && Object.values(value).every((v) => typeof v === "string");
}

function isStringList(value: unknown) {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

/** A field of an MCP relay entry: `ok` tells, `must` says it. */
interface RelayField {
  key: string;
  ok: (value: unknown) => boolean;
  must: string;
  required: boolean;
}

const FILLED = "a non-empty string";
const STRING_RECORD = "an object of strings";

const SERVER_NAME = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]|_(?!_))*[A-Za-z0-9]|[A-Za-z0-9])$/u;
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u;
const ENV_PLACEHOLDER = /\$(?:\{[A-Za-z_]\w*\}|[A-Za-z_]\w*)/gu;

function isHttpUrl(value: unknown) {
  if (!isFilled(value)) {
    return false;
  }
  const sample = value.replaceAll(ENV_PLACEHOLDER, "x");
  if (!URL.canParse(sample)) {
    return false;
  }
  const { protocol } = new URL(sample);
  return protocol === "http:" || protocol === "https:";
}

function isHeadersRecord(value: unknown) {
  return isStringRecord(value) && Object.keys(value).every((header) => HEADER_NAME.test(header));
}

function oauthEndpoint(value: unknown) {
  if (!isFilled(value) || value.includes("$") || !isOAuthEndpoint(value)) {
    return false;
  }
  if ([...new URL(value).searchParams.values()].includes("***")) {
    throw new Error("Replace masked OAuth URL parameters before changing the URL or server name");
  }
  return true;
}

function isScopeList(value: unknown) {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((scope) => typeof scope === "string" && /^[!#-\x5b\x5d-~]+$/u.test(scope))
  );
}

const OAUTH_FIELDS: RelayField[] = [
  { key: "clientId", ok: (v) => isFilled(v) && !/\s/u.test(v), must: FILLED, required: true },
  {
    key: "clientSecret",
    ok: (v) => isFilled(v) && isMcpEnvRef(v),
    must: "a $NAME environment reference",
    required: false,
  },
  { key: "authorizationUrl", ok: oauthEndpoint, must: "an HTTPS or loopback URL", required: true },
  { key: "tokenUrl", ok: oauthEndpoint, must: "an HTTPS or loopback URL", required: true },
  { key: "scopes", ok: isScopeList, must: "a non-empty array of OAuth scopes", required: true },
  {
    key: "redirectPort",
    ok: (v) => typeof v === "number" && Number.isInteger(v) && v > 0 && v <= 65_535,
    must: "a port from 1 to 65535",
    required: false,
  },
];

const RELAY_FIELDS: Record<McpRelayConfig["type"], RelayField[]> = {
  http: [
    { key: "url", ok: isHttpUrl, must: "an http(s) URL", required: true },
    { key: "oauth", ok: isJson, must: "an object", required: false },
    {
      key: "headers",
      ok: isHeadersRecord,
      must: "an object of valid HTTP header names to strings",
      required: false,
    },
  ],
  stdio: [
    { key: "command", ok: isFilled, must: FILLED, required: true },
    { key: "args", ok: isStringList, must: "an array of strings", required: false },
    { key: "env", ok: isStringRecord, must: STRING_RECORD, required: false },
    { key: "cwd", ok: isFilled, must: FILLED, required: false },
  ],
};

/** A relayed tool is `<server>__<tool>`, so server names start/end with alnum and hold no `__`; `pan` is pan's own. */
function checkServerName(name: string) {
  if (!SERVER_NAME.test(name) || name === "pan") {
    throw new Error(
      `mcpServers name ${JSON.stringify(name)} must start and end with a letter or digit, contain only letters, digits, _ or -, without "__", and not be "pan"`,
    );
  }
}

function relayFields(name: string, relay: unknown) {
  const type = isJson(relay) ? relay["type"] : undefined;
  if (type !== "http" && type !== "stdio") {
    throw new Error(`mcpServers.${name} must be an object with type "http" or "stdio"`);
  }
  return RELAY_FIELDS[type];
}

function checkFields(name: string, relay: Json, fields: RelayField[]) {
  const allowed = new Set(fields.map((field) => field.key));
  for (const key of Object.keys(relay)) {
    if (!allowed.has(key)) {
      throw new Error(`unknown mcpServers.${name}.${key}`);
    }
  }
  for (const { key, ok, must, required } of fields) {
    const value = relay[key];
    if ((value !== undefined || required) && !ok(value)) {
      throw new Error(`mcpServers.${name}.${key} must be ${must}`);
    }
  }
}

function checkRelay(name: string, relay: Json) {
  const { type: _type, ...config } = relay;
  checkFields(name, config, relayFields(name, relay));
  const { oauth, headers } = config;
  if (!isJson(oauth)) {
    return;
  }
  checkFields(`${name}.oauth`, oauth, OAUTH_FIELDS);
  if (!oauthEndpoint(config["url"])) {
    throw new Error(`mcpServers.${name}.oauth requires a fixed HTTPS or loopback server URL`);
  }
  if (
    isJson(headers) &&
    Object.keys(headers).some((key) => key.toLowerCase() === "authorization")
  ) {
    throw new Error(`mcpServers.${name}.oauth cannot be combined with an Authorization header`);
  }
}

function checkExperimental(value: unknown) {
  if (value === undefined) {
    return;
  }
  if (!isJson(value)) {
    throw new Error("experimental must be an object");
  }
  for (const [key, active] of Object.entries(value)) {
    if (Object.hasOwn(EXPERIMENTAL_DEFAULTS, key) && typeof active !== "boolean") {
      throw new Error(`experimental.${key} must be a boolean`);
    }
  }
}

function checkWeb(value: unknown) {
  if (value === undefined) {
    return;
  }
  if (!isJson(value)) {
    throw new Error("web must be an object");
  }
  for (const key of Object.keys(value)) {
    if (key !== "provider") {
      throw new Error(`unknown web.${key}`);
    }
  }
}

function checkWorktreeCleanup(value: unknown) {
  if (value !== undefined && !isJson(value)) {
    throw new Error(
      `worktreeCleanup must be an object like {"release": true, "archive": false}, got ${JSON.stringify(value)}`,
    );
  }
}

function checkMcpServers(value: unknown) {
  if (value === undefined) {
    return;
  }
  if (!isJson(value)) {
    throw new Error("mcpServers must be an object");
  }
  for (const [name, relay] of Object.entries(value)) {
    checkServerName(name);
    checkRelay(name, isJson(relay) ? relay : {});
  }
}

/** What ssh takes as a host; without `/`, which ends the host in a remote session's `HOST/ID`. */
const SSH_ALIAS = /^[^-\s/\p{Cc}][^\s/\p{Cc}]*$/u;

function checkRemoteHosts(value: unknown) {
  if (value === undefined) {
    return;
  }
  const valid =
    Array.isArray(value) &&
    new Set(value).size === value.length &&
    value.every((alias) => typeof alias === "string" && SSH_ALIAS.test(alias));
  if (!valid) {
    throw new Error(
      `remoteHosts must be an array of unique SSH aliases without "/" or spaces, got ${JSON.stringify(value)}`,
    );
  }
}

function isSkipWorkerPlugins(value: unknown) {
  return (
    typeof value === "boolean" || (Array.isArray(value) && value.every((entry) => isFilled(entry)))
  );
}

function checkProfiles(value: unknown) {
  if (value === undefined) {
    return;
  }
  if (!Array.isArray(value)) {
    throw new Error("profiles must be an array");
  }
  for (const profile of value) {
    const skip = isJson(profile) ? profile["skipWorkerPlugins"] : undefined;
    if (skip !== undefined && !isSkipWorkerPlugins(skip)) {
      throw new Error(
        "profiles[].skipWorkerPlugins must be a boolean or array of non-empty strings",
      );
    }
  }
}

/** Each of those the config (or a change to it) has must name one of its choices, be a count, or a name. */
export function checkConfig(config: object) {
  checkExperimental(Reflect.get(config, "experimental"));
  checkWeb(Reflect.get(config, "web"));
  checkProfiles(Reflect.get(config, "profiles"));
  for (const { key, ok, must } of RULES) {
    const value = valueAt(config, key);
    if (value !== undefined && !ok(value)) {
      throw new Error(`${key} must be ${must}, got ${JSON.stringify(value)}`);
    }
  }
  checkMcpServers(Reflect.get(config, "mcpServers"));
  checkRemoteHosts(Reflect.get(config, "remoteHosts"));
}

/** The host's `/settings` values in the config. */
export function hostSettings(config: Config): HostSettings {
  const {
    worktree,
    worktreeCleanup,
    permissions,
    askProfile,
    handoffChars,
    consultChars,
    compactAt,
  } = config;
  return {
    worktree,
    "worktreeCleanup.release": worktreeCleanup.release,
    "worktreeCleanup.archive": worktreeCleanup.archive,
    permissions,
    askProfile,
    handoffChars,
    consultChars,
    compactAt,
    categorizationLevel: config.categorizationLevel,
    "img.provider": config.img.provider,
    "img.aspectRatio": config.img.aspectRatio ?? null,
    "web.provider": config.web.provider,
    ...experimentalSettings(config.experimental),
    "handyman.profile": config.handyman.profile,
    "handyman.model": config.handyman.model ?? null,
    "handyman.effort": config.handyman.effort ?? null,
    "panchestrator.profile": config.panchestrator.profile,
    "panchestrator.model": config.panchestrator.model ?? null,
    "panchestrator.effort": config.panchestrator.effort ?? null,
    "panchestrator.permissions": config.panchestrator.permissions ?? null,
    "panchestrator.maxAgents": config.panchestrator.maxAgents,
    "panchestrator.worktree": config.panchestrator.worktree,
  };
}

/** The config with the host's `/settings` values in, a nested one beside its parent's other keys. */
export function withHostSettings(config: Config, settings: HostSettings): Config {
  const { worktree, permissions, askProfile, handoffChars, consultChars } = settings;
  const effort = settings["handyman.effort"];
  const aspectRatio = settings["img.aspectRatio"];
  const { aspectRatio: _dropped, ...imgBase } = config.img;
  return {
    ...config,
    worktree,
    worktreeCleanup: {
      release: settings["worktreeCleanup.release"],
      archive: settings["worktreeCleanup.archive"],
    },
    permissions,
    askProfile,
    handoffChars,
    consultChars,
    compactAt: settings.compactAt,
    categorizationLevel: settings.categorizationLevel,
    img: {
      ...imgBase,
      provider: settings["img.provider"],
      ...(aspectRatio === null ? {} : { aspectRatio }),
    },
    web: { ...config.web, provider: settings["web.provider"] },
    experimental: experimentalConfig(settings),
    handyman: {
      profile: settings["handyman.profile"],
      model: settings["handyman.model"],
      ...(effort === null ? {} : { effort }),
    },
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
    web: webDefaults(raw.web),
    mcpServers: mcpServersDefaults(raw.mcpServers),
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
  const { profiles, img, web, mcpServers, panchestrator, handyman, instructions, filter, ...rest } =
    raw;
  return {
    ...defaults(),
    ...rest,
    ...(typeof filter === "string" ? { filter } : {}),
    home,
    profiles: mergeProfiles(profiles ?? []),
    img: imgConfig(home, img),
    web: webDefaults(web),
    mcpServers: mcpServersDefaults(mcpServers),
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
