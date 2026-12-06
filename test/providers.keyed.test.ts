import { afterEach, expect, test } from "bun:test";
import { copyFileSync, mkdirSync } from "node:fs";
import path from "node:path";

import { loadConfig, profileEnv } from "../src/core/config.ts";
import { Pan } from "../src/core/pan.ts";
import { claudeDriver } from "../src/providers/claude/index.ts";
import type { Profile } from "../src/types.ts";
import { fakeDrivers, tempHome } from "./fake-driver.ts";

const home = tempHome();
const saved = { home: process.env["PAN_HOME"], zai: process.env["ZAI_API_KEY"] };

afterEach(() => {
  for (const [key, value] of [
    ["PAN_HOME", saved.home],
    ["ZAI_API_KEY", saved.zai],
  ] as const) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
});

const inherited = {
  PATH: "/usr/bin",
  ANTHROPIC_API_KEY: "sk-user",
  ANTHROPIC_MODEL: "claude-opus",
  CLAUDE_CODE_USE_BEDROCK: "1",
  CLAUDE_CODE_OAUTH_TOKEN: "oauth-user",
  CLAUDE_CONFIG_DIR: "/Users/me/.claude",
};

test("keyed profile env scrubs inherited Anthropic vars and isolates its config dir", async () => {
  process.env["PAN_HOME"] = home;
  process.env["ZAI_API_KEY"] = "zai-key";
  const config = await loadConfig();
  const zai = config.profiles.find((p) => p.id === "zai") as Profile;
  const env = profileEnv(zai, inherited);
  expect(env).toMatchObject({
    ANTHROPIC_MODEL: "",
    CLAUDE_CODE_USE_BEDROCK: "",
    CLAUDE_CODE_OAUTH_TOKEN: "",
    ANTHROPIC_API_KEY: "",
    ANTHROPIC_AUTH_TOKEN: "zai-key",
    ANTHROPIC_BASE_URL: "https://api.z.ai/api/anthropic",
    CLAUDE_CONFIG_DIR: path.join(home, "profiles", "zai"),
  });
  expect(env["PATH"]).toBeUndefined();
  expect(config.claudeDirs).toContain(path.join(home, "profiles", "zai"));
});

test("the plain claude profile inherits the user's env untouched", () => {
  const claude: Profile = { id: "claude", provider: "claude", label: "Claude Code" };
  expect(profileEnv(claude, inherited)).toEqual({});
});

test("a session found in an isolated profile's config dir is listed under that profile", async () => {
  process.env["PAN_HOME"] = home;
  process.env["ZAI_API_KEY"] = "zai-key";
  const config = await loadConfig();
  const projects = path.join(home, "profiles", "zai", "projects", "-work");
  mkdirSync(projects, { recursive: true });
  copyFileSync(
    path.join(import.meta.dir, "fixtures", "claude-compacted.jsonl"),
    path.join(projects, "zai-1.jsonl"),
  );
  const { drivers } = fakeDrivers();
  const pan = new Pan({
    config: { ...config, home },
    drivers: { ...drivers, claude: claudeDriver(config.claudeDirs) },
  });
  const sessions = await pan.sessions({ provider: "claude", limit: 500 });
  expect(sessions.find((s) => s.nativeId === "zai-1")?.profile).toBe("zai");
  await pan.dispose();
});
