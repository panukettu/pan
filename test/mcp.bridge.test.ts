import { afterAll, describe, expect, test } from "bun:test";

import { Pan } from "../src/core/pan.ts";
import { mcpHttpHandler } from "../src/mcp/server.ts";
import { serve } from "../src/server/server.ts";
import { wire } from "../src/shared/wire.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";

const home = tempHome();
const { world, drivers } = fakeDrivers();
const daemonToken = "bridge-test-token";
const mcpToken = "provider-bridge-token";
let port = 0;
const config = testConfig(home);
const pan = new Pan({
  config,
  drivers,
  bridge: (sessionToken) => ({
    url: `http://127.0.0.1:${port}/mcp`,
    headers: { authorization: `Bearer ${mcpToken}`, "x-pan-session": sessionToken },
    instructions: config.instructions.bridge,
  }),
});
const server = serve(pan, 0, { token: daemonToken, mcpToken, mcp: mcpHttpHandler(pan) });
port = server.port ?? 0;

afterAll(async () => {
  await server.stop(true);
  await pan.dispose();
});

interface McpReply {
  id: number;
  result: { tools?: { name: string }[]; content?: { text: string }[] };
}

async function mcpPost(headers: Record<string, string>, request: object) {
  const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", ...request }),
  });
  return response;
}

async function sseReply(response: Response): Promise<McpReply> {
  const data = (await response.text())
    .split("\n")
    .find((line) => line.startsWith("data:"))
    ?.slice(5)
    .trim();
  return wire<McpReply>(JSON.parse(data ?? "{}"));
}

describe("MCP Streamable HTTP bridge", () => {
  test("authenticates, requires x-pan-session, and streams tool replies as the calling session", async () => {
    const started = await pan.start({
      agents: [{ profile: "claude" }],
      cwd: "/work",
      text: "mcp source",
    });
    const id = started.sessions[0]?.id ?? "";
    const bridge = world.opened.at(-1)?.bridge;
    expect(bridge?.url).toBe(`http://127.0.0.1:${port}/mcp`);
    expect(world.opened.at(-1)?.systemPrompt).toContain("web_search");
    expect(world.opened.at(-1)?.systemPrompt).toContain("web_reader");

    expect((await mcpPost({}, { id: 1, method: "ping" })).status).toBe(401);
    expect(
      (await mcpPost({ authorization: `Bearer ${daemonToken}` }, { id: 1, method: "ping" })).status,
    ).toBe(400);

    const headers = bridge?.headers ?? {};
    const initRes = await mcpPost(headers, {
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18" },
    });
    expect(initRes.status).toBe(200);
    expect(initRes.headers.get("content-type")).toStartWith("text/event-stream");
    expect((await sseReply(initRes)).id).toBe(1);

    const list = await sseReply(await mcpPost(headers, { id: 2, method: "tools/list" }));
    expect(list.result.tools?.map((t) => t.name)).toContain("handoff");
    expect(list.result.tools?.map((t) => t.name)).not.toContain("bootstrap");
    const upgrade = await fetch(`http://127.0.0.1:${port}/ws`, { headers });
    expect(upgrade.status).toBe(401);

    const call = await sseReply(
      await mcpPost(headers, {
        id: 3,
        method: "tools/call",
        params: { name: "list_sessions", arguments: {} },
      }),
    );
    expect(call.result.content?.[0]?.text).toContain(id);
  });
});
