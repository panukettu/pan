import { afterAll, describe, expect, test } from "bun:test";
import path from "node:path";

import { writeDaemonInfo } from "../src/cli/daemon.ts";
import { Pan } from "../src/core/pan.ts";
import { serve } from "../src/server/server.ts";
import { wire } from "../src/shared/wire.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";

const CLI = path.join(import.meta.dir, "..", "src", "cli", "cli.ts");
const home = tempHome();
const { world, drivers } = fakeDrivers();
const pan = new Pan({
  config: testConfig(home),
  drivers,
  bridge: (token) => ({ command: "bridge", args: [token] }),
});
const daemonToken = "bridge-test-token";
const server = serve(pan, 0, { token: daemonToken });
writeDaemonInfo({
  port: server.port ?? 0,
  pid: process.pid,
  token: daemonToken,
  home,
});

afterAll(async () => {
  await server.stop(true);
  await pan.dispose();
});

interface McpReply {
  id: number;
  result: { tools?: { name: string }[]; content?: { text: string }[] };
}

/** Run `pan mcp` as an agent CLI would: write JSON-RPC lines, close stdin, read the replies. */
async function mcpSession(token: string, requests: unknown[]) {
  const proc = Bun.spawn([process.execPath, CLI, "mcp", "--session", token, "--home", home], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
    env: { ...process.env, PAN_HOME: home },
  });
  const replies: McpReply[] = [];
  const reader = (async () => {
    for await (const line of proc.stdout.pipeThrough(new TextDecoderStream())) {
      replies.push(
        ...line
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((l) => wire<McpReply>(JSON.parse(l))),
      );
    }
  })();
  for (const request of requests) {
    proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...wire<object>(request) })}\n`);
  }
  const deadline = Date.now() + 5000;
  while (replies.length < requests.length && Date.now() < deadline) {
    await Bun.sleep(20);
  }
  await proc.stdin.end();
  await Promise.race([proc.exited, Bun.sleep(2000).then(() => proc.kill())]);
  await reader;
  return replies.toSorted((a, b) => a.id - b.id);
}

describe("MCP stdio bridge", () => {
  test("lists tools and runs one against the served core as the calling session", async () => {
    const started = await pan.start({ profiles: ["claude"], cwd: "/work", text: "mcp source" });
    const id = started.sessions[0]?.id ?? "";
    const token = world.opened.at(-1)?.bridge?.args[0] ?? "";
    const [init, list, call] = await mcpSession(token, [
      { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
      { id: 2, method: "tools/list" },
      { id: 3, method: "tools/call", params: { name: "list_sessions", arguments: {} } },
    ]);
    expect(init?.id).toBe(1);
    expect(list?.result.tools?.map((t) => t.name)).toContain("handoff");
    expect(call?.result.content?.[0]?.text).toContain(id);
  });
});
