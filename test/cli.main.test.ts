import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync } from "node:fs";
import path from "node:path";

import { writeDaemonInfo } from "../src/cli/daemon.ts";
import { DEFAULT_MCP_SERVERS } from "../src/core/config.ts";
import { Pan } from "../src/core/pan.ts";
import { saveConfig } from "../src/native/preferences.ts";
import { serve } from "../src/server/server.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";

const CLI = path.join(import.meta.dir, "..", "src", "cli", "cli.ts");
const SCHEMA = path.join(import.meta.dir, "..", "schemas", "config.schema.json");

function freePort() {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const { port } = probe;
  void probe.stop(true);
  return port;
}

/** Run the CLI against a scratch home and a port no host listens on. */
async function cli(args: string[], home = tempHome(), env: Record<string, string> = {}) {
  const proc = Bun.spawn([process.execPath, CLI, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: 10_000,
    env: { ...process.env, PAN_HOME: home, PAN_PORT: String(freePort()), ...env },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code, home };
}

describe("pan CLI", () => {
  test("discover requires a running host and never launches one", async () => {
    const run = await cli(["discover"]);
    expect(run.code).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("no pan host is running");
    expect(existsSync(path.join(run.home, "launch.db"))).toBe(false);
    expect(existsSync(path.join(run.home, "daemon.json"))).toBe(false);
  });

  test("--host requires an alias and is exclusive to the TUI", async () => {
    for (const args of [["--host"], ["--host="], ["tui", "--host"]]) {
      const run = await cli(args);
      expect(run.code).toBe(1);
      expect(run.stderr).toContain("missing host alias\nusage: pan tui [--host ALIAS]");
    }
    for (const args of [
      ["ls", "--host", "x"],
      ["--host", "x", "ls"],
      ["--host=x", "ls"],
      ["version", "--host=x"],
    ]) {
      const run = await cli(args);
      expect(run.code).toBe(1);
      expect(run.stderr).toContain("--host is only supported with the TUI");
      expect(existsSync(path.join(run.home, "launch.db"))).toBe(false);
    }
  });

  test("--host is literal after -- and in a session name", async () => {
    const home = tempHome();
    const pan = new Pan({ config: testConfig(home), drivers: fakeDrivers().drivers });
    const token = "cli-text";
    const server = serve(pan, 0, { token });
    writeDaemonInfo({ port: server.port ?? 0, pid: process.pid, token, home });
    try {
      const start = await cli(["new", "--", "document", "--host"], home);
      expect(start.code).toBe(0);
      const id = start.stdout.trim().split("\t")[1]!;
      expect((await pan.detail(id)).items).toContainEqual(
        expect.objectContaining({ kind: "user", text: "document --host" }),
      );
      const rename = await cli(["rename", id, "test", "--host"], home);
      expect(rename.code).toBe(0);
      expect((await pan.detail(id)).session.name).toBe("test --host");
    } finally {
      await server.stop(true);
      await pan.dispose();
    }
  });

  test("both TUI entry points fail on unknown SSH aliases without a local launch", async () => {
    const home = tempHome();
    const ssh = path.join(home, "ssh");
    await Bun.write(
      ssh,
      '#!/bin/sh\necho "Could not resolve hostname unknown-alias" >&2\nexit 255\n',
    );
    chmodSync(ssh, 0o700);
    for (const prefix of [[], ["tui"]]) {
      for (const flag of [["--host", "unknown-alias"], ["--host=unknown-alias"]]) {
        const run = await cli([...prefix, ...flag], home, { PATH: home });
        expect(run.code).toBe(1);
        expect(run.stderr).toMatch(/unknown-alias: .*resolve/iu);
        expect(existsSync(path.join(home, "launch.db"))).toBe(false);
        expect(existsSync(path.join(home, "daemon.json"))).toBe(false);
      }
    }
  });

  test("`config` prints the defaults without writing; `--write` saves them, keeping the file's own values", async () => {
    const home = tempHome();
    const file = path.join(home, "config.json");
    const shown = await cli(["config"], home);
    expect(shown.code).toBe(0);
    expect(shown.stderr).toBe(`${file} (missing)\n`);
    expect(JSON.parse(shown.stdout)).toMatchObject({
      askProfile: "codex",
      categorizationLevel: 1,
      listRefreshMs: 10000,
      sessionBackgrounds: {
        category: "#392a1b",
        active: "#10362b",
        inactive: "none",
        selected: "#2e3452",
      },
      profiles: [],
      web: { provider: "exa" },
      mcpServers: DEFAULT_MCP_SERVERS,
    });
    expect(existsSync(file)).toBe(false);
    await Bun.write(
      file,
      JSON.stringify({
        askProfile: "agy",
        sessionBackgrounds: { active: "none" },
        experimental: { retired: "old", arena: true },
      }),
    );
    const written = await cli(["config", "--write"], home);
    expect(written.stdout).toBe(`wrote ${file}\n`);
    const saved = await Bun.file(file).json();
    expect(saved).toMatchObject({
      askProfile: "agy",
      experimental: { arena: true, swarmMap: false },
      listRefreshMs: 10000,
      sessionBackgrounds: { active: "none", inactive: "none" },
      img: { provider: "openrouter", model: expect.any(String) },
    });
    expect(JSON.parse((await cli(["config"], home)).stdout)).toEqual(saved);
    await Bun.write(file, JSON.stringify({ experimental: { arena: "on" } }));
    expect((await cli(["config"], home)).stderr).toContain("experimental.arena");
  });

  test("`config` only accepts numeric categorization levels 0, 1 and 2", async () => {
    const home = tempHome();
    for (const categorizationLevel of [3, "1", null]) {
      await Bun.write(path.join(home, "config.json"), JSON.stringify({ categorizationLevel }));
      const shown = await cli(["config"], home);
      expect(shown.code).not.toBe(0);
      expect(shown.stderr).toContain("categorizationLevel");
    }
  });

  test("`config` rejects malformed session backgrounds before syncing defaults", async () => {
    const home = tempHome();
    const file = path.join(home, "config.json");
    await Bun.write(path.join(home, "defaults.json"), "{}");
    for (const sessionBackgrounds of [null, { category: "#xyzaaa" }, { active: 12 }]) {
      const raw = JSON.stringify({ sessionBackgrounds });
      await Bun.write(file, raw);
      const shown = await cli(["config"], home);
      expect(shown.code).not.toBe(0);
      expect(shown.stderr).toContain("sessionBackgrounds");
      expect(await Bun.file(file).text()).toBe(raw);
    }
  });

  test("`config` fails on a composerStyle that names no style, null too", async () => {
    for (const composerStyle of ["dokked", null]) {
      const home = tempHome();
      await Bun.write(path.join(home, "config.json"), JSON.stringify({ composerStyle }));
      const shown = await cli(["config"], home);
      expect(shown.code).not.toBe(0);
      expect(shown.stderr).toContain("composerStyle must be one of classic, docked,");
    }
  });

  test("`config` keeps valid http and stdio mcpServers and fails on a bad name or entry", async () => {
    const mcpServers = {
      docs: { type: "http", url: "https://docs.example/mcp", headers: { "x-key": "$KEY" } },
      "local_tool-1": { type: "stdio", command: "tool", args: ["--mcp"], env: {}, cwd: "/work" },
    };
    const home = tempHome();
    await Bun.write(path.join(home, "config.json"), JSON.stringify({ mcpServers }));
    const shown = await cli(["config"], home);
    expect(JSON.parse(shown.stdout).mcpServers).toEqual({
      ...DEFAULT_MCP_SERVERS,
      ...mcpServers,
    });
    const bad = [
      [{ pan: { type: "http", url: "https://x" } }, '"pan"'],
      [{ a__b: { type: "http", url: "https://x" } }, '"a__b"'],
      [{ web: { type: "http" } }, "mcpServers.web.url must be an http(s) URL"],
      [{ run: { type: "stdio", args: [] } }, "mcpServers.run.command must be a non-empty string"],
      [{ run: { type: "sse", url: "https://x" } }, 'type "http" or "stdio"'],
      [[], "mcpServers must be an object"],
    ];
    for (const [servers, message] of bad) {
      await Bun.write(path.join(home, "config.json"), JSON.stringify({ mcpServers: servers }));
      const failed = await cli(["config"], home);
      expect(failed.code).not.toBe(0);
      expect(failed.stderr).toContain(String(message));
    }
  });

  test("the TUI's saved default filter lands in the config file, which names its schema; the schema knows every key", async () => {
    const home = tempHome();
    const file = path.join(home, "config.json");
    await saveConfig(home, { filter: null });
    expect(existsSync(file)).toBe(false);
    await saveConfig(home, { filter: "agy 12h" });
    const config = JSON.parse((await cli(["config"], home)).stdout);
    expect(config).toMatchObject({ filter: "agy 12h" });
    const schema = await Bun.file(SCHEMA).json();
    expect(config.$schema).toBe(schema.$id);
    expect(Object.keys(config).filter((key) => !(key in schema.properties))).toEqual([]);
    expect(await Bun.file(file).json()).toEqual({
      $schema: schema.$id,
      filter: "agy 12h",
    });
    await saveConfig(home, { filter: null });
    expect(JSON.parse((await cli(["config"], home)).stdout)).not.toHaveProperty("filter");
  });

  test("a /settings `parent.key` lands inside its parent, the parent's other keys kept; null removes it", async () => {
    const home = tempHome();
    const file = path.join(home, "config.json");
    const panchestrator = { profile: "codex", model: "gpt", effort: "high", maxAgents: 2 };
    await Bun.write(file, JSON.stringify({ panchestrator }));
    await saveConfig(home, {
      "panchestrator.maxAgents": 6,
      "panchestrator.model": null,
      "panchestrator.effort": null,
      "img.provider": "agy",
    });
    const saved = await Bun.file(file).json();
    expect(saved).toMatchObject({
      panchestrator: { profile: "codex", maxAgents: 6 },
      img: { provider: "agy" },
    });
    expect(saved.panchestrator).not.toHaveProperty("model");
    expect(saved.panchestrator).not.toHaveProperty("effort");
    await Bun.write(file, JSON.stringify({ panchestrator: { model: "gpt" } }));
    await saveConfig(home, { "panchestrator.model": null });
    expect(await Bun.file(file).json()).not.toHaveProperty("panchestrator");
  });

  test("when defaults change, the config file gets the changed and missing ones and keeps the rest, a newly tracked key set by hand too", async () => {
    const home = tempHome();
    const file = path.join(home, "config.json");
    await Bun.write(file, JSON.stringify({ askProfile: "mine", handoffChars: 1 }));
    expect(JSON.parse((await cli(["config"], home)).stdout)).toMatchObject({ askProfile: "mine" });
    const seen = path.join(home, "defaults.json");
    const { instructions: _new, ...before } = await Bun.file(seen).json();
    await Bun.write(seen, JSON.stringify({ ...before, askProfile: "old" }));
    const configured = await Bun.file(file).json();
    await Bun.write(file, JSON.stringify({ ...configured, instructions: { curator: "mine" } }));
    expect(JSON.parse((await cli(["config"], home)).stdout)).toMatchObject({
      askProfile: "codex",
      handoffChars: 1,
      instructions: { curator: "mine" },
    });
    expect(await Bun.file(file).json()).toMatchObject({
      askProfile: "codex",
      handoffChars: 1,
      listRefreshMs: 10000,
      img: { model: expect.any(String) },
    });
  });

  test("`config` takes unique SSH aliases as remoteHosts and keeps them when another default changes", async () => {
    const home = tempHome();
    const file = path.join(home, "config.json");
    expect(JSON.parse((await cli(["config"], home)).stdout).remoteHosts).toEqual([]);
    await Bun.write(file, JSON.stringify({ remoteHosts: ["m4", "me@studio.local"] }));
    await cli(["config"], home);
    const seen = path.join(home, "defaults.json");
    const recorded = await Bun.file(seen).json();
    await Bun.write(seen, JSON.stringify({ ...recorded, askProfile: "old" }));
    expect(JSON.parse((await cli(["config"], home)).stdout)).toMatchObject({
      askProfile: "codex",
      remoteHosts: ["m4", "me@studio.local"],
    });
    const { pattern } = (await Bun.file(SCHEMA).json()).properties.remoteHosts.items;
    expect("me@studio.local").toMatch(new RegExp(pattern, "u"));
    for (const alias of ["", "-oProxyCommand=x", "two words", "a/b", "a\u001bb"]) {
      expect(alias).not.toMatch(new RegExp(pattern, "u"));
      await Bun.write(file, JSON.stringify({ remoteHosts: [alias] }));
      expect((await cli(["config"], home)).stderr).toContain("remoteHosts must be");
    }
    for (const remoteHosts of ["m4", null, [4], ["m4", "m4"]]) {
      await Bun.write(file, JSON.stringify({ remoteHosts }));
      expect((await cli(["config"], home)).stderr).toContain("remoteHosts must be");
    }
  });

  test("`profiles` and `config` mask literal env values but show `$NAME` references and empty strings; `config --write` keeps them", async () => {
    const home = tempHome();
    const file = path.join(home, "config.json");
    const env = {
      ANTHROPIC_AUTH_TOKEN: "made-up-secret",
      HASH_TOKEN: "$2b$10$made-up-secret",
      OTHER_KEY: "$MADE_UP_REF",
      ANTHROPIC_API_KEY: "",
    };
    const masked = {
      ANTHROPIC_AUTH_TOKEN: "***",
      HASH_TOKEN: "***",
      OTHER_KEY: "$MADE_UP_REF",
      ANTHROPIC_API_KEY: "",
    };
    await Bun.write(file, JSON.stringify({ profiles: [{ id: "keyed", provider: "claude", env }] }));
    const json = await cli(["profiles", "--json"], home);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.stdout)).toContainEqual(
      expect.objectContaining({ id: "keyed", env: masked }),
    );
    const plain = await cli(["profiles"], home);
    expect(plain.stdout).toContain("keyed");
    const shown = await cli(["config"], home);
    expect(JSON.parse(shown.stdout).profiles).toEqual([expect.objectContaining({ env: masked })]);
    for (const out of [json.stdout, plain.stdout, shown.stdout]) {
      expect(out).not.toContain("made-up-secret");
    }
    await cli(["config", "--write"], home);
    expect((await Bun.file(file).json()).profiles[0].env).toEqual(env);
  });

  test("`config --edit` seeds defaults when missing, preserves existing files, composes with `--write`, and uses VISUAL then EDITOR", async () => {
    const dir = tempHome();
    const home = path.join(dir, "pan home");
    const file = path.join(home, "config.json");
    const log = path.join(dir, "seen.json");
    const editor = path.join(dir, "editor.ts");
    await Bun.write(
      editor,
      [
        "const [flag, target] = Bun.argv.slice(2);",
        "const before = await Bun.file(target).json();",
        `await Bun.write(${JSON.stringify(log)}, JSON.stringify({ flag, keys: Object.keys(before) }));`,
        'await Bun.write(target, JSON.stringify({ ...before, askProfile: flag }, null, 2) + "\\n");',
      ].join("\n"),
    );

    const created = await cli(["config", "--edit"], home, {
      VISUAL: `${process.execPath} ${editor} agy`,
      EDITOR: "false",
    });
    expect(created.code).toBe(0);
    expect(await Bun.file(log).json()).toEqual({
      flag: "agy",
      keys: expect.arrayContaining(["$schema", "askProfile", "listRefreshMs"]),
    });
    expect(await Bun.file(file).json()).toMatchObject({ askProfile: "agy", listRefreshMs: 10000 });

    await Bun.write(file, JSON.stringify({ askProfile: "claude" }));
    const kept = await cli(["config", "--edit"], home, {
      VISUAL: "",
      EDITOR: `${process.execPath} ${editor} codex`,
    });
    expect(kept.code).toBe(0);
    expect(await Bun.file(log).json()).toEqual({ flag: "codex", keys: ["askProfile"] });
    expect(await Bun.file(file).json()).toEqual({ askProfile: "codex" });

    const written = await cli(["config", "--write", "--edit"], home, {
      VISUAL: `${process.execPath} ${editor} claude`,
    });
    expect(written.code).toBe(0);
    expect((await Bun.file(log).json()).keys).toContain("listRefreshMs");
    expect(await Bun.file(file).json()).toMatchObject({
      askProfile: "claude",
      listRefreshMs: 10000,
    });
  });

  test("`config --edit` opens broken config files, validates on save, and forwards non-zero editor exit codes", async () => {
    const dir = tempHome();
    const home = tempHome();
    const file = path.join(home, "config.json");
    const fixer = path.join(dir, "fix.ts");
    await Bun.write(fixer, 'await Bun.write(Bun.argv[2], \'{"askProfile":"agy"}\\n\');');
    await Bun.write(file, "{not json");

    const aborted = await cli(["config", "--edit"], home, {
      VISUAL: "sh -c 'exit 7'",
    });
    expect(aborted.code).toBe(7);

    const stillBroken = await cli(["config", "--edit"], home, { VISUAL: "true" });
    expect(stillBroken.code).toBe(1);
    expect(stillBroken.stderr).toContain("pan:");

    const repaired = await cli(["config", "--edit"], home, {
      VISUAL: `${process.execPath} ${fixer}`,
    });
    expect(repaired.code).toBe(0);
    expect(await Bun.file(file).json()).toEqual({ askProfile: "agy" });
  });

  test("an unknown command points to `pan help` on stderr and exits 1", async () => {
    const run = await cli(["bogus"]);
    expect(run.code).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain('unknown command "bogus"');
    expect(run.stderr).toContain("pan help");
  });

  test("show -f without a running host fails fast instead of following an in-process core", async () => {
    const run = await cli(["show", "-f", "claude:00000000-0000-0000-0000-000000000000"]);
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("show -f follows live events through the host");
  });

  test("`help` lists commands by group; `CMD --help` and `help CMD` print its usage", async () => {
    const help = await cli(["help"]);
    expect(help.stdout).toMatch(/^multi-agent\n {2}groups +multi-agent launches$/mu);
    const ls = await cli(["ls", "--help"]);
    expect(ls.code).toBe(0);
    expect(ls.stdout).toStartWith(
      "usage: pan ls [-n N] [-p provider] [-s search] [--archived] [--json]\n",
    );
    const answer = await cli(["help", "answer"]);
    expect(answer.stdout).toStartWith("usage: pan answer ID PROMPT_ID OPTION_ID [TEXT]\n");
    const chest = await cli(["chestrator", "--help"]);
    expect(chest.code).toBe(0);
    expect(chest.stdout).toContain("--no-wait");
    expect(chest.stdout).toContain("--max-agents");
  });

  test("chestrator validates --max-agents, --perm, and prompt before contacting host", async () => {
    const badAgents = await cli(["chestrator", "--max-agents", "0", "ship it"]);
    expect(badAgents.code).toBe(1);
    expect(badAgents.stderr).toContain("--max-agents");

    const badPerm = await cli(["chestrator", "--perm", "bogus", "ship it"]);
    expect(badPerm.code).toBe(1);
    expect(badPerm.stderr).toContain("unknown permission mode");

    const missing = await cli(["chestrator"]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("missing prompt text");

    const badWorkers = await cli(["handoff", "--workers", "bogus", "abc123", "agy"]);
    expect(badWorkers.code).toBe(1);
    expect(badWorkers.stderr).toContain("unknown --workers mode");
    expect(existsSync(path.join(badWorkers.home, "daemon.json"))).toBe(false);
  });

  test("bad arguments print the command's usage line; a missing ID fails before a host starts", async () => {
    const bad = await cli(["ls", "-x"]);
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain("Unknown option '-x'");
    expect(bad.stderr).toEndWith(
      "\nusage: pan ls [-n N] [-p provider] [-s search] [--archived] [--json]\n",
    );
    const stop = await cli(["stop"]);
    expect(stop.stderr).toBe("pan: missing session ID\nusage: pan stop ID [--cascade]\n");
    expect(existsSync(path.join(stop.home, "daemon.json"))).toBe(false);
    const effort = await cli(["effort", "abc123"]);
    expect(effort.stderr).toBe("pan: missing LEVEL\nusage: pan effort ID LEVEL\n");
    expect(existsSync(path.join(effort.home, "daemon.json"))).toBe(false);
    const perm = await cli(["perm", "abc123", "sometimes"]);
    expect(perm.stderr).toBe(
      'pan: unknown permission mode "sometimes" (ask, auto, full)\nusage: pan perm ID MODE\n',
    );
    expect(existsSync(path.join(perm.home, "daemon.json"))).toBe(false);
    const imgBad = await cli(["img", "-p", "bogus", "red boat"]);
    expect(imgBad.code).toBe(1);
    expect(imgBad.stderr).toContain('unknown img provider "bogus"');
    expect(existsSync(path.join(imgBad.home, "daemon.json"))).toBe(false);
    const amphStatus = await cli(["amphetamine", "status"]);
    expect(amphStatus.code).toBe(0);
    expect(amphStatus.stdout).toBe("amphetamine off\n");
    expect(existsSync(path.join(amphStatus.home, "daemon.json"))).toBe(false);
    const amphOff = await cli(["amphetamine", "off"]);
    expect(amphOff.code).toBe(0);
    expect(amphOff.stdout).toBe("amphetamine off\n");
    expect(existsSync(path.join(amphOff.home, "daemon.json"))).toBe(false);
    const curateMissing = await cli(["curate"]);
    expect(curateMissing.code).toBe(1);
    expect(curateMissing.stderr).toContain("usage: pan curate");
    expect(existsSync(path.join(curateMissing.home, "daemon.json"))).toBe(false);
  });

  test("a handyman reset keeps the profile's default model after config reloads", async () => {
    const home = tempHome();
    await saveConfig(home, { "handyman.model": null });
    expect(JSON.parse((await cli(["config"], home)).stdout).handyman.model).toBeNull();
    await saveConfig(home, { "handyman.model": "opus", "handyman.effort": "high" });
    await saveConfig(home, {
      "handyman.profile": "codex",
      "handyman.model": null,
      "handyman.effort": null,
    });
    expect((await cli(["config", "--write"], home)).code).toBe(0);
    expect(JSON.parse((await cli(["config"], home)).stdout).handyman).toEqual({
      profile: "codex",
      model: null,
    });
  });

  test("`config` and the schema allow disabling ask instructions", async () => {
    const home = tempHome();
    await Bun.write(path.join(home, "config.json"), JSON.stringify({ instructions: { ask: "" } }));
    const shown = await cli(["config"], home);
    expect(JSON.parse(shown.stdout).instructions.ask).toBe("");
    const schema = await Bun.file(SCHEMA).json();
    expect(schema.properties.instructions.properties.ask).not.toHaveProperty("minLength");
  });

  test("`config` includes handyman defaults and matches all instruction defaults in the schema", async () => {
    const shown = await cli(["config"]);
    expect(shown.code).toBe(0);
    const parsed = JSON.parse(shown.stdout);
    expect(parsed.handyman).toEqual({ profile: "claude", model: "claude-sonnet-5-5" });
    const schema = await Bun.file(SCHEMA).json();
    expect(schema.properties).toHaveProperty("handyman");
    const instructions = schema.properties.instructions.properties;
    expect(parsed.instructions).toEqual(
      Object.fromEntries(Object.keys(instructions).map((key) => [key, instructions[key].default])),
    );
  });

  test("`config` masks literal mcpServers secrets while preserving env refs and rejects invalid configs", async () => {
    const home = tempHome();
    await Bun.write(
      path.join(home, "config.json"),
      JSON.stringify({
        mcpServers: {
          remote: {
            type: "http",
            url: "https://user:pass123@mcp.example.com/mcp?apiKey=secret123&ref=$MY_REF",
            headers: {
              Authorization: "Bearer $ZAI_API_KEY",
              "x-api-key": "literal-key",
            },
          },
          local: {
            type: "stdio",
            command: "npx",
            args: ["-y", "example-mcp"],
            env: { TOKEN: "literal-token", REF: "$MY_TOKEN" },
          },
        },
      }),
    );
    const shown = await cli(["config"], home);
    expect(shown.code).toBe(0);
    const parsed = JSON.parse(shown.stdout);
    expect(parsed.mcpServers).toEqual({
      ...DEFAULT_MCP_SERVERS,
      remote: {
        type: "http",
        url: "https://***:***@mcp.example.com/mcp?apiKey=***&ref=$MY_REF",
        headers: {
          Authorization: "Bearer $ZAI_API_KEY",
          "x-api-key": "***",
        },
      },
      local: {
        type: "stdio",
        command: "npx",
        args: ["-y", "example-mcp"],
        env: { TOKEN: "***", REF: "$MY_TOKEN" },
      },
    });

    const badCases: [object, string][] = [
      [{ web: "zai" }, "web must be an object"],
      [{ worktreeCleanup: "delete" }, "worktreeCleanup must be an object like"],
      [{ web: { provider: "exa", extra: true } }, "unknown web.extra"],
      [{ mcpServers: { foo_: { type: "http", url: "https://a.test" } } }, 'mcpServers name "foo_"'],
      [
        { mcpServers: { bad: { type: "http", url: "https://a.test", env: { A: "1" } } } },
        "unknown mcpServers.bad.env",
      ],
      [
        {
          mcpServers: {
            bad: { type: "http", url: "https://a.test", headers: { "bad header": "top-secret" } },
          },
        },
        "mcpServers.bad.headers",
      ],
    ];
    for (const [cfg, expected] of badCases) {
      const badHome = tempHome();
      await Bun.write(path.join(badHome, "config.json"), JSON.stringify(cfg));
      const res = await cli(["config"], badHome);
      expect(res.code).toBe(1);
      expect(res.stderr).toContain(expected);
      expect(res.stderr).not.toContain("top-secret");
    }
  });
});

test("desktop help and invalid arguments never launch the app or a host", async () => {
  const home = tempHome();
  for (const command of ["--desktop", "desktop"]) {
    const help = await cli([command, "--help"], home);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("usage: pan desktop");
    const bad = await cli([command, "unexpected"], home);
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain("usage: pan desktop");
  }
  expect(existsSync(path.join(home, "daemon.json"))).toBe(false);
});

test("prune rejects positional arguments and handoff rejects unknown second-position flags before starting a host", async () => {
  const home = tempHome();
  const prune = await cli(["prune", "dry-run"], home);
  expect(prune.code).toBe(1);
  expect(prune.stderr).toContain("usage: pan prune [--dry-run]");
  const handoff = await cli(["handoff", "abc", "--worker", "all", "codex"], home);
  expect(handoff.code).toBe(1);
  expect(handoff.stderr).toContain("unknown option --worker");
  expect(existsSync(path.join(home, "daemon.json"))).toBe(false);
  expect(existsSync(path.join(home, "launch.db"))).toBe(false);
});
