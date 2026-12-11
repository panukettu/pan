import { VERSION } from "../shared/version.ts";
import { wire } from "../shared/wire.ts";
import type { McpHandler, PanApi } from "../types.ts";
import { TOOLS, type ToolContext } from "./tools.ts";

type Id = number | string;

interface McpParams {
  protocolVersion?: string;
  name?: string;
  arguments?: Record<string, unknown>;
}

type Params = McpParams | undefined;

interface Envelope {
  id?: unknown;
  method?: unknown;
  params?: McpParams;
}

type Reply = { result: unknown } | { error: { code: number; message: string } };

interface StreamSpec {
  ctx: ToolContext;
  sessionToken: string;
  id: Id;
  method: string;
  params: Params;
}

const PROTOCOL_VERSION = "2025-06-18";
const SUPPORTED_VERSIONS = new Set([PROTOCOL_VERSION]);
const JSON_TYPE = "application/json";
const SSE_TYPE = "text/event-stream";
const KEEPALIVE_MS = 15_000;
const PARSE_ERROR = -32_700;
const INVALID_REQUEST = -32_600;
const METHOD_NOT_FOUND = -32_601;

const ENCODER = new TextEncoder();
const KEEPALIVE = ENCODER.encode(": keepalive\n\n");

function toolList() {
  return {
    tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
  };
}

async function initialize(params: Params) {
  const requested = params?.protocolVersion;
  const protocolVersion =
    requested && SUPPORTED_VERSIONS.has(requested) ? requested : PROTOCOL_VERSION;
  return Promise.resolve({
    protocolVersion,
    capabilities: { tools: {} },
    serverInfo: { name: "pan", version: VERSION },
  });
}

async function callTool(params: Params, ctx: ToolContext) {
  const tool = TOOLS.find((t) => t.name === params?.name);
  try {
    if (!tool) {
      throw new Error(`unknown tool ${params?.name}`);
    }
    return { content: [{ type: "text", text: await tool.run(ctx, params?.arguments ?? {}) }] };
  } catch (error) {
    return {
      content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
      isError: true,
    };
  }
}

const METHODS = new Map<string, (params: Params, ctx: ToolContext) => Promise<unknown>>([
  ["initialize", initialize],
  ["ping", async () => Promise.resolve({})],
  ["tools/list", async () => Promise.resolve(toolList())],
  ["tools/call", callTool],
]);

function failure(code: number, message: string): Reply {
  return { error: { code, message } };
}

async function reply(ctx: ToolContext, name: string, params: Params): Promise<Reply> {
  const method = METHODS.get(name);
  if (!method) {
    return failure(METHOD_NOT_FOUND, `method not found: ${name}`);
  }
  return { result: await method(params, ctx) };
}

function envelopeOf(message: unknown): Envelope {
  const isObject = typeof message === "object" && message !== null && !Array.isArray(message);
  return isObject ? wire<Envelope>(message) : {};
}

function isId(id: unknown): id is Id {
  return typeof id === "string" || typeof id === "number";
}

function mediaType(request: Request) {
  const [type = ""] = (request.headers.get("content-type") ?? "").split(";");
  return type.trim().toLowerCase();
}

function acceptsSse(request: Request) {
  return (request.headers.get("accept") ?? "").toLowerCase().includes(SSE_TYPE);
}

function jsonRpc(id: Id | null, message: Reply, sessionToken: string, status = 200) {
  return Response.json(
    { jsonrpc: "2.0", id, ...message },
    { status, headers: { "mcp-session-id": sessionToken } },
  );
}

function safeEnqueue(controller: ReadableStreamDefaultController<Uint8Array>, data: Uint8Array) {
  try {
    controller.enqueue(data);
    return true;
  } catch {
    return false;
  }
}

function safeClose(controller: ReadableStreamDefaultController<Uint8Array>) {
  try {
    controller.close();
  } catch {
    // stream already closed or cancelled
  }
}

function sseHeaders(sessionToken: string) {
  return {
    "content-type": SSE_TYPE,
    "cache-control": "no-cache",
    "mcp-session-id": sessionToken,
  };
}

async function finishSse(
  controller: ReadableStreamDefaultController<Uint8Array>,
  spec: StreamSpec,
  isClosed: () => boolean,
  stop: () => void,
) {
  try {
    const result = await reply(spec.ctx, spec.method, spec.params);
    if (!isClosed()) {
      const payload = JSON.stringify({ jsonrpc: "2.0", id: spec.id, ...result });
      safeEnqueue(controller, ENCODER.encode(`event: message\ndata: ${payload}\n\n`));
    }
  } finally {
    stop();
    safeClose(controller);
  }
}

function sseResponse(spec: StreamSpec) {
  let timer: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  const abort = new AbortController();
  const signal = spec.ctx.signal ? AbortSignal.any([spec.ctx.signal, abort.signal]) : abort.signal;
  const ctx: ToolContext = { ...spec.ctx, signal };
  const stop = () => {
    closed = true;
    clearInterval(timer);
    abort.abort(new Error("MCP stream disconnected"));
  };
  const stream = new ReadableStream<Uint8Array>({
    start: (controller) => {
      safeEnqueue(controller, KEEPALIVE);
      timer = setInterval(() => {
        if (!closed && !safeEnqueue(controller, KEEPALIVE)) {
          stop();
        }
      }, KEEPALIVE_MS);
      void finishSse(controller, { ...spec, ctx }, () => closed, stop);
    },
    cancel: stop,
  });
  return new Response(stream, { status: 200, headers: sseHeaders(spec.sessionToken) });
}

async function parseBody(request: Request) {
  try {
    return { ok: true as const, value: JSON.parse(await request.text()) as unknown };
  } catch {
    return { ok: false as const, value: undefined };
  }
}

async function dispatchPost(api: PanApi, request: Request, sessionToken: string, parsed: unknown) {
  const { id, method, params } = envelopeOf(parsed);
  const replyId = isId(id) ? id : null;
  if (typeof method !== "string" || (id !== undefined && replyId === null)) {
    return jsonRpc(replyId, failure(INVALID_REQUEST, "invalid request"), sessionToken, 400);
  }
  if (replyId === null) {
    return new Response(null, { status: 202, headers: { "mcp-session-id": sessionToken } });
  }
  const ctx: ToolContext = { api, self: `bridge:${sessionToken}`, signal: request.signal };
  if (acceptsSse(request)) {
    return sseResponse({ ctx, sessionToken, id: replyId, method, params });
  }
  return jsonRpc(replyId, await reply(ctx, method, params), sessionToken);
}

async function onPost(api: PanApi, request: Request, sessionToken: string) {
  if (mediaType(request) !== JSON_TYPE) {
    return new Response(`expected ${JSON_TYPE}`, { status: 415 });
  }
  const body = await parseBody(request);
  if (!body.ok) {
    return jsonRpc(null, failure(PARSE_ERROR, "parse error"), sessionToken, 400);
  }
  return dispatchPost(api, request, sessionToken, body.value);
}

/** Streamable HTTP MCP handler (`POST` JSON/SSE, `DELETE` session end, `GET` 405) backed by `api`. */
export function mcpHttpHandler(api: PanApi): McpHandler {
  return async (request, sessionToken) => {
    if (request.method === "POST") {
      return onPost(api, request, sessionToken);
    }
    if (request.method === "DELETE") {
      return new Response(null, { status: 204 });
    }
    return new Response("method not allowed", { status: 405, headers: { allow: "POST, DELETE" } });
  };
}
