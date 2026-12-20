import { afterAll, afterEach, expect, test } from "bun:test";

import { createMcpRelays } from "../src/core/mcp-client.ts";
import { createWebService, WEB_RELAY_SERVERS } from "../src/core/web.ts";
import { wire } from "../src/shared/wire.ts";
import type { McpRelayConfig } from "../src/types.ts";

const keys = { EXA_API_KEY: "exa-key", ZAI_API_KEY: "zai-key" };
const urls = ["https://example.org/a", "https://example.org/b"];

interface Rpc {
  method: string;
  id: number;
  params: Call;
}

interface Call {
  name: string;
  arguments: Record<string, unknown>;
}

const calls: Call[] = [];
const starts: string[] = [];
const closed: string[] = [];
const failures = new Map<string, string>();

function toolReply(path: string, call: Call) {
  calls.push(call);
  const text = failures.get(path);
  if (text !== undefined) return { isError: true, content: [{ type: "text", text }] };
  return {
    content: [
      { type: "text", text: call.name },
      { type: "image", text: "ignored" },
      { type: "text", text: call.arguments["url"] ?? "done" },
    ],
  };
}

async function serve(req: Request) {
  const path = new URL(req.url).pathname;
  const key = path === "/exa" ? req.headers.get("x-api-key") : req.headers.get("authorization");
  if (key !== (path === "/exa" ? "exa-key" : "Bearer zai-key"))
    return new Response("wrong key", { status: 401 });
  if (req.method === "DELETE") {
    closed.push(path);
    return new Response(null, { status: 204 });
  }
  const { id, method, params } = wire<Rpc>(await req.json());
  if (method === "initialize") {
    starts.push(path);
    return Response.json(
      { jsonrpc: "2.0", id, result: {} },
      { headers: { "mcp-session-id": path } },
    );
  }
  if (method === "notifications/initialized") return new Response(null, { status: 202 });
  if (method !== "tools/call") return new Response("unexpected method", { status: 400 });
  const result = toolReply(path, params);
  const message = { jsonrpc: "2.0", id, result };
  if (path === "/exa") return Response.json(message);
  return new Response(`data: ${JSON.stringify(message)}\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

const server = Bun.serve({ port: 0, fetch: serve });
const relayConfigs: Record<string, McpRelayConfig> = {
  exa: { type: "http", url: `${server.url}exa`, headers: { "x-api-key": "$EXA_API_KEY" } },
  "zai-search": {
    type: "http",
    url: `${server.url}search`,
    headers: { authorization: "Bearer $ZAI_API_KEY" },
  },
  "zai-reader": {
    type: "http",
    url: `${server.url}reader`,
    headers: { authorization: "Bearer $ZAI_API_KEY" },
  },
};

function makeWeb(
  env: Record<string, string | undefined> = keys,
  servers: Record<string, McpRelayConfig> = relayConfigs,
) {
  const relays = createMcpRelays(servers, { env, hidden: WEB_RELAY_SERVERS });
  const web = createWebService(relays);
  return {
    web,
    relays,
    dispose: async () => {
      await web.dispose();
      await relays.dispose();
    },
  };
}

let rig = makeWeb();
let { web } = rig;

afterAll(async () => server.stop(true));
afterEach(async () => {
  await rig.dispose();
  rig = makeWeb();
  ({ web } = rig);
  failures.clear();
  calls.length = 0;
  starts.length = 0;
  closed.length = 0;
});

test("Exa defaults objective to query and reuses a single session for search and fetch", async () => {
  expect(starts).toEqual([]);
  expect(await web.search({ query: "first" }, "exa")).toEqual({
    provider: "exa",
    text: "web_search_exa\ndone",
  });
  await web.search({ query: "second", objective: "goal", numResults: 4, provider: "exa" }, "zai");
  expect(await web.read({ urls, maxCharacters: 100, offset: 0 }, "exa")).toEqual({
    provider: "exa",
    text: "web_fetch_exa\ndone",
  });
  expect(calls).toEqual([
    { name: "web_search_exa", arguments: { query: "first", objective: "first" } },
    { name: "web_search_exa", arguments: { query: "second", objective: "goal", numResults: 4 } },
    { name: "web_fetch_exa", arguments: { urls, maxCharacters: 100, offset: 0 } },
  ]);
  expect(starts).toEqual(["/exa"]);
  await rig.dispose();
  expect(closed).toEqual(["/exa"]);
});

test("Z.AI search applies the default location and forwards the selected filters", async () => {
  expect(await web.search({ query: "news" }, "zai")).toEqual({
    provider: "zai",
    text: "web_search_prime\ndone",
  });
  await web.search(
    { query: "today", location: "cn", domain: "example.org", recency: "oneDay", provider: "zai" },
    "exa",
  );
  expect(calls).toEqual([
    { name: "web_search_prime", arguments: { search_query: "news", location: "us" } },
    {
      name: "web_search_prime",
      arguments: {
        search_query: "today",
        location: "cn",
        search_domain_filter: "example.org",
        search_recency_filter: "oneDay",
      },
    },
  ]);
  expect(starts).toEqual(["/search"]);
});

test("Z.AI reads each URL, preserving order and adding headings only for multiple URLs", async () => {
  const many = await web.read({ urls, returnFormat: "text" }, "zai");
  expect(many).toEqual({
    provider: "zai",
    text: urls.map((url) => `## ${url}\n\nwebReader\n${url}`).join("\n\n"),
  });
  expect(calls).toHaveLength(urls.length);
  for (const url of urls) {
    expect(calls).toContainEqual({ name: "webReader", arguments: { url, return_format: "text" } });
  }
  const one = await web.read({ urls: ["one"], provider: "zai" }, "exa");
  expect(one).toEqual({ provider: "zai", text: "webReader\none" });
  expect(calls.at(-1)).toEqual({ name: "webReader", arguments: { url: "one" } });
  expect(starts).toEqual(["/reader"]);
});

test("a tool error falls back unless pinned, and both failures are reported", async () => {
  failures.set("/exa", "exa unavailable");
  expect((await web.search({ query: "q" }, "exa")).provider).toBe("zai");
  expect(calls.map((call) => call.name)).toEqual(["web_search_exa", "web_search_prime"]);
  await expect(web.search({ query: "q", provider: "exa" }, "zai")).rejects.toThrow(
    "exa unavailable",
  );
  failures.set("/reader", "");
  await expect(web.read({ urls: ["one"] }, "zai")).rejects.toThrow(
    /zai-reader tool failed.*exa unavailable/s,
  );
});

test("only configured providers participate, and custom mcpServers overrides work with literal keys or custom env vars", async () => {
  const onlyZai = makeWeb({ EXA_API_KEY: " ", ZAI_API_KEY: keys.ZAI_API_KEY });
  try {
    expect((await onlyZai.web.search({ query: "q" }, "exa")).provider).toBe("zai");
    await expect(onlyZai.web.read({ urls, provider: "exa" }, "zai")).rejects.toThrow(
      "mcpServers.exa (EXA_API_KEY)",
    );
    expect(starts).toEqual(["/search"]);
  } finally {
    await onlyZai.dispose();
  }

  const literalOverride = makeWeb(
    {},
    { exa: { type: "http", url: `${server.url}exa`, headers: { "x-api-key": "exa-key" } } },
  );
  try {
    expect((await literalOverride.web.search({ query: "q" }, "exa")).provider).toBe("exa");
  } finally {
    await literalOverride.dispose();
  }
});

test("missing credentials and blank inputs fail before contacting any server", async () => {
  const empty = makeWeb({});
  await expect(empty.web.search({ query: "q" }, "exa")).rejects.toThrow(
    "mcpServers.exa (EXA_API_KEY) or mcpServers.zai-search (ZAI_API_KEY)",
  );
  await expect(empty.web.read({ urls, provider: "zai" }, "exa")).rejects.toThrow(
    "mcpServers.zai-reader (ZAI_API_KEY)",
  );
  await expect(web.search({ query: " " }, "exa")).rejects.toThrow();
  await expect(web.read({ urls: [] }, "zai")).rejects.toThrow();
  await expect(web.read({ urls: ["one", " "] }, "zai")).rejects.toThrow();
  expect(starts).toEqual([]);
  await empty.dispose();
});

test("dispose aborts active search without starting fallback", async () => {
  const seen: string[] = [];
  using slow = Bun.serve({
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      seen.push(path);
      if (req.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      const msg = (await req.json()) as { id?: number; method: string };
      if (msg.method === "initialize") {
        return Response.json({
          jsonrpc: "2.0",
          id: msg.id,
          result: { protocolVersion: "2025-06-18", capabilities: {} },
        });
      }
      if (msg.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      await Bun.sleep(200);
      return Response.json({
        jsonrpc: "2.0",
        id: msg.id,
        result: { content: [{ type: "text", text: "late" }] },
      });
    },
  });
  const slowRig = makeWeb(keys, {
    exa: { type: "http", url: `${slow.url.origin}/exa`, headers: { "x-api-key": "$EXA_API_KEY" } },
    "zai-search": {
      type: "http",
      url: `${slow.url.origin}/search`,
      headers: { authorization: "Bearer $ZAI_API_KEY" },
    },
  });
  const pending = slowRig.web.search({ query: "q" }, "exa");
  await Bun.sleep(20);
  await slowRig.dispose();
  await expect(pending).rejects.toThrow();
  expect(seen.includes("/search")).toBe(false);
});
