import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { wire } from "../src/shared/wire.ts";

const ROOT = path.join(import.meta.dir, "..");

type Probe = [file: string, specifier: string];

/** One import per boundary oxlint.config.mts must refuse. */
const REJECTED: Probe[] = [
  ["desktop/rogue.tsx", "../src/core/pan"],
  ["desktop/components/rogue.tsx", "../../src/core/pan"],
  ["src/shared/rogue.ts", "../core/pan"],
  ["src/shared/barrel.ts", "../index"],
  ["src/types.ts", "./server/server"],
  ["src/core/rogue.ts", "../server/server"],
  ["src/core/package.ts", "pan/client"],
  ["src/providers/claude/rogue.ts", "../../cli/commands"],
  ["src/server/rogue.ts", "../client/client"],
  ["src/client/rogue.ts", "../core/pan"],
  ["src/mcp/rogue.ts", "../providers/keyed"],
  ["src/server/ahp.ts", "../ahp/server"],
  ["src/core/ahp.ts", "../ahp/server"],
  ["src/ahp/rogue.ts", "../server/server"],
  ["src/tui/rogue.ts", "../server/server"],
  ["src/shared/native.ts", "node:path"],
  ["src/shared/runtime.ts", "bun:sqlite"],
  ["src/client/native.ts", "node:os"],
  ["src/client/runtime.ts", "bun"],
  ["src/client/ssh.ts", "../native/remote"],
  ["src/shared/config.ts", "../native/preferences"],
  ["src/native/rogue.ts", "../core/pan"],
  ["src/native/cli.ts", "../cli/commands"],
  ["src/native/preferences.ts", "../client/client"],
  ["src/core/config.ts", "../native/preferences"],
  ["src/server/remote.ts", "../native/remote"],
  ["src/core/remote.ts", "../native/remote"],
];

/** Allowed: node:/bun: are refused only in the browser-safe layers. */
const ALLOWED: Probe[] = [
  ["desktop/view.ts", "../src/client/client"],
  ["src/tui/native.ts", "node:path"],
  ["src/core/runtime.ts", "bun:sqlite"],
  ["src/core/shared.ts", "../shared/text"],
  ["src/ahp/core.ts", "../core/pan"],

  ["src/native/remote.ts", "../client/client"],
];

interface Diagnostic {
  code?: string;
  filename: string;
}

/**
 * Lint probe files with a copy of the config, outside the repo (oxlint skips the git-ignored .agent-temp), and
 * return the files it refuses an import in.
 */
async function lintProbes(probes: Probe[]) {
  const root = mkdtempSync(path.join(tmpdir(), "pan-isolation-"));
  try {
    await Bun.write(
      path.join(root, "oxlint.config.mts"),
      Bun.file(path.join(ROOT, "oxlint.config.mts")),
    );
    symlinkSync(path.join(ROOT, "node_modules"), path.join(root, "node_modules"));
    for (const [file, specifier] of probes) {
      await Bun.write(path.join(root, file), `import "${specifier}";\n`);
    }
    const lint = path.join(ROOT, "node_modules", ".bin", "oxlint");
    const result = await Bun.$`bun ${lint} -c oxlint.config.mts --format json src desktop`
      .cwd(root)
      .quiet()
      .nothrow();
    const { diagnostics } = wire<{ diagnostics: Diagnostic[] }>(
      JSON.parse(result.stdout.toString()),
    );
    return diagnostics
      .filter((d) => d.code?.includes("no-restricted-imports"))
      .map((d) => d.filename);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("layer isolation", () => {
  test("lint refuses imports across layer boundaries and node:/bun: in shared and client code", async () => {
    const rejected = await lintProbes([...REJECTED, ...ALLOWED]);
    expect(rejected.toSorted()).toEqual(REJECTED.map(([file]) => file).toSorted());
  });

  test("the client bundles for browsers without node: or bun: imports", async () => {
    const build = await Bun.build({
      entrypoints: [path.join(ROOT, "src", "client", "client.ts")],
      target: "browser",
    });
    expect(build.success).toBe(true);
    const code = (await build.outputs[0]?.text()) ?? "";
    expect(code).toContain("connect");
    expect(code).not.toMatch(/["'`](?:node|bun)(?::|["'`])/u);
  });
});
