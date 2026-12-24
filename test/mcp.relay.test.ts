import { expect, setSystemTime, spyOn, test } from "bun:test";

import { createMcpRelays, httpMcpClient, stdioMcpClient } from "../src/core/mcp-client.ts";
import { VERSION } from "../src/shared/version.ts";
import { wire } from "../src/shared/wire.ts";

interface Rpc {
  jsonrpc: string;
  method: string;
  id: number;
  params: unknown;
}

const inputSchema = { type: "object" };
const tool = { name: "echo", description: "Echo", inputSchema };
const result = {
  content: [
    { type: "text", text: "ok" },
    { type: "image", data: "png" },
  ],
};

function reply(id: number, value: unknown, session?: string) {
  const headers = new Headers();
  if (session) headers.set("mcp-session-id", session);
  return Response.json({ jsonrpc: "2.0", id, result: value }, { headers });
}

function events(id: number) {
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(
        new TextEncoder().encode(
          [
            ": keepalive",
            "",
            "event: message",
            'data:{"jsonrpc":"2.0","method":"notifications/progress"}',
            "",
            'data: {"jsonrpc":"2.0","id":-1,"result":{}}',
            "",
            `data:${JSON.stringify({ jsonrpc: "2.0", id, result })}`,
            "",
            "",
          ].join("\r\n"),
        ),
      );
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8" } });
}

class Endpoint {
  seen: Rpc[] = [];
  sessions: (string | null)[] = [];
  requests: Pick<Request, "method" | "url" | "headers">[] = [];
  starts = 0;
  failure = "";
  code = -32001;

  async fetch(req: Request) {
    this.requests.push({ method: req.method, url: req.url, headers: new Headers(req.headers) });
    this.sessions.push(req.headers.get("mcp-session-id"));
    if (req.method === "DELETE") return new Response(null, { status: 204 });
    const rpc = wire<Rpc>(await req.json());
    this.seen.push(rpc);
    const { method, id } = rpc;
    if (method === "initialize") {
      this.starts += 1;
      return reply(id, {}, `s${this.starts}`);
    }
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    if (this.failure === "404") return new Response("gone", { status: 404 });
    if (this.failure)
      return Response.json({
        jsonrpc: "2.0",
        id,
        error: { code: this.code, message: this.failure },
      });
    return method === "tools/list" ? reply(id, { tools: [tool] }) : events(id);
  }
}

function expectHandshake(endpoint: Endpoint) {
  expect(endpoint.starts).toBe(1);
  expect(endpoint.seen[0]).toMatchObject({
    jsonrpc: "2.0",
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "pan", version: VERSION },
    },
  });
  expect(endpoint.seen[1]?.method).toBe("notifications/initialized");
  expect(endpoint.sessions).toEqual([null, "s1", "s1", "s1", "s1"]);
  expect(endpoint.requests.at(-1)?.method).toBe("DELETE");
}

test("HTTP initializes once, expands templates and selects the matching event before EOF", async () => {
  const endpoint = new Endpoint();
  using server = Bun.serve({ port: 0, fetch: (req) => endpoint.fetch(req) });
  const client = httpMcpClient(
    {
      type: "http",
      url: "$BASE?token=${TOKEN}",
      headers: { authorization: "Bearer $TOKEN" },
    },
    { BASE: server.url.href, TOKEN: "secret" },
  );
  expect(endpoint.seen).toHaveLength(0);
  const [tools, response] = await Promise.all([
    client.listTools(),
    client.callTool("echo", { x: 1 }),
  ]);
  expect(tools).toEqual([tool]);
  expect(response).toEqual(result);
  await client.close();
  expectHandshake(endpoint);
  expect(endpoint.seen.find((rpc) => rpc.method === "tools/call")?.params).toEqual({
    name: "echo",
    arguments: { x: 1 },
  });
  for (const req of endpoint.requests) {
    expect(new URL(req.url).search).toBe("?token=secret");
    expect(req.headers.get("authorization")).toBe("Bearer secret");
    if (req.method === "POST") {
      expect(req.headers.get("content-type")).toBe("application/json");
      expect(req.headers.get("accept")).toBe("application/json, text/event-stream");
    }
  }
});

test("HTTP retries an expired session once on 404, and never replays JSON-RPC errors", async () => {
  const endpoint = new Endpoint();
  using server = Bun.serve({
    port: 0,
    fetch(req) {
      endpoint.failure = req.headers.get("mcp-session-id") === "s1" ? "404" : "";
      return endpoint.fetch(req);
    },
  });
  const client = httpMcpClient({ type: "http", url: server.url.href });
  expect(await client.listTools()).toEqual([tool]);
  expect(endpoint.sessions).toEqual([null, "s1", "s1", null, "s2", "s2"]);
  expect(endpoint.requests.at(-1)?.headers.get("mcp-protocol-version")).toBe("2025-06-18");
  await client.close();
  expect(endpoint.sessions.at(-1)).toBe("s2");

  const rpcErr = new Endpoint();
  rpcErr.failure = "Invalid session parameter";
  using errServer = Bun.serve({ port: 0, fetch: (req) => rpcErr.fetch(req) });
  const c2 = httpMcpClient({ type: "http", url: errServer.url.href });
  await expect(c2.callTool("edit", {})).rejects.toThrow("Invalid session parameter");
  expect(rpcErr.seen.filter((item) => item.method === "tools/call")).toHaveLength(1);
  await c2.close();
});

test("persistent session failure stops after the second attempt", async () => {
  const endpoint = new Endpoint();
  endpoint.failure = "404";
  using server = Bun.serve({ port: 0, fetch: (req) => endpoint.fetch(req) });
  const client = httpMcpClient({ type: "http", url: server.url.href });
  await expect(client.listTools()).rejects.toThrow("404");
  expect(endpoint.starts).toBe(2);
  await client.close();
});

test("a tool's own RPC error code 404 does not replay the call", async () => {
  const endpoint = new Endpoint();
  endpoint.code = 404;
  endpoint.failure = "document not found";
  using server = Bun.serve({ port: 0, fetch: (req) => endpoint.fetch(req) });
  const client = httpMcpClient({ type: "http", url: server.url.href });
  await expect(client.callTool("edit", {})).rejects.toThrow("document not found");
  await client.close();
  expect(endpoint.seen.filter((item) => item.method === "tools/call")).toHaveLength(1);
});

const child = `
let initialized = 0;
let ready = false;
function respond(id, method, params) {
  const text = [params?.arguments?.value, process.env.TEST_KEY, initialized, ready, process.pid].join("/");
  const result = method === "tools/list" ? { tools: [${JSON.stringify(tool)}] } : { content: [{ type: "text", text }] };
  process.stdout.write("debug\\n");
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/message" }) + "\\n");
  const response = JSON.stringify({ jsonrpc: "2.0", id, result });
  setTimeout(() => process.stdout.write(response + "\\n"), params?.name === "slow" ? 30 : 0);
}
for await (const line of console) {
  if (!line) break;
  const { method, id, params } = JSON.parse(line);
  if (method === "initialize") initialized += 1;
  if (method === "notifications/initialized") ready = true;
  if (params?.name === "crash") process.exit(1);
  if (id && params?.name !== "hang") respond(id, method, params);
}`;

test("stdio correlates concurrent calls and restarts after rejecting all requests on exit", async () => {
  const client = stdioMcpClient(
    {
      type: "stdio",
      command: process.execPath,
      args: ["-e", child],
      env: { TEST_KEY: "${TOKEN}" },
    },
    { TOKEN: "secret" },
  );
  try {
    const [tools, slow, fast] = await Promise.all([
      client.listTools(),
      client.callTool("slow", { value: "first" }),
      client.callTool("fast", { value: "second" }),
    ]);
    expect(tools).toEqual([tool]);
    const pid = slow.content[0]?.text?.split("/").at(-1);
    expect(slow.content[0]?.text).toBe(`first/secret/1/true/${pid}`);
    expect(fast.content[0]?.text).toBe(`second/secret/1/true/${pid}`);
    const pending = await Promise.allSettled([
      client.callTool("hang", {}),
      client.callTool("crash", {}),
    ]);
    expect(pending.map((item) => item.status)).toEqual(["rejected", "rejected"]);
    const restarted = await client.callTool("fast", { value: "second" });
    expect(restarted.content[0]?.text).not.toBe(fast.content[0]?.text);
    const nextPid = Number(restarted.content[0]?.text?.split("/").at(-1));
    await client.close();
    expect(() => process.kill(nextPid, 0)).toThrow();
  } finally {
    await client.close();
  }
});

function pairedServer(first: Endpoint, second: Endpoint) {
  const waiting: (() => void)[] = [];
  return Bun.serve({
    port: 0,
    async fetch(req) {
      const endpoint = new URL(req.url).pathname === "/first" ? first : second;
      if (!endpoint.starts) {
        await new Promise<void>((resolve) => {
          waiting.push(resolve);
          if (waiting.length === 2) for (const done of waiting) done();
        });
      }
      return endpoint.fetch(req);
    },
  });
}

test("relays discover in parallel, skip a failed server for a minute, route calls and dispose sessions", async () => {
  const first = new Endpoint();
  const second = new Endpoint();
  second.failure = "unavailable";
  using server = pairedServer(first, second);
  const pool = createMcpRelays({
    first: { type: "http", url: `${server.url}first` },
    second: { type: "http", url: `${server.url}second` },
  });
  const tools = await pool.listTools(AbortSignal.timeout(2000));
  expect(tools).toEqual([
    {
      name: "first__echo",
      server: "first",
      tool: "echo",
      description: "[first] Echo",
      inputSchema,
    },
  ]);
  second.failure = "";
  expect((await pool.listTools()).map((item) => item.name)).toEqual(["first__echo"]);
  setSystemTime(Date.now() + 61_000);
  expect((await pool.listTools()).map((item) => item.name)).toEqual([
    "first__echo",
    "second__echo",
  ]);
  setSystemTime();
  expect(first.seen.filter((item) => item.method === "tools/list")).toHaveLength(1);
  expect(second.seen.filter((item) => item.method === "tools/list")).toHaveLength(2);
  expect(await pool.callTool({ server: "second", tool: "echo", arguments: {} })).toEqual(result);
  expect(second.seen.at(-1)?.method).toBe("tools/call");
  await expect(pool.callTool({ server: "unknown", tool: "echo", arguments: {} })).rejects.toThrow(
    'unknown MCP server "unknown"',
  );
  await pool.dispose();
  expect([first, second].map((endpoint) => endpoint.requests.at(-1)?.method)).toEqual([
    "DELETE",
    "DELETE",
  ]);
});

test("a cancelled discovery or a new config does not keep a relay skipped", async () => {
  const endpoint = new Endpoint();
  using server = Bun.serve({ port: 0, fetch: (req) => endpoint.fetch(req) });
  const pool = createMcpRelays({ mail: { type: "http", url: `${server.url}` } });
  expect(await pool.listTools(AbortSignal.abort())).toEqual([]);
  expect(await pool.listTools()).toHaveLength(1);

  await Promise.all(pool.replace({ mail: { type: "http", url: `${server.url}v2` } }));
  endpoint.failure = "unavailable";
  expect(await pool.listTools()).toEqual([]);
  endpoint.failure = "";
  expect(await pool.listTools()).toEqual([]);
  await Promise.all(pool.replace({ mail: { type: "http", url: `${server.url}v3` } }));
  expect(await pool.listTools()).toHaveLength(1);
  await pool.dispose();
});

test("aborting a caller during initialization leaves concurrent callers connected", async () => {
  const endpoint = new Endpoint();
  const controller = new AbortController();
  using server = Bun.serve({
    port: 0,
    fetch(req) {
      controller.abort(new Error("cancelled"));
      return endpoint.fetch(req);
    },
  });
  const client = httpMcpClient({ type: "http", url: server.url.href });
  const first = client.listTools(controller.signal);
  const second = client.listTools();
  const [cancelled, completed] = await Promise.allSettled([first, second]);
  expect(cancelled.status).toBe("rejected");
  expect(completed).toEqual({ status: "fulfilled", value: [tool] });
  expect(endpoint.starts).toBe(1);
  await client.close();
});

test("aborting a streaming call leaves its session available for the next request", async () => {
  const endpoint = new Endpoint();
  const controller = new AbortController();
  using server = Bun.serve({
    port: 0,
    fetch(req) {
      if (
        endpoint.seen.at(-1)?.method === "notifications/initialized" &&
        !controller.signal.aborted
      ) {
        setTimeout(() => controller.abort(new Error("cancelled")), 20);
        return events(-2);
      }
      return endpoint.fetch(req);
    },
  });
  const client = httpMcpClient({ type: "http", url: server.url.href });
  await expect(client.callTool("slow", {}, controller.signal)).rejects.toThrow();
  expect(await client.listTools()).toEqual([tool]);
  expect(endpoint.starts).toBe(1);
  await client.close();
});

test("stdio close stops a server that ignores EOF and SIGTERM", async () => {
  const stubborn = `process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); ${child}`;
  const client = stdioMcpClient({
    type: "stdio",
    command: process.execPath,
    args: ["-e", stubborn],
  });
  const response = await client.callTool("echo", {});
  const pid = Number(response.content[0]?.text?.split("/").at(-1));
  await client.close();
  expect(pid).toBeGreaterThan(0);
  expect(() => process.kill(pid, 0)).toThrow();
});

test("HTTP refuses cross-origin redirects, paginates tools/list, ignores server-initiated pings, and refreshes relay cache on new session", async () => {
  const leaked: string[] = [];
  using sink = Bun.serve({
    port: 0,
    fetch(req) {
      leaked.push(req.headers.get("x-api-key") ?? "");
      return Response.json({});
    },
  });
  using redirector = Bun.serve({
    port: 0,
    fetch: () => Response.redirect(sink.url.href, 307),
  });
  const redirectClient = httpMcpClient({
    type: "http",
    url: redirector.url.href,
    headers: { "x-api-key": "top-secret" },
  });
  await expect(redirectClient.listTools()).rejects.toThrow("cross-origin redirect refused");
  expect(leaked).toEqual([]);

  let sessionNum = 0;
  let expiredOnce = false;
  using paged = Bun.serve({
    port: 0,
    async fetch(req) {
      if (req.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      const msg = (await req.json()) as {
        id?: number;
        method: string;
        params?: { cursor?: string };
      };
      if (msg.method === "initialize") {
        sessionNum += 1;
        return Response.json(
          {
            jsonrpc: "2.0",
            id: msg.id,
            result: { protocolVersion: "2025-06-18", capabilities: {} },
          },
          { headers: { "mcp-session-id": `s${sessionNum}` } },
        );
      }
      if (msg.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (msg.method === "tools/call" && !expiredOnce) {
        expiredOnce = true;
        return new Response("gone", { status: 404 });
      }
      if (msg.method === "tools/call") {
        const body = [
          `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, method: "ping" })}\n\n`,
          `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\n\n`,
        ].join("");
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      }
      const suffix = sessionNum > 1 ? "v2" : "v1";
      const page = msg.params?.cursor
        ? { tools: [{ name: `t2_${suffix}`, description: "two", inputSchema: {} }] }
        : {
            tools: [{ name: `t1_${suffix}`, description: "one", inputSchema: {} }],
            nextCursor: "p2",
          };
      return Response.json({ jsonrpc: "2.0", id: msg.id, result: page });
    },
  });
  const relays = createMcpRelays({ api: { type: "http", url: paged.url.href } });
  try {
    expect((await relays.listTools()).map((t) => t.name)).toEqual(["api__t1_v1", "api__t2_v1"]);
    expect(await relays.callTool({ server: "api", tool: "t1_v1", arguments: {} })).toEqual(result);
    expect((await relays.listTools()).map((t) => t.name)).toEqual(["api__t1_v2", "api__t2_v2"]);
  } finally {
    await relays.dispose();
  }
});

test("HTTP rejects failed notifications/initialized and cleans up the session", async () => {
  const deleted: string[] = [];
  using badInit = Bun.serve({
    port: 0,
    async fetch(req) {
      if (req.method === "DELETE") {
        deleted.push(req.headers.get("mcp-session-id") ?? "");
        return new Response(null, { status: 204 });
      }
      const msg = (await req.json()) as { id?: number; method: string };
      if (msg.method === "initialize") {
        return Response.json(
          {
            jsonrpc: "2.0",
            id: msg.id,
            result: { protocolVersion: "2025-06-18", capabilities: {} },
          },
          { headers: { "mcp-session-id": "s-bad" } },
        );
      }
      return new Response("init rejected", { status: 500 });
    },
  });
  const client = httpMcpClient({ type: "http", url: badInit.url.href });
  await expect(client.listTools()).rejects.toThrow("500");
  expect(deleted).toEqual(["s-bad"]);
  await client.close();
});

test("stdio ignores server-initiated requests and sends notifications/cancelled on abort", async () => {
  const cancelChild = `
    let cancelled = [];
    for await (const line of console) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.method === "initialize") {
        console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: {} } }));
      } else if (msg.method === "notifications/cancelled") {
        cancelled.push(msg.params.requestId);
      } else if (msg.method === "tools/call" && msg.params.name === "check") {
        console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, method: "ping" }));
        console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify(cancelled) }] } }));
      }
    }
  `;
  const client = stdioMcpClient({
    type: "stdio",
    command: process.execPath,
    args: ["-e", cancelChild],
  });
  try {
    const ac = new AbortController();
    const pending = client.callTool("hang", {}, ac.signal);
    await Bun.sleep(30);
    ac.abort(new Error("stop"));
    await expect(pending).rejects.toThrow("stop");
    await Bun.sleep(20);
    const check = await client.callTool("check", {});
    expect(JSON.parse(check.content[0]?.text ?? "[]")).toHaveLength(1);
  } finally {
    await client.close();
  }
});

test("HTTP rejects an unfinished SSE event larger than 16 MiB", async () => {
  using server = Bun.serve({
    port: 0,
    fetch: () =>
      new Response("data:" + "a".repeat(16 * 1024 * 1024), {
        headers: { "content-type": "text/event-stream" },
      }),
  });
  const client = httpMcpClient({ type: "http", url: server.url.href });
  try {
    await expect(client.listTools()).rejects.toThrow("16 MiB");
  } finally {
    await client.close();
  }
});

test("HTTP matches SSE replies across split line endings and UTF-8 characters", async () => {
  const value = { content: [{ type: "text", text: "🔎" }] };
  const message = JSON.stringify({ jsonrpc: "2.0", id: 2, result: value });
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of Buffer.from(`: keepalive\n\ndata: ${message}\r\n\r\n`)) {
        controller.enqueue(Uint8Array.of(byte));
      }
    },
  });
  const headers = { "content-type": "text/event-stream" };
  const fetch = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(reply(1, {}))
    .mockResolvedValueOnce(new Response(null, { status: 202 }))
    .mockResolvedValueOnce(new Response(body, { headers }));
  const client = httpMcpClient({ type: "http", url: "https://example.test" });
  try {
    expect(await client.callTool("echo", {})).toEqual(value);
  } finally {
    fetch.mockRestore();
    await client.close();
  }
});
