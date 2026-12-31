import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import nodePath from "node:path";

import { isJson, type Json, jsonText } from "../shared/config.ts";
import { panHome } from "./config.ts";

/** Claude names a plugin's skills `<plugin>:<skill>`. */
export const CLAUDE_PREFIX = "pan:";
const CLAUDE_PLUGIN = { name: "pan" };

export function skillsDir() {
  return nodePath.join(panHome(), "skills");
}

/** The skills every agent pan runs gets: the folders in `~/.pan/skills` with a `SKILL.md`. */
export function skillNames() {
  const dir = skillsDir();
  if (!existsSync(dir)) {
    return [];
  }
  return readdirSync(dir).filter((name) => existsSync(nodePath.join(dir, name, "SKILL.md")));
}

/**
 * The arguments that load the skills as a Claude plugin. Its folder only links to them: with a manifest among the
 * skills, Codex would prefix their names too.
 */
export function claudeSkillArgs() {
  if (skillNames().length === 0) {
    return [];
  }
  const plugin = nodePath.join(panHome(), "claude-plugin");
  if (!existsSync(plugin)) {
    mkdirSync(nodePath.join(plugin, ".claude-plugin"), { recursive: true });
    writeFileSync(nodePath.join(plugin, ".claude-plugin", "plugin.json"), jsonText(CLAUDE_PLUGIN));
    symlinkSync(skillsDir(), nodePath.join(plugin, "skills"));
  }
  return ["--plugin-dir", plugin];
}

function readJson(file: string): Json {
  const value: unknown = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  if (!isJson(value)) {
    throw new Error(`${file} must hold an object`);
  }
  return value;
}

const AGY_SKILLS = nodePath.join(homedir(), ".gemini", "config", "skills.json");

/** Adds the skills folder to Agy's global `skills.json`: its CLI has no flag for one. */
export function shareSkillsWithAgy(file = AGY_SKILLS) {
  if (skillNames().length === 0) {
    return;
  }
  const config = readJson(file);
  const entries = Array.isArray(config["entries"]) ? config["entries"] : [];
  const path = skillsDir();
  if (!entries.some((entry) => isJson(entry) && entry["path"] === path)) {
    mkdirSync(nodePath.dirname(file), { recursive: true });
    writeFileSync(file, jsonText({ ...config, entries: [...entries, { path }] }));
  }
}
