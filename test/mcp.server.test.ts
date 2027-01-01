import { afterAll, describe, expect, spyOn, test } from "bun:test";

import { INSTRUCTIONS_DEFAULTS } from "../src/core/config.ts";
import { Pan } from "../src/core/pan.ts";
import { mcpHttpHandler } from "../src/mcp/server.ts";
import { codexDriver } from "../src/providers/codex/index.ts";
import { wire } from "../src/shared/wire.ts";
import type { Driver, ProviderId } from "../src/types.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";
import { fakeCli } from "./fakes/harness.ts";

const codexCli = fakeCli("codex");

afterAll(codexCli.remove);

interface McpReply {
  jsonrpc?: string;
  id?: number | null;
  method?: string;
  params?: { progressToken?: string | number; progress?: number };
  result?: {
    protocolVersion?: string;
    instructions?: string;
    tools?: {
      name: string;
      description?: string;
      inputSchema?: { properties?: Record<string, unknown> };
    }[];
    content?: { type?: string; text?: string }[];
    isError?: boolean;
  };
  error?: { code: number; message?: string };
}

const fakeClassifier = {
  classify: async ({
    questions,
    model,
  }: {
    questions: Record<string, unknown>;
    model?: string;
  }) => ({
    model: model ?? "jev-test",
    answers: Object.fromEntries(
      Object.keys(questions).map((name) => [name, { type: "noul" as const, noul: 0.75 }]),
    ),
    usage: { inputTokens: 3, outputTokens: 1 },
  }),
};

const fakeWeb = {
  search: async (
    req: { query: string; objective?: string; provider?: "exa" | "zai" },
    primary: "exa" | "zai",
  ) => ({
    provider: req.provider ?? primary,
    text: `search:${req.provider ?? primary}:${req.query}:${req.objective ?? ""}`,
  }),
  read: async (req: { urls: string[]; provider?: "exa" | "zai" }, primary: "exa" | "zai") => ({
    provider: req.provider ?? primary,
    text: `read:${req.provider ?? primary}:${req.urls.join(",")}`,
  }),
  dispose: async () => undefined,
};

/** An in-process core with one running session, and that session's bridge token; `real` drivers replace fakes. */
async function rig(
  real: Partial<Record<ProviderId, Driver>> = {},
  extra: Partial<ConstructorParameters<typeof Pan>[0]> = {},
) {
  const { world, drivers } = fakeDrivers();
  const pan = new Pan({
    config: testConfig(tempHome()),
    drivers: { ...drivers, ...real },
    classifier: fakeClassifier,
    web: fakeWeb,
    bridge: (token) => ({
      url: "http://127.0.0.1:7433/mcp",
      headers: { "x-pan-session": token },
      instructions: "use pan",
    }),
    ...extra,
  });
  // FAST: the source's own turn is over before a tool call starts, so it can't cancel an ask_agents consult.
  const started = await pan.start({
    agents: [{ profile: "claude" }],
    cwd: "/work",
    text: "FAST source task",
  });
  const token = world.opened.at(-1)?.bridge?.headers["x-pan-session"] ?? "";
  return {
    world,
    pan,
    token,
    source: started.sessions[0]?.id ?? "",
    self: `bridge:${token}`,
    handle: mcpHttpHandler(pan),
  };
}

function post(body: string, accept = "application/json, text/event-stream") {
  return new Request("http://127.0.0.1:7433/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept },
    body,
  });
}

async function parseSse(response: Response): Promise<McpReply[]> {
  const text = await response.text();
  return text.split("\n\n").flatMap((chunk) =>
    chunk
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => wire<McpReply>(JSON.parse(line.slice(5).trim()))),
  );
}

async function send(
  handle: ReturnType<typeof mcpHttpHandler>,
  token: string,
  body: string,
  accept = "application/json, text/event-stream",
) {
  const response = await handle(post(body, accept), token);
  const type = response.headers.get("content-type") ?? "";
  if (type.includes("text/event-stream")) {
    return { response, replies: await parseSse(response) };
  }
  const text = await response.text();
  return { response, replies: text ? [wire<McpReply>(JSON.parse(text))] : [] };
}

function rpc(id: number, method: string, params: object = {}) {
  return JSON.stringify({ jsonrpc: "2.0", id, method, params });
}

function call(id: number, name: string, args: object) {
  return rpc(id, "tools/call", { name, arguments: args });
}

describe("MCP Streamable HTTP server", () => {
  test("streams SSE replies for text/event-stream Accept, JSON otherwise, and handles GET/DELETE", async () => {
    const { pan, token, handle } = await rig();
    const consult = spyOn(pan, "consult");
    const streamed = await send(
      handle,
      token,
      call(1, "ask_agents", { agents: ["codex"], question: "slow?" }),
    );
    expect(streamed.response.status).toBe(200);
    expect(streamed.response.headers.get("content-type")).toStartWith("text/event-stream");
    expect(streamed.response.headers.get("mcp-session-id")).toBe(token);
    expect(streamed.replies).toHaveLength(1);
    expect(streamed.replies[0]?.result?.content?.[0]?.text).toContain("## codex\n\ncodex heard:");
    expect(consult.mock.calls[0]?.[0]).toMatchObject({ withTurn: true });

    const plain = await send(handle, token, rpc(2, "ping"), "application/json");
    expect(plain.response.headers.get("content-type")).toStartWith("application/json");
    expect(plain.replies[0]?.result).toEqual({});

    const init = await send(handle, token, rpc(3, "initialize"), "application/json");
    expect(init.replies[0]?.result?.instructions).toBeUndefined();

    const get = await handle(new Request("http://127.0.0.1:7433/mcp", { method: "GET" }), token);
    expect(get.status).toBe(405);
    const del = await handle(new Request("http://127.0.0.1:7433/mcp", { method: "DELETE" }), token);
    expect(del.status).toBe(204);
  });

  test("unknown methods and malformed JSON get JSON-RPC errors; notifications return 202", async () => {
    const { token, handle } = await rig();
    const note = await send(
      handle,
      token,
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    );
    expect(note.response.status).toBe(202);
    expect(note.replies).toEqual([]);

    const cases: [string, number | null, number][] = [
      [rpc(1, "resources/list"), 1, -32_601],
      [JSON.stringify({ jsonrpc: "2.0", id: 2 }), 2, -32_600],
      [JSON.stringify({ jsonrpc: "2.0", id: {}, method: "ping" }), null, -32_600],
      ["{not json", null, -32_700],
      ["42", null, -32_600],
      ['"x"', null, -32_600],
      ["[1]", null, -32_600],
      ["null", null, -32_600],
    ];
    for (const [body, id, code] of cases) {
      const { replies } = await send(handle, token, body, "application/json");
      expect([replies[0]?.id, replies[0]?.error?.code]).toEqual([id, code]);
    }
  });

  test("read_session keeps the newest message's speaker and end when it alone is over max_chars", async () => {
    const { token, source, handle } = await rig();
    const read = async (max: number) => {
      const body = call(1, "read_session", { session_id: source, max_chars: max });
      const { replies } = await send(handle, token, body);
      return replies[0]?.result?.content?.[0]?.text ?? "";
    };
    const tail = await read(20);
    expect(tail).toStartWith("### Assistant\n…");
    expect(tail).toEndWith(" task");
    expect(tail.length).toBeLessThanOrEqual(20);
    expect(await read(0)).not.toContain("source task");
  });

  test('start_sessions starts a "self" agent on the caller\'s profile', async () => {
    const { pan, token, self, handle } = await rig();
    const { session } = await pan.detail(self);
    const agents = [{ profile: "self" }];
    const { replies } = await send(
      handle,
      token,
      call(1, "start_sessions", { agents, prompt: "side task" }),
    );
    expect(replies[0]?.result?.content?.[0]?.text).toStartWith(`${session.profile}: `);
  });

  test("every tool runs against the core as the calling session", async () => {
    const { world, pan, token, source, self, handle } = await rig();
    const requests = [
      rpc(1, "tools/list"),
      call(2, "list_sessions", {}),
      call(3, "read_session", { session_id: source }),
      call(4, "send_to_sessions", {
        session_ids: [source],
        text: "from a peer",
        images: ["shots/a.png", "/abs/b.png"],
      }),
      call(5, "start_sessions", {
        agents: [{ profile: "codex" }],
        prompt: "side task",
        cwd: "sub",
        images: ["c.png"],
      }),
      call(6, "handoff", { agent: "agy", instruction: "take over" }),
      call(7, "configure_session", { model: "opus" }),
      call(8, "configure_session", { session_id: source, effort: "low" }),
      call(10, "classify", { state: {}, questions: [{ type: "noul" }] }),
      call(9, "classify", {
        state: { message: "ship it" },
        questions: { approved: { type: "noul", instructions: "Does the user approve?" } },
      }),
      call(11, "classify", {
        state: "ship it",
        questions: { mood: { type: "choice", criteria: { positive: null, negative: null } } },
      }),
      call(12, "web_search", { query: "bun mcp", objective: "docs" }),
      call(13, "web_reader", { url: "https://example.com", urls: ["https://example.org"] }),
    ];
    const replies = (
      await Promise.all(requests.map(async (body) => (await send(handle, token, body)).replies))
    ).flat();
    const text = (id: number) => replies.find((r) => r.id === id)?.result?.content?.[0]?.text;
    expect(replies.find((r) => r.id === 1)?.result?.tools?.map((t) => t.name)).toEqual([
      "ask_agents",
      "handoff",
      "start_sessions",
      "list_sessions",
      "read_session",
      "search_transcripts",
      "send_to_sessions",
      "configure_session",
      "wait_sessions",
      "interrupt_session",
      "release_session",
      "show_review",
      "classify",
      "web_search",
      "web_reader",
    ]);
    expect(text(12)).toBe("search:exa:bun mcp:docs");
    expect(text(13)).toBe("read:exa:https://example.com,https://example.org");
    expect(text(10)).toStartWith("questions must name at least one");
    const tools = replies.find((r) => r.id === 1)?.result?.tools ?? [];
    const classifyProps = tools.find((t) => t.name === "classify")?.inputSchema?.properties;
    expect(classifyProps?.["state"]).toMatchObject({
      anyOf: [{ type: "string" }, { type: "object" }, { type: "array" }],
    });
    expect(JSON.parse(text(11) ?? "{}").answers).toEqual({ mood: { type: "noul", noul: 0.75 } });
    expect(JSON.parse(text(9) ?? "{}")).toEqual({
      model: "jev-test",
      answers: { approved: { type: "noul", noul: 0.75 } },
      usage: { inputTokens: 3, outputTokens: 1 },
    });
    expect(text(2)).toContain(source);
    expect(text(3)).toContain("source task");
    expect(text(4)).toBe(`Sent to ${source}.`);
    const peer = world.sent.find((s) => s.text === "from a peer");
    const selfCwd = (await pan.detail(self)).session.cwd;
    expect(peer?.images).toEqual([`${selfCwd}/shots/a.png`, "/abs/b.png"]);
    expect(world.sent.find((s) => s.text === "side task")?.images).toEqual([`${selfCwd}/c.png`]);
    expect(text(5)).toStartWith("codex: codex:");
    const child = text(5)?.split(": ")[1]?.split(" ")[0] ?? "";
    const started = (await pan.detail(child)).session;
    const sourceCwd = (await pan.detail(source)).session.cwd;
    expect(started).toMatchObject({ parentId: source, cwd: `${sourceCwd}/sub` });
    expect(text(5)).toContain(`(${sourceCwd}/sub)`);
    expect(text(6)).toStartWith("Started agy session agy:");
    expect([text(7), text(8)]).toEqual([
      "Set model opus from the next turn.",
      "Set effort low from the next turn.",
    ]);
    expect((await pan.detail(source)).session).toMatchObject({ model: "opus", effort: "low" });
  });

  test("start_sessions runs each agent's first prompt on its own model and effort, and refuses ones its profile doesn't offer", async () => {
    const { pan, token, handle } = await rig({ codex: codexDriver() });
    const start = async (agents: object[]) => {
      const { replies } = await send(
        handle,
        token,
        call(1, "start_sessions", { agents, prompt: "SETTINGS" }),
      );
      return replies[0]?.result?.content?.[0]?.text ?? "";
    };
    const started = await start([
      { profile: "codex", model: "gpt-other", effort: "low" },
      { profile: "claude" },
    ]);
    const codex = /^codex: (\S+)/mu.exec(started)?.[1] ?? "";
    const { replies } = await send(
      handle,
      token,
      call(2, "wait_sessions", { session_ids: [codex] }),
    );
    expect(replies[0]?.result?.content?.[0]?.text).toContain("\ngpt-other low ");
    const sent = (await pan.detail(codex)).items.filter((i) => i.kind === "user");
    expect(sent.map((i) => i.kind === "user" && i.text)).toEqual(["SETTINGS"]);
    expect(started).toMatch(/^claude: claude:/mu);

    expect(await start([{ profile: "codex", model: "astra-6.2" }])).toBe(
      "failed codex: codex has no model astra-6.2 (has: gpt-fake, gpt-other)",
    );
    expect(await start([{ profile: "codex", model: "gpt-other", effort: "turbo" }])).toBe(
      "failed codex: gpt-other has no effort turbo (has: low, high)",
    );
    await pan.dispose();
  });

  // its own core: the peer message above starts a turn on the source whose end would cancel the consult
  test("ask_agents without context sends only the question as the user turn", async () => {
    const { token, handle, world } = await rig();
    const { replies } = await send(
      handle,
      token,
      call(1, "ask_agents", { agents: ["all"], question: "opinions?", include_context: false }),
    );
    for (const agent of ["claude", "codex", "agy"]) {
      expect(replies[0]?.result?.content?.[0]?.text).toContain(
        `## ${agent}\n\n${agent} heard: opinions?`,
      );
    }
    const asked = world.sent.slice(-3).map((s) => s.text);
    expect(asked).toEqual(Array(3).fill("opinions?"));
    expect(world.opened.slice(-3).map((o) => o.systemPrompt)).toEqual(
      Array(3).fill(INSTRUCTIONS_DEFAULTS.ask),
    );
  });

  test("initialize negotiates to the supported protocol version instead of echoing unsupported ones", async () => {
    const { token, handle } = await rig();
    for (const asked of ["1999-01-01", "2025-03-26", "2025-06-18"]) {
      const { replies } = await send(
        handle,
        token,
        rpc(1, "initialize", { protocolVersion: asked }),
        "application/json",
      );
      expect(replies[0]?.result?.protocolVersion).toBe("2025-06-18");
    }
  });

  test("SSE responses flush headers immediately before a slow tool call completes", async () => {
    const { pan, token, handle } = await rig();
    let release = () => {};
    spyOn(pan, "sessions").mockImplementation(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return [];
    });
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) => handle(request, token),
    });
    try {
      const timeout = async () => {
        await Bun.sleep(300);
        return null;
      };
      const response = await Promise.race([
        fetch(server.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: call(1, "list_sessions", {}),
        }),
        timeout(),
      ]);
      expect(response).not.toBeNull();
      expect(response?.status).toBe(200);
      expect(response?.headers.get("content-type")).toStartWith("text/event-stream");
      release();
      const replies = await parseSse(response!);
      expect(replies[0]?.id).toBe(1);
    } finally {
      release();
      await server.stop(true);
    }
  });

  test("SSE streams emit MCP notifications/progress while a tool runs when _meta.progressToken is set", async () => {
    const { pan, token } = await rig();
    const handle = mcpHttpHandler(pan, { keepaliveMs: 20 });
    let release = () => {};
    spyOn(pan, "sessions").mockImplementation(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return [];
    });
    const body = rpc(7, "tools/call", {
      name: "list_sessions",
      arguments: {},
      _meta: { progressToken: "tok-7" },
    });
    const pending = send(handle, token, body);
    await Bun.sleep(65);
    release();
    const { replies } = await pending;
    const progress = replies.filter((r) => r.method === "notifications/progress");
    expect(progress.length).toBeGreaterThanOrEqual(2);
    expect(progress.map((r) => r.params)).toEqual(
      progress.map((_, i) => ({ progressToken: "tok-7", progress: i + 1 })),
    );
    expect(replies.at(-1)?.id).toBe(7);

    // Without _meta.progressToken, no progress notifications are emitted
    const plainPending = send(handle, token, call(8, "list_sessions", {}));
    await Bun.sleep(50);
    release();
    const plain = await plainPending;
    expect(plain.replies.filter((r) => r.method === "notifications/progress")).toHaveLength(0);
    expect(plain.replies).toHaveLength(1);
    expect(plain.replies[0]?.id).toBe(8);

    // Non-object agents entries fail with a clear validation error
    const badAgents = await send(
      handle,
      token,
      call(9, "start_sessions", { agents: [null], prompt: "hi" }),
      "application/json",
    );
    expect(badAgents.replies[0]?.result?.content?.[0]?.text).toContain("{profile");
    await pan.dispose();
  });

  test("relays real configured HTTP MCP servers through /mcp and switches web.provider live", async () => {
    using upstream = Bun.serve({
      port: 0,
      async fetch(req) {
        if (req.method === "DELETE") {
          return new Response(null, { status: 204 });
        }
        const msg = wire<{
          id?: number;
          method: string;
          params?: { name?: string; arguments?: Record<string, unknown> };
        }>(await req.json());
        if (msg.method === "initialize") {
          return Response.json(
            {
              jsonrpc: "2.0",
              id: msg.id,
              result: { protocolVersion: "2025-06-18", capabilities: {} },
            },
            { headers: { "mcp-session-id": "up-1" } },
          );
        }
        if (msg.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (msg.method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              tools: [
                { name: "lookup", description: "Look up docs", inputSchema: { type: "object" } },
              ],
            },
          });
        }
        const q = String(msg.params?.arguments?.["q"] ?? "");
        const isError = msg.params?.name === "fail";
        return Response.json({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            content: [{ type: "text", text: isError ? "upstream boom" : `docs:${q}` }],
            ...(isError ? { isError } : {}),
          },
        });
      },
    });
    const config = testConfig(tempHome(), {
      mcpServers: {
        exa: { type: "http", url: upstream.url.href },
        docs: { type: "http", url: upstream.url.href },
      },
    });
    const { pan, token, handle } = await rig({}, { config });
    const listed = await send(handle, token, rpc(1, "tools/list"), "application/json");
    const names = listed.replies[0]?.result?.tools?.map((t) => t.name) ?? [];
    expect(names).toContain("docs__lookup");
    expect(names).not.toContain("exa__lookup");
    const ok = await send(
      handle,
      token,
      call(2, "docs__lookup", { q: "relay" }),
      "application/json",
    );
    expect(ok.replies[0]?.result).toEqual({ content: [{ type: "text", text: "docs:relay" }] });
    const err = await send(handle, token, call(3, "docs__fail", {}), "application/json");
    expect(err.replies[0]?.result).toEqual({
      content: [{ type: "text", text: "upstream boom" }],
      isError: true,
    });
    const missing = await send(handle, token, call(4, "nope__ping", {}), "application/json");
    expect(missing.replies[0]?.result?.isError).toBe(true);
    await pan.settings({ "web.provider": "zai" });
    const zai = await send(
      handle,
      token,
      call(5, "web_search", { query: "hello" }),
      "application/json",
    );
    expect(zai.replies[0]?.result?.content?.[0]?.text).toBe("search:zai:hello:");
    const badNum = await send(
      handle,
      token,
      call(6, "web_search", { query: "hi", num_results: 0 }),
      "application/json",
    );
    expect(badNum.replies[0]?.result?.isError).toBe(true);
    const badUrls = await send(
      handle,
      token,
      call(7, "web_reader", { urls: [123] }),
      "application/json",
    );
    expect(badUrls.replies[0]?.result?.isError).toBe(true);
    await pan.dispose();
  });
});

test("session client tools take precedence over relays and preserve built-ins over SSE", async () => {
  const { pan, token } = await rig();
  const name = "vscode__symbols";
  const tool = {
    name,
    server: "vscode",
    tool: "symbols",
    description: "native",
    inputSchema: { type: "object", properties: {} },
  };
  spyOn(pan, "mcpTools").mockResolvedValue([{ ...tool, description: "relay" }]);
  const handle = mcpHttpHandler(pan, {
    clientTools: {
      list: (session) => (session === token ? [tool, { ...tool, name: "list_sessions" }] : []),
      call: async (session, toolName, args) => ({
        content: [{ type: "text", text: JSON.stringify([session, toolName, args]) }],
      }),
    },
  });
  try {
    const { replies } = await send(handle, token, rpc(1, "tools/list"));
    const tools = replies[0]!.result!.tools!;
    expect(tools.filter((t) => t.name === name)).toEqual([
      { name, description: "native", inputSchema: tool.inputSchema },
    ]);
    expect(tools.filter((t) => t.name === "list_sessions")).toHaveLength(1);
    const args = { query: "hello" };
    const run = await send(handle, token, call(2, name, args));
    expect(run.replies[0]?.result).toEqual({
      content: [{ type: "text", text: JSON.stringify([token, name, args]) }],
    });
  } finally {
    await pan.dispose();
  }
});

test("tools/list failures return the request id and internal error over JSON and SSE", async () => {
  const { pan, token, handle } = await rig();
  pan.mcpTools = async () => {
    throw new Error("host disposed");
  };
  for (const accept of ["application/json", "text/event-stream"]) {
    const { response, replies } = await send(handle, token, rpc(8, "tools/list"), accept);
    expect(response.status).toBe(200);
    expect(replies).toEqual([
      { jsonrpc: "2.0", id: 8, error: { code: -32603, message: "host disposed" } },
    ]);
  }
});

test("session tools reject invalid limits before looking up transcripts", async () => {
  const { pan, token, handle, source } = await rig();
  const detail = spyOn(pan, "detail");
  const list = await send(handle, token, call(1, "list_sessions", { limit: -1 }));
  const read = await send(
    handle,
    token,
    call(2, "read_session", { session_id: source, max_chars: "bad" }),
  );
  expect(list.replies[0]?.result).toMatchObject({
    isError: true,
    content: [{ text: "limit must be an integer >= 1" }],
  });
  expect(read.replies[0]?.result).toMatchObject({
    isError: true,
    content: [{ text: "max_chars must be an integer >= 1" }],
  });
  expect(detail).not.toHaveBeenCalled();
});

test("list_sessions leaves archived sessions out", async () => {
  const { pan, token, handle, source } = await rig();
  await pan.archive({ ids: [source], archived: true });
  const { replies } = await send(handle, token, call(1, "list_sessions", {}));
  expect(JSON.stringify(replies[0]?.result)).not.toContain(source);
});

test("starting and messaging a worker without images only reads the caller once for cwd", async () => {
  const { pan, token, handle, self } = await rig();
  const detail = spyOn(pan, "detail");
  const started = await send(
    handle,
    token,
    call(1, "start_sessions", { agents: [{ profile: "codex" }], prompt: "FAST worker" }),
  );
  const worker = (await pan.sessions()).find((session) => session.profile === "codex")!;
  expect(started.replies[0]?.result?.content?.[0]?.text).toContain(worker.id);
  const sent = await send(
    handle,
    token,
    call(2, "send_to_sessions", { session_ids: [worker.id], text: "FAST again", images: [] }),
  );
  expect(sent.replies[0]?.result?.content?.[0]?.text).toContain("Sent to");
  expect(detail.mock.calls.filter(([id]) => id === self)).toHaveLength(1);
});

test("MCP handoff accepts session_id to transfer a worker and workers mode on orchestrators", async () => {
  const { pan, token, handle, source, world } = await rig();
  try {
    const started = await send(
      handle,
      token,
      call(1, "start_sessions", { agents: [{ profile: "claude" }], prompt: "FAST worker work" }),
    );
    const workerId = /^claude: (\S+)/mu.exec(
      started.replies[0]?.result?.content?.[0]?.text ?? "",
    )?.[1];
    expect(workerId).toBeTruthy();
    await pan.release(workerId!);

    const handed = await send(
      handle,
      token,
      call(2, "handoff", {
        session_id: workerId,
        agent: "agy",
        instruction: "FAST continue detached worker",
      }),
    );
    const reply = handed.replies[0]?.result?.content?.[0]?.text ?? "";
    expect(handed.replies[0]?.result?.isError).not.toBe(true);
    const newId = /^Started agy session (\S+)/u.exec(reply)?.[1];
    expect(newId).toBeTruthy();
    expect((await pan.detail(newId!)).session.parentId).toBe(source);
    expect(world.sent.find((m) => `${m.provider}:${m.nativeId}` === newId)?.text).toContain(
      "FAST worker work",
    );

    for (const [id, badArgs] of [
      [3, { agent: "agy", instruction: "go", workers: true }],
      [4, { agent: "agy", instruction: "go", workers: null }],
      [5, { agent: "agy", instruction: "go", workers: "" }],
      [6, { agent: "agy", instruction: "go", session_id: 123 }],
      [7, { agent: "agy", instruction: "go", session_id: null }],
      [8, { agent: "agy" }],
      [9, { agent: "agy", instruction: 123 }],
    ] as const) {
      const bad = await send(handle, token, call(id, "handoff", badArgs));
      expect(bad.replies[0]?.result?.isError).toBe(true);
    }
  } finally {
    await pan.dispose();
  }
});

test("MCP session tools resolve unique short prefixes (including archived) and reject ambiguous, empty, or self short IDs", async () => {
  const { pan, token, handle, source, world } = await rig();
  try {
    const native = (id: string) => id.slice(id.indexOf(":") + 1);
    const sourceShort = native(source).slice(0, 6);
    const sourceProviderShort = `${source.slice(0, source.indexOf(":"))}:${sourceShort}`;

    // Seed two saved sessions with a shared prefix to test ambiguity and archived reads
    const saved = (id: string, title: string) => ({
      session: {
        nativeId: id,
        title,
        lastMessage: title,
        cwd: "/work",
        updatedAt: Date.now(),
        model: null,
        effort: null,
        context: null,
        busyElsewhere: false,
      },
      items: [{ id: `i-${id}`, kind: "assistant" as const, text: `reply-${id}`, at: Date.now() }],
    });
    world.saved.set("agy:0b23e5e6-1111", saved("0b23e5e6-1111", "archived target"));
    world.saved.set("codex:0b23e5aa-2222", saved("0b23e5aa-2222", "sibling target"));
    await pan.archive({ ids: ["agy:0b23e5e6-1111"], archived: true });

    // Bare short prefix and provider:prefix on read_session, including archived sessions
    const r1 = await send(handle, token, call(1, "read_session", { session_id: sourceShort }));
    expect(r1.replies[0]?.result?.isError).not.toBe(true);
    expect(r1.replies[0]?.result?.content?.[0]?.text).toContain("source task");

    const r2 = await send(
      handle,
      token,
      call(2, "read_session", { session_id: sourceProviderShort }),
    );
    expect(r2.replies[0]?.result?.content?.[0]?.text).toContain("source task");

    const rArchived = await send(
      handle,
      token,
      call(3, "read_session", { session_id: "0b23e5e6" }),
    );
    expect(rArchived.replies[0]?.result?.isError).not.toBe(true);
    expect(rArchived.replies[0]?.result?.content?.[0]?.text).toContain("reply-0b23e5e6-1111");

    // Ambiguous, unknown, and empty prefixes fail clearly
    const ambig = await send(handle, token, call(4, "read_session", { session_id: "0b23e5" }));
    expect(ambig.replies[0]?.result?.isError).toBe(true);
    expect(ambig.replies[0]?.result?.content?.[0]?.text).toContain("agy:0b23e5e6-1111");
    expect(ambig.replies[0]?.result?.content?.[0]?.text).toContain("codex:0b23e5aa-2222");

    const missing = await send(handle, token, call(5, "read_session", { session_id: "ffffff" }));
    expect(missing.replies[0]?.result?.isError).toBe(true);

    const empty = await send(handle, token, call(6, "read_session", { session_id: "" }));
    expect(empty.replies[0]?.result?.isError).toBe(true);

    // list_sessions search matches short ID prefix
    const listed = await send(handle, token, call(7, "list_sessions", { search: "0b23e5aa" }));
    expect(listed.replies[0]?.result?.content?.[0]?.text).toContain("codex:0b23e5aa-2222");

    // send_to_sessions, wait_sessions, configure_session, handoff, interrupt_session, release_session
    const started = await send(
      handle,
      token,
      call(8, "start_sessions", { agents: [{ profile: "codex" }], prompt: "FAST worker" }),
    );
    const workerId = /^codex: (\S+)/mu.exec(
      started.replies[0]?.result?.content?.[0]?.text ?? "",
    )?.[1]!;
    const workerShort = native(workerId).slice(0, 6);

    const sent = await send(
      handle,
      token,
      call(9, "send_to_sessions", { session_ids: [workerShort], text: "FAST ping" }),
    );
    expect(sent.replies[0]?.result?.isError).not.toBe(true);
    expect(sent.replies[0]?.result?.content?.[0]?.text).toContain(workerId);

    const waited = await send(
      handle,
      token,
      call(10, "wait_sessions", { session_ids: [workerShort] }),
    );
    expect(waited.replies[0]?.result?.isError).not.toBe(true);
    expect(waited.replies[0]?.result?.content?.[0]?.text).toContain(workerId);

    const cfg = await send(
      handle,
      token,
      call(11, "configure_session", { session_id: workerShort, effort: "low" }),
    );
    expect(cfg.replies[0]?.result?.isError).not.toBe(true);

    const handed = await send(
      handle,
      token,
      call(12, "handoff", { session_id: workerShort, agent: "agy", instruction: "FAST carry on" }),
    );
    expect(handed.replies[0]?.result?.isError).not.toBe(true);
    expect(handed.replies[0]?.result?.content?.[0]?.text).toContain(`${workerId}'s`);

    // Self-targeting via short ID is still forbidden on interrupt_session / release_session
    const selfStop = await send(
      handle,
      token,
      call(13, "interrupt_session", { session_id: sourceShort }),
    );
    expect(selfStop.replies[0]?.result?.isError).toBe(true);
    expect(selfStop.replies[0]?.result?.content?.[0]?.text).toContain("your own session");

    const selfRel = await send(
      handle,
      token,
      call(14, "release_session", { session_id: sourceShort }),
    );
    expect(selfRel.replies[0]?.result?.isError).toBe(true);
    expect(selfRel.replies[0]?.result?.content?.[0]?.text).toContain("your own session");

    const rel = await send(handle, token, call(15, "release_session", { session_id: workerShort }));
    expect(rel.replies[0]?.result?.isError).not.toBe(true);
    expect(rel.replies[0]?.result?.content?.[0]?.text).toContain(workerId);
  } finally {
    await pan.dispose();
  }
});
