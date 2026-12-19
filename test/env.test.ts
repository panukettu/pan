import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { run, spawnLines } from "../src/core/proc.ts";
import { Shell } from "../src/core/shell.ts";
import { expandEnvTemplate, headlessEnv, terminalEnv } from "../src/shared/env.ts";

const REX = { REX_BLOCK: "block:1", REX_SERVER: "/tmp/rex.sock", REX_BIN_DIR: "/tmp/rex-bin" };
const cwd = import.meta.dir;

function rexNames(lines: string[]) {
  return lines.map((line) => line.split("=")[0]).filter((name) => name?.startsWith("REX_"));
}

async function linesOf(argv: string[], env: Record<string, string>) {
  const lines: string[] = [];
  await new Promise<void>((resolve) => {
    spawnLines({ argv, cwd, env, onLine: (line) => lines.push(line), onExit: () => resolve() });
  });
  return lines;
}

describe("headlessEnv", () => {
  test("unsets REX_* and keeps other vars, with overrides winning", () => {
    const env = headlessEnv({ ...REX, HOME: "/home/u", PAN_HOME: "/a" }, { PAN_HOME: "/b" });
    expect(env).toEqual({ HOME: "/home/u", PAN_HOME: "/b" });
  });

  test("terminalEnv still passes REX_* through to interactive terminals", () => {
    const command = { argv: ["claude"], cwd, env: {}, clearPrefixes: ["ANTHROPIC_"] };
    expect(terminalEnv(command, { ...REX, ANTHROPIC_API_KEY: "k" })).toEqual(REX);
  });
});

describe("headless spawns started inside a Rex block", () => {
  const saved = { ...process.env };
  beforeAll(() => Object.assign(process.env, REX));
  afterAll(() => {
    for (const name of Object.keys(REX)) {
      delete process.env[name];
    }
    Object.assign(process.env, saved);
  });

  test("agent processes see no REX_* vars but keep their profile env", async () => {
    const lines = await linesOf(["env"], { PAN_PROBE: "1" });
    expect(rexNames(lines)).toEqual([]);
    expect(lines).toContain("PAN_PROBE=1");
    const { stdout } = await run(["env"], { cwd });
    expect(rexNames(stdout.split("\n"))).toEqual([]);
  });

  test("host shell commands see no REX_* vars", async () => {
    const result = await new Shell({ command: "env", cwd }, () => undefined).run();
    expect(rexNames(result.stdout.split("\n"))).toEqual([]);
    expect(result.stdout).toContain(`HOME=${process.env["HOME"]}`);
  });
});

test("templates expand both reference forms once, leaving invalid references alone", () => {
  const template = "$ROOT/${_path2}?token=$KEY&missing=${MISSING}&price=$3&bad=${not-valid}";
  expect(expandEnvTemplate(template, { ROOT: "https://host", _path2: "mcp", KEY: "$OTHER" })).toBe(
    "https://host/mcp?token=$OTHER&missing=&price=$3&bad=${not-valid}",
  );
});
