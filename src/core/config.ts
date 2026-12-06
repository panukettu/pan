import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import nodePath from "node:path";

import type { Config, ImgConfig, Profile } from "../types.ts";

type ConfigFile = Partial<Omit<Config, "home" | "profiles">> & { profiles?: Profile[] };

const BUILTIN_PROFILES: Profile[] = [
  { id: "claude", provider: "claude", label: "Claude Code" },
  { id: "codex", provider: "codex", label: "Codex" },
  { id: "agy", provider: "agy", label: "Antigravity" },
];

const KEYED_PROFILES: { key: string; profile: Profile }[] = [
  {
    key: "ZAI_API_KEY",
    profile: {
      id: "zai",
      provider: "claude",
      label: "Z.ai (Claude Code)",
      env: {
        ANTHROPIC_BASE_URL: "https://api.z.ai/api/anthropic",
        ANTHROPIC_AUTH_TOKEN: "$ZAI_API_KEY",
        ANTHROPIC_API_KEY: "",
        API_TIMEOUT_MS: "3000000",
      },
    },
  },
  {
    key: "OPENROUTER_API_KEY",
    profile: {
      id: "openrouter",
      provider: "claude",
      label: "OpenRouter (Claude Code)",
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

function expandHome(path: string) {
  if (path === "~" || path.startsWith("~/")) {
    return nodePath.join(homedir(), path.slice(1));
  }
  return path;
}

export function expandEnv(value: string) {
  if (!value.startsWith("$")) {
    return value;
  }
  return process.env[value.slice(1)] ?? "";
}

function defaultClaudeDirs() {
  return [process.env["CLAUDE_CONFIG_DIR"] ?? nodePath.join(homedir(), ".claude")];
}

/** A claude profile that talks to another vendor's endpoint gets its own config dir and a scrubbed env. */
export function isIsolated(profile: Profile) {
  const env = profile.env ?? {};
  return (
    profile.provider === "claude" && Boolean(env["ANTHROPIC_BASE_URL"]) && !env["CLAUDE_CONFIG_DIR"]
  );
}

export function profileDir(profile: Profile) {
  return nodePath.join(panHome(), "profiles", profile.id);
}

/** Session stores for every isolated profile, so listing/history/resume find their sessions. */
function isolatedDirs(profiles: Profile[]) {
  return profiles.filter(isIsolated).map(profileDir);
}

function mergeProfiles(custom: Profile[]) {
  const keyed = KEYED_PROFILES.filter((k) => process.env[k.key]).map((k) => k.profile);
  const byId = new Map<string, Profile>();
  for (const p of [...BUILTIN_PROFILES, ...keyed, ...custom]) {
    byId.set(p.id, p);
  }
  return [...byId.values()];
}

function defaults(): Omit<Config, "home" | "profiles" | "img"> {
  return {
    port: Number(process.env["PAN_PORT"] ?? 7433),
    claudeDirs: defaultClaudeDirs(),
    bridge: true,
    permissions: "ask",
    askProfile: "codex",
    handoffChars: 48_000,
  };
}

function imgConfig(home: string, raw: Partial<ImgConfig> | undefined): ImgConfig {
  const img = { model: "google/gemini-3.1-flash-image", dir: nodePath.join(home, "img"), ...raw };
  return { ...img, dir: expandHome(img.dir) };
}

export async function loadConfig(): Promise<Config> {
  const home = panHome();
  const file = Bun.file(nodePath.join(home, "config.json"));
  const raw: ConfigFile = (await file.exists()) ? await file.json() : {};
  const { profiles, img, ...rest } = raw;
  const merged = { ...defaults(), ...rest };
  const all = mergeProfiles(profiles ?? []);
  const claudeDirs = [...merged.claudeDirs.map(expandHome), ...isolatedDirs(all)];
  return {
    ...merged,
    home,
    claudeDirs: [...new Set(claudeDirs)],
    profiles: all,
    img: imgConfig(home, img),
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
  const isolated = isIsolated(profile);
  const env: Record<string, string> = isolated ? scrubbedEnv(inherited) : {};
  for (const [k, v] of Object.entries(profile.env ?? {})) {
    env[k] = expandEnv(v);
  }
  if (isolated) {
    env["CLAUDE_CONFIG_DIR"] = profileDir(profile);
    mkdirSync(env["CLAUDE_CONFIG_DIR"], { recursive: true });
  }
  return env;
}
