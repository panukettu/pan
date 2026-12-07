import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import path from "node:path";

import { tempHome } from "./fake-driver.ts";

const CLI = path.join(import.meta.dir, "..", "src", "cli", "cli.ts");

function freePort() {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const { port } = probe;
  void probe.stop(true);
  return port;
}

/** Run the CLI against a scratch home and a port no host listens on. */
async function cli(args: string[]) {
  const home = tempHome();
  const proc = Bun.spawn([process.execPath, CLI, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: 10_000,
    env: { ...process.env, PAN_HOME: home, PAN_PORT: String(freePort()) },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code, home };
}

describe("pan CLI", () => {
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
    expect(ls.stdout).toStartWith("usage: pan ls [-n N] [-p provider] [-s search] [--json]\n");
    const answer = await cli(["help", "answer"]);
    expect(answer.stdout).toStartWith("usage: pan answer ID PROMPT_ID OPTION_ID [TEXT]\n");
  });

  test("bad arguments print the command's usage line; a missing ID fails before a host starts", async () => {
    const bad = await cli(["ls", "-x"]);
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain("Unknown option '-x'");
    expect(bad.stderr).toEndWith("\nusage: pan ls [-n N] [-p provider] [-s search] [--json]\n");
    const stop = await cli(["stop"]);
    expect(stop.stderr).toBe("pan: missing session ID\nusage: pan stop ID\n");
    expect(existsSync(path.join(stop.home, "daemon.json"))).toBe(false);
    const effort = await cli(["effort", "abc123"]);
    expect(effort.stderr).toBe("pan: missing LEVEL\nusage: pan effort ID LEVEL\n");
    expect(existsSync(path.join(effort.home, "daemon.json"))).toBe(false);
    const perm = await cli(["perm", "abc123", "sometimes"]);
    expect(perm.stderr).toBe(
      'pan: unknown permission mode "sometimes" (ask, auto, full)\nusage: pan perm ID MODE\n',
    );
    expect(existsSync(path.join(perm.home, "daemon.json"))).toBe(false);
  });
});
