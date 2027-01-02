import { VERSION } from "../shared/version.ts";
import { wire } from "../shared/wire.ts";
import type { ClientToolBridge, McpHandler, PanApi, Peers, SessionInfo } from "../types.ts";
import { ARENA_TOOLS } from "./arena.ts";
import { TOOLS, type ToolContext, type ToolDef } from "./tools.ts";

type Id = number | string;

export interface McpHttpOptions {
  clientTools?: ClientToolBridge;
  peers?: Peers;
  session?: (token: string) => SessionInfo | null;
  /** SSE keepalive / progress notification interval in ms (default 15_000) */
  keepaliveMs?: number;
}

interface McpParams {
  protocolVersion?: string;
  name?: string;
  arguments?: Record<string, unknown>;
  _meta?: { progressToken?: unknown };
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
  id: Id;
  method: string;
  params: Params;
  keepaliveMs: number;
}

const PROTOCOL_VERSION = "2025-06-18";
const SUPPORTED_VERSIONS = new Set([PROTOCOL_VERSION]);
const JSON_TYPE = "application/json";
const SSE_TYPE = "text/event-stream";
const KEEPALIVE_MS = 15_000;
const PARSE_ERROR = -32_700;
const INVALID_REQUEST = -32_600;
const METHOD_NOT_FOUND = -32_601;
const INTERNAL_ERROR = -32_603;

const ENCODER = new TextEncoder();
const KEEPALIVE = ENCODER.encode(": keepalive\n\n");

const BUILTINS = [...TOOLS, ...ARENA_TOOLS];
const BUILTIN_NAMES = new Set(BUILTINS.map((t) => t.name));

/** A tool as agents see it; `hosts` are the other machines they may use. */
function listing({ name, description, inputSchema, remote }: ToolDef, hosts: readonly string[]) {
  if (!remote || hosts.length === 0) {
    return { name, description, inputSchema };
  }
  const { note, host } = remote;
  const { properties } = inputSchema;
  const hostProp = { type: "string", enum: hosts, description: host };
  return {
    name,
    description: note ? `${description} ${note}` : description,
    inputSchema: host
      ? { ...inputSchema, properties: { ...properties, host: hostProp } }
      : inputSchema,
  };
}

function builtinTools(arena: boolean, ctx: ToolContext) {
  const base = arena ? BUILTINS : TOOLS;
  const provider = ctx.session?.(ctx.sessionToken)?.provider;
  return provider === "agy" ? base.filter((t) => t.name !== "update_steps") : base;
}

async function toolList(_params: Params, ctx: ToolContext) {
  const host = await ctx.api.hostInfo();
  const available = builtinTools(host.experimental.arena, ctx);
  const hosts = ctx.peers?.hosts ?? [];
  const builtin = available.map((tool) => listing(tool, hosts));
  const upstream = await ctx.api.mcpTools(ctx.signal);
  const client = ctx.clientTools?.list(ctx.sessionToken) ?? [];
  const names = new Set(client.map((tool) => tool.name));
  const relayed = [...upstream.filter((tool) => !names.has(tool.name)), ...client]
    .filter((tool) => !BUILTIN_NAMES.has(tool.name))
    .map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
  return { tools: [...builtin, ...relayed] };
}

function splitRelayTool(name: string) {
  const at = name.indexOf("__");
  if (at <= 0 || at + 2 >= name.length) {
    return null;
  }
  return { server: name.slice(0, at), tool: name.slice(at + 2) };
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

async function runTool(name: string, args: Record<string, unknown>, ctx: ToolContext) {
  const tool = builtinTools(true, ctx).find((t) => t.name === name);
  if (tool) {
    return { content: [{ type: "text", text: await tool.run(ctx, args) }] };
  }
  const { clientTools, sessionToken } = ctx;
  if (clientTools?.list(sessionToken).some((entry) => entry.name === name)) {
    return clientTools.call(sessionToken, name, args, ctx.signal);
  }
  const relay = splitRelayTool(name);
  if (relay) {
    return ctx.api.mcpCall({ ...relay, arguments: args }, ctx.signal);
  }
  throw new Error(`unknown tool ${name}`);
}

async function callTool(params: Params, ctx: ToolContext) {
  try {
    return await runTool(params?.name ?? "", params?.arguments ?? {}, ctx);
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
  ["tools/list", toolList],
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
  try {
    return { result: await method(params, ctx) };
  } catch (error) {
    return failure(INTERNAL_ERROR, error instanceof Error ? error.message : String(error));
  }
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

function sseMessage(payload: object) {
  return ENCODER.encode(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
}

function progressTokenOf(params: Params) {
  const token = params?._meta?.progressToken;
  return isId(token) ? token : null;
}

function heartbeatFrame(token: Id | null, tick: number) {
  if (token === null) {
    return KEEPALIVE;
  }
  return sseMessage({
    jsonrpc: "2.0",
    method: "notifications/progress",
    params: { progressToken: token, progress: tick },
  });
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
      safeEnqueue(controller, sseMessage({ jsonrpc: "2.0", id: spec.id, ...result }));
    }
  } finally {
    stop();
    safeClose(controller);
  }
}

function sseResponse(spec: StreamSpec) {
  let timer: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  let ticks = 0;
  const token = progressTokenOf(spec.params);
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
        ticks += 1;
        if (!closed && !safeEnqueue(controller, heartbeatFrame(token, ticks))) {
          stop();
        }
      }, spec.keepaliveMs);
      void finishSse(controller, { ...spec, ctx }, () => closed, stop);
    },
    cancel: stop,
  });
  return new Response(stream, { status: 200, headers: sseHeaders(spec.ctx.sessionToken) });
}

async function parseBody(request: Request) {
  try {
    return { ok: true as const, value: JSON.parse(await request.text()) as unknown };
  } catch {
    return { ok: false as const, value: undefined };
  }
}

async function dispatchPost(
  ctx: ToolContext,
  request: Request,
  parsed: unknown,
  keepaliveMs: number,
) {
  const { sessionToken } = ctx;
  const { id, method, params } = envelopeOf(parsed);
  const replyId = isId(id) ? id : null;
  if (typeof method !== "string" || (id !== undefined && replyId === null)) {
    return jsonRpc(replyId, failure(INVALID_REQUEST, "invalid request"), sessionToken, 400);
  }
  if (replyId === null) {
    return new Response(null, { status: 202, headers: { "mcp-session-id": sessionToken } });
  }
  if (acceptsSse(request)) {
    return sseResponse({ ctx, id: replyId, method, params, keepaliveMs });
  }
  return jsonRpc(replyId, await reply(ctx, method, params), sessionToken);
}

async function onPost(ctx: ToolContext, request: Request, keepaliveMs: number) {
  if (mediaType(request) !== JSON_TYPE) {
    return new Response(`expected ${JSON_TYPE}`, { status: 415 });
  }
  const body = await parseBody(request);
  if (!body.ok) {
    return jsonRpc(null, failure(PARSE_ERROR, "parse error"), ctx.sessionToken, 400);
  }
  return dispatchPost(ctx, request, body.value, keepaliveMs);
}

/** Streamable HTTP MCP handler (`POST` JSON/SSE, `DELETE` session end, `GET` 405) backed by `api`. */
export function mcpHttpHandler(api: PanApi, options?: McpHttpOptions): McpHandler {
  const { keepaliveMs = KEEPALIVE_MS, ...bridge } = options ?? {};
  return async (request, sessionToken) => {
    if (request.method === "POST") {
      const ctx = {
        api,
        sessionToken,
        self: `bridge:${sessionToken}`,
        signal: request.signal,
        ...bridge,
      };
      return onPost(ctx, request, keepaliveMs);
    }
    if (request.method === "DELETE") {
      return new Response(null, { status: 204 });
    }
    return new Response("method not allowed", { status: 405, headers: { allow: "POST, DELETE" } });
  };
}
