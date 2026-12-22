import { expect, test } from "bun:test";
import { chmodSync } from "node:fs";
import path from "node:path";

import { tempHome } from "./fake-driver.ts";

const CLI = path.join(import.meta.dir, "../src/cli/cli.ts");

function update(home: string, ...args: string[]) {
  const proc = Bun.spawnSync([process.execPath, CLI, "update", ...args], {
    cwd: home,
    env: { HOME: home, PAN_HOME: home, PATH: [home, path.join(home, "bin")].join(path.delimiter) },
    timeout: 5000,
  });
  return { code: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
}

async function agent(home: string, name: string, version: string, onUpdate = "exit 0") {
  const file = path.join(home, name);
  await Bun.write(
    file,
    `#!/bin/sh
case "$*" in
  --version) ${version} ;;
  update) echo ${name} >> "$HOME/updates"; : > "$0.updated"; ${onUpdate} ;;
  *) exit 99 ;;
esac
`,
  );
  chmodSync(file, 0o700);
}

test("pan update agents skips missing CLIs and treats unavailable versions as optional", async () => {
  const home = tempHome();
  await agent(home, "agy", "exit 2");
  await agent(
    home,
    "claude",
    'if [ -f "$0.updated" ]; then echo "2.0.1 (Claude Code)"; else echo "2.0.0 (Claude Code)"; fi',
  );
  const run = update(home, "agents");
  expect(run.code).toBe(0);
  expect(await Bun.file(path.join(home, "updates")).text()).toBe("agy\nclaude\n");
  expect(run.stdout).toContain("codex: skipped");
  expect(run.stdout).toContain("agy: version unknown");
  expect(run.stdout).toContain("claude: 2.0.0 → 2.0.1");
});

test("pan update agents reports the new PATH version when the original executable retires", async () => {
  const home = tempHome();
  await agent(home, "codex", "echo codex-cli 1.0.0", '/bin/chmod -x "$0"');
  await agent(path.join(home, "bin"), "codex", "echo codex-cli 2.0.0");
  const run = update(home, "agents");
  expect(run.code).toBe(0);
  expect(run.stdout).toContain("codex: 1.0.0 → 2.0.0");
});

test("pan update agents reports a failed update and still runs the remaining CLIs", async () => {
  const home = tempHome();
  await agent(home, "codex", "echo codex-cli 1.0.0", "exit 7");
  await agent(home, "agy", "echo 1.2.3");
  await agent(home, "claude", "echo 2.0.1");
  const run = update(home, "agents");
  expect(run.code).toBe(1);
  expect(run.stderr).toContain("codex update failed");
  expect(await Bun.file(path.join(home, "updates")).text()).toBe("codex\nagy\nclaude\n");
});

test("pan update help lists agents and rejects unsupported targets and extra arguments", async () => {
  const home = tempHome();
  await agent(home, "codex", "echo 1.0.0");
  const usage = "usage: pan update [core|desktop|agents]";
  expect(update(home, "--help").stdout).toContain(usage);
  for (const args of [["all"], ["codex"], ["agents", "claude"], ["core", "agents"]]) {
    const run = update(home, ...args);
    expect(run.code).toBe(1);
    expect(run.stderr).toContain(usage);
  }
  for (const args of [[], ["core"], ["desktop"]]) {
    expect(update(home, ...args).stderr).toContain("run update from the installed pan executable");
  }
  expect(await Bun.file(path.join(home, "updates")).exists()).toBe(false);
});
