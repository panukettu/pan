import { afterAll, afterEach, expect, test } from "bun:test";

import { createWebService } from "../src/core/web.ts";
import { wire } from "../src/shared/wire.ts";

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
const options = {
  exaUrl: `${server.url}exa`,
  zaiSearchUrl: `${server.url}search`,
  zaiReaderUrl: `${server.url}reader`,
};
let web = createWebService({ ...options, env: keys });

afterAll(async () => server.stop(true));
afterEach(async () => {
  await web.dispose();
  web = createWebService({ ...options, env: keys });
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
  await web.dispose();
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
    /zai tool failed.*exa unavailable/s,
  );
});

test("only configured providers participate, and an explicit choice needs its own key", async () => {
  const service = createWebService({
    ...options,
    env: { EXA_API_KEY: " ", ZAI_API_KEY: keys.ZAI_API_KEY },
  });
  try {
    expect((await service.search({ query: "q" }, "exa")).provider).toBe("zai");
    await expect(service.read({ urls, provider: "exa" }, "zai")).rejects.toThrow(
      "needs EXA_API_KEY",
    );
    expect(starts).toEqual(["/search"]);
  } finally {
    await service.dispose();
  }
});

test("missing credentials and blank inputs fail before contacting any server", async () => {
  const empty = createWebService({ ...options, env: {} });
  await expect(empty.search({ query: "q" }, "exa")).rejects.toThrow(
    "needs EXA_API_KEY or ZAI_API_KEY",
  );
  await expect(empty.read({ urls, provider: "zai" }, "exa")).rejects.toThrow("needs ZAI_API_KEY");
  await expect(web.search({ query: " " }, "exa")).rejects.toThrow();
  await expect(web.read({ urls: [] }, "zai")).rejects.toThrow();
  await expect(web.read({ urls: ["one", " "] }, "zai")).rejects.toThrow();
  expect(starts).toEqual([]);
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
  const service = createWebService({
    env: keys,
    exaUrl: `${slow.url.origin}/exa`,
    zaiSearchUrl: `${slow.url.origin}/search`,
    zaiReaderUrl: `${slow.url.origin}/reader`,
  });
  const pending = service.search({ query: "q" }, "exa");
  await Bun.sleep(20);
  await service.dispose();
  await expect(pending).rejects.toThrow();
  expect(seen.includes("/search")).toBe(false);
});
