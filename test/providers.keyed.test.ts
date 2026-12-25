import { afterEach, expect, test } from "bun:test";
import { copyFileSync, mkdirSync } from "node:fs";
import path from "node:path";

import { claudeDirs, loadConfig, profileEnv } from "../src/core/config.ts";
import { Pan } from "../src/core/pan.ts";
import { claudeDriver } from "../src/providers/claude/index.ts";
import { zaiWindows } from "../src/providers/keyed.ts";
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
    ANTHROPIC_DEFAULT_OPUS_MODEL: "glm-5.4[1m]",
    ANTHROPIC_DEFAULT_SONNET_MODEL: "glm-5.4[1m]",
    ANTHROPIC_DEFAULT_HAIKU_MODEL: "glm-5.3-flash[1m]",
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: "1000000",
    CLAUDE_CODE_MAX_CONTEXT_TOKENS: "1000000",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_TELEMETRY: "1",
    CLAUDE_CODE_SIMPLE_SYSTEM_PROMPT: "0",
    API_TIMEOUT_MS: "3000000",
    CLAUDE_CONFIG_DIR: path.join(home, "profiles", "zai"),
  });
  expect(env["PATH"]).toBeUndefined();
  expect(claudeDirs(config.profiles)).toContain(path.join(home, "profiles", "zai"));
});

test("a claude profile on the default config dir inherits the user's env untouched", () => {
  const claude: Profile = { id: "claude", provider: "claude" };
  expect(profileEnv(claude, inherited)).toEqual({});
  const named = { ...claude, config: process.env["CLAUDE_CONFIG_DIR"] ?? "~/.claude" };
  expect(profileEnv(named, inherited)).toEqual({});
  const dollarLiteral: Profile = {
    id: "lit",
    provider: "claude",
    env: { HASH: "$2b$10$secret", REF: "$UNSET_TEST_VAR" },
  };
  expect(profileEnv(dollarLiteral, inherited)).toEqual({ HASH: "$2b$10$secret", REF: "" });
});

test("a claude profile's config dir: its agents run there, its sessions, transcripts and usage are its own", async () => {
  const own = tempHome();
  process.env["PAN_HOME"] = own;
  const dir = path.join(own, "hobby");
  const hobby: Profile = { id: "hobby", provider: "claude", config: dir };
  const unused: Profile = { ...hobby, id: "unused", config: path.join(own, "never-created") };
  await Bun.write(path.join(own, "config.json"), JSON.stringify({ profiles: [unused, hobby] }));
  const config = await loadConfig();
  expect(profileEnv(hobby, inherited)).toEqual({ CLAUDE_CONFIG_DIR: dir });
  seedSession(dir, "hobby-1");
  const { drivers } = fakeDrivers();
  const claude = { ...claudeDriver(claudeDirs(config.profiles)), usage: drivers.claude.usage };
  const pan = new Pan({ config: { ...config, home: own }, drivers: { ...drivers, claude } });
  const sessions = await pan.sessions({ provider: "claude", limit: 500 });
  expect(sessions.find((s) => s.nativeId === "hobby-1")?.profile).toBe("hobby");
  expect((await pan.detail("claude:hobby-1")).items.length).toBeGreaterThan(0);
  await claude.remove?.("hobby-1", hobby);
  // a failed ask may never have written its transcript
  await claude.remove?.("never-written", hobby);
  const left = await claudeDriver(claudeDirs(config.profiles)).list();
  expect(left.map((s) => s.nativeId)).not.toContain("hobby-1");
  const usage = await pan.usage(false);
  expect(usage.find((u) => u.source === "hobby")?.label).toBe("hobby");
  await pan.dispose();
});

test("a session a claude CLI has open, in the foreground or in the background, is busy elsewhere", async () => {
  const dir = path.join(tempHome(), "claude");
  for (const nativeId of ["front", "back", "idle"]) {
    seedSession(dir, nativeId);
  }
  for (const [nativeId, kind] of [
    ["front", "interactive"],
    ["back", "bg"],
  ] as const) {
    const marker = { kind, entrypoint: "cli", pid: process.pid, sessionId: nativeId };
    await Bun.write(path.join(dir, "sessions", `${nativeId}.json`), JSON.stringify(marker));
  }
  const listed = await claudeDriver([dir]).list();
  const busy = listed.filter((s) => s.busyElsewhere).map((s) => s.nativeId);
  expect(busy.toSorted()).toEqual(["back", "front"]);
});

function seedSession(configDir: string, nativeId: string) {
  const projects = path.join(configDir, "projects", "-work");
  mkdirSync(projects, { recursive: true });
  copyFileSync(
    path.join(import.meta.dir, "fixtures", "claude-compacted.jsonl"),
    path.join(projects, `${nativeId}.jsonl`),
  );
}

test("a session found in an isolated profile's config dir is listed under that profile", async () => {
  process.env["PAN_HOME"] = home;
  process.env["ZAI_API_KEY"] = "zai-key";
  const config = await loadConfig();
  seedSession(path.join(home, "profiles", "zai"), "zai-1");
  const { drivers } = fakeDrivers();
  const pan = new Pan({
    config: { ...config, home },
    drivers: { ...drivers, claude: claudeDriver(claudeDirs(config.profiles)) },
  });
  const sessions = await pan.sessions({ provider: "claude", limit: 500 });
  expect(sessions.find((s) => s.nativeId === "zai-1")?.profile).toBe("zai");
  await pan.dispose();
});

test("zaiWindows maps weekly quota unit to 7d instead of 1w", () => {
  const windows = zaiWindows({
    data: {
      limits: [
        { type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 12, nextResetTime: 1000 },
        { type: "TOKENS_LIMIT", unit: 6, number: 1, percentage: 45, nextResetTime: 2000 },
        { type: "TIME_LIMIT", unit: 5, number: 1, percentage: 8, nextResetTime: 3000 },
      ],
    },
  });
  expect(windows.map((w) => w.label)).toEqual(["5h", "7d", "1mo"]);
});
