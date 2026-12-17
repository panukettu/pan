import type { ServerWebSocket } from "bun";

import type { Pan } from "../core/pan.ts";
import { isMethod, parseFrame } from "../shared/methods.ts";
import { wire } from "../shared/wire.ts";
import type {
  AskResult,
  EventFilter,
  McpHandler,
  RpcRequest,
  ServeOptions,
  StreamCursor,
} from "../types.ts";
import { authorized, upgradeHeaders } from "./auth.ts";
import { hostAllowed, originAllowed, preflight, withCors } from "./origin.ts";
import { join, leave, sendFrame, type SocketData, type Stream, streamOf } from "./stream.ts";

const HEARTBEAT_MS = 10_000;
const JSON_TYPE = "application/json";

interface Host {
  pan: Pan;
  token: string;
  heartbeatMs: number;
  stream: Stream;
  mcp?: McpHandler;
}

type Upgrader = Bun.Server<SocketData>;

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

async function call(pan: Pan, method: unknown, params: unknown): Promise<unknown> {
  if (!isMethod(method)) {
    throw new Error(`unknown method ${String(method)}`);
  }
  const args: unknown[] = Array.isArray(params) ? params : [];
  const fn = wire<(...a: unknown[]) => Promise<unknown>>(pan[method]);
  return await fn.apply(pan, args);
}

async function discardUndelivered(pan: Pan, request: RpcRequest<"ask">, result: AskResult) {
  const [ask] = request.params;
  if (result.id && ask.discardIfUndelivered === true) {
    await pan.discard(result.id);
  }
}

async function onMessage(pan: Pan, ws: ServerWebSocket<SocketData>, raw: string | Buffer) {
  const frame = parseFrame(String(raw));
  if (!frame) {
    return;
  }
  const request = wire<RpcRequest>(frame);
  try {
    const result = (await call(pan, request.method, request.params)) ?? null;
    const sent = sendFrame(ws, { id: request.id, result });
    if (sent === 0 && request.method === "ask") {
      await discardUndelivered(pan, wire<RpcRequest<"ask">>(request), wire<AskResult>(result));
    }
  } catch (error) {
    sendFrame(ws, { id: request.id, error: errorText(error) });
  }
}

function mediaType(request: Request) {
  const [type = ""] = (request.headers.get("content-type") ?? "").split(";");
  return type.trim().toLowerCase();
}

async function onHttp(pan: Pan, request: Request, method: string) {
  if (request.method !== "POST") {
    return new Response("method not allowed", { status: 405, headers: { allow: "POST" } });
  }
  if (mediaType(request) !== JSON_TYPE) {
    return new Response(`expected ${JSON_TYPE}`, { status: 415 });
  }
  try {
    return Response.json({ result: (await call(pan, method, await request.json())) ?? null });
  } catch (error) {
    return Response.json({ error: errorText(error) }, { status: 400 });
  }
}

/** `events`: `all` (default), `none`, or comma-separated session ids. */
function filterOf(param: string | null): EventFilter {
  if (param === null || param === "all" || param === "none") {
    return param ?? "all";
  }
  return param.split(",").filter(Boolean);
}

function resumeOf(url: URL): StreamCursor | null {
  const epoch = url.searchParams.get("epoch");
  const seq = Number(url.searchParams.get("since"));
  return epoch && Number.isSafeInteger(seq) ? { epoch, seq } : null;
}

function upgrade(request: Request, server: Upgrader, url: URL) {
  const data: SocketData = {
    filter: filterOf(url.searchParams.get("events")),
    resume: resumeOf(url),
    heartbeat: undefined,
  };
  const headers = upgradeHeaders(request);
  const options = Object.keys(headers).length > 0 ? { data, headers } : { data };
  if (server.upgrade(request, options)) {
    return undefined;
  }
  return new Response("websocket upgrade expected", { status: 400 });
}

async function onMcp(mcp: McpHandler, request: Request) {
  const session = request.headers.get("x-pan-session");
  return session ? mcp(request, session) : new Response("missing x-pan-session", { status: 400 });
}

async function route(host: Host, request: Request, server: Upgrader) {
  const url = new URL(request.url);
  if (url.pathname === "/health") {
    return Response.json({ ok: true, pid: process.pid });
  }
  if (!authorized(request, host.token)) {
    return new Response("unauthorized", { status: 401 });
  }
  if (url.pathname === "/ws") {
    return upgrade(request, server, url);
  }
  if (url.pathname === "/mcp" && host.mcp) {
    return onMcp(host.mcp, request);
  }
  if (url.pathname.startsWith("/rpc/")) {
    return onHttp(host.pan, request, url.pathname.slice(5));
  }
  return new Response("not found", { status: 404 });
}

async function onRequest(host: Host, request: Request, server: Upgrader) {
  if (!hostAllowed(request.headers.get("host"))) {
    return new Response("host not allowed", { status: 403 });
  }
  const origin = request.headers.get("origin");
  if (!originAllowed(origin, host.pan.config.allowedOrigins ?? [])) {
    return new Response("origin not allowed", { status: 403 });
  }
  if (request.method === "OPTIONS") {
    return preflight(origin);
  }
  const response = await route(host, request, server);
  return response && withCors(response, origin);
}

/**
 * Serves the core on localhost over WebSocket (`/ws`: RPC + numbered event stream with replay) and plain HTTP
 * (`POST /rpc/<method>` with a JSON array of arguments). Everything but `/health` needs the bearer token.
 */
export function serve(pan: Pan, port: number, options: ServeOptions) {
  const host: Host = {
    pan,
    token: options.token,
    heartbeatMs: options.heartbeatMs ?? HEARTBEAT_MS,
    stream: streamOf(pan),
    ...(options.mcp ? { mcp: options.mcp } : {}),
  };
  return Bun.serve<SocketData>({
    hostname: "127.0.0.1",
    port,
    idleTimeout: 0,
    fetch: async (request, server) => onRequest(host, request, server),
    websocket: {
      idleTimeout: 0,
      open: (ws) => join(host.stream, ws, host.heartbeatMs),
      message: (ws, raw) => void onMessage(pan, ws, raw),
      close: (ws) => leave(host.stream, ws),
    },
  });
}
