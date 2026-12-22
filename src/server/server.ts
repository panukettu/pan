import type { ServerWebSocket } from "bun";

import type { AppOwner } from "../core/app-mcp.ts";
import type { Pan } from "../core/pan.ts";
import { isMethod, parseFrame } from "../shared/methods.ts";
import { wire } from "../shared/wire.ts";
import type {
  AhpSocket,
  AskResult,
  EventFilter,
  McpHandler,
  RpcRequest,
  ServeOptions,
  StartRequest,
  StreamCursor,
} from "../types.ts";
import { ahpAuthorized, authorized, upgradeHeaders } from "./auth.ts";
import { ahpOriginAllowed, hostAllowed, originAllowed, preflight, withCors } from "./origin.ts";
import {
  join,
  leave,
  sendFrame,
  type SocketData as StreamData,
  type Stream,
  streamOf,
} from "./stream.ts";

const HEARTBEAT_MS = 10_000;
const JSON_TYPE = "application/json";

interface Host extends ServeOptions {
  pan: Pan;
  heartbeatMs: number;
  stream: Stream;
}

class AhpData {
  readonly kind = "ahp";
  socket!: AhpSocket;
}

type PanData = StreamData & { kind: "pan"; lifetime: AbortController };
type SocketData = PanData | AhpData;
type Socket = ServerWebSocket<SocketData>;
type Upgrader = Bun.Server<SocketData>;

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

async function start(pan: Pan, req: StartRequest, owner?: AppOwner) {
  if (req.appMcp !== undefined && !owner) {
    throw new Error("app MCP requires a live WebSocket");
  }
  return pan.start(req, undefined, owner);
}

function parameters(method: string, params: unknown): unknown[] {
  const args: unknown[] = Array.isArray(params) ? params : [];
  if (method === "updateProvider" && args.length !== 1) {
    throw new Error("expected one provider");
  }
  if (
    method === "providerStatus" &&
    params !== undefined &&
    (!Array.isArray(params) || args.length !== 0)
  ) {
    throw new Error("providerStatus takes no arguments");
  }
  return args;
}

async function call(
  pan: Pan,
  method: unknown,
  params: unknown,
  owner?: AppOwner,
): Promise<unknown> {
  if (!isMethod(method)) {
    throw new Error(`unknown method ${String(method)}`);
  }
  const args = parameters(method, params);
  if (method === "bootstrap") {
    return pan.bootstrap(wire(args[0]), owner);
  }
  if (method === "start") {
    return start(pan, wire(args[0]), owner);
  }
  if (method === "interrupt") {
    return pan.interrupt(wire(args[0]), wire(args[1]), owner?.signal);
  }
  const fn = wire<(...a: unknown[]) => Promise<unknown>>(pan[method]);
  const scoped = ["send", "updateQueue", "detail", "release", "answer"].includes(method);
  return await fn.apply(pan, scoped ? [args[0], owner?.signal] : args);
}

async function discardUndelivered(pan: Pan, request: RpcRequest<"ask">, result: AskResult) {
  const [ask] = request.params;
  if (result.id && ask.discardIfUndelivered === true) {
    await pan.discard(result.id);
  }
}

async function onMessage(host: Host, ws: ServerWebSocket<PanData>, raw: string | Buffer) {
  const frame = parseFrame(String(raw));
  if (!frame) {
    return;
  }
  const request = wire<RpcRequest>(frame);
  try {
    const owner: AppOwner = {
      signal: ws.data.lifetime.signal,
      emit: (event) => sendFrame(ws, { event, seq: host.stream.seq }),
    };
    const result = (await call(host.pan, request.method, request.params, owner)) ?? null;
    const sent = sendFrame(ws, { id: request.id, result });
    if (sent === 0 && request.method === "ask") {
      await discardUndelivered(host.pan, wire<RpcRequest<"ask">>(request), wire<AskResult>(result));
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
  const data: PanData = {
    kind: "pan",
    lifetime: new AbortController(),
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
  if (url.pathname === "/ahp" && host.ahp) {
    if (!ahpAuthorized(request, url, host)) {
      return new Response("unauthorized", { status: 401 });
    }
    return server.upgrade(request, { data: new AhpData() })
      ? undefined
      : new Response("websocket upgrade expected", { status: 400 });
  }
  return panRoute(host, request, server, url);
}

function bridgeAuthorized(host: Host, request: Request, url: URL) {
  return url.pathname === "/mcp" && Boolean(host.mcpToken && authorized(request, host.mcpToken));
}

async function panRoute(host: Host, request: Request, server: Upgrader, url: URL) {
  if (!authorized(request, host.token) && !bridgeAuthorized(host, request, url)) {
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
  const allowed =
    host.ahp && new URL(request.url).pathname === "/ahp" ? ahpOriginAllowed : originAllowed;
  if (!allowed(origin, host.pan.config.allowedOrigins ?? [])) {
    return new Response("origin not allowed", { status: 403 });
  }
  if (request.method === "OPTIONS") {
    return preflight(origin);
  }
  const response = await route(host, request, server);
  return response && withCors(response, origin);
}

function isPan(ws: Socket): ws is ServerWebSocket<PanData> {
  return ws.data.kind === "pan";
}

function openSocket(host: Host, ws: Socket) {
  if (isPan(ws)) {
    join(host.stream, ws, host.heartbeatMs);
  } else if (ws.data.kind === "ahp") {
    ws.data.socket = ws;
    host.ahp?.open(ws);
  }
}

function receive(host: Host, ws: Socket, raw: string | Buffer) {
  if (isPan(ws)) {
    void onMessage(host, ws, raw);
  } else if (typeof raw !== "string") {
    ws.close(4002, "text frames only");
  } else if (ws.data.kind === "ahp") {
    host.ahp?.message(ws.data.socket, raw);
  }
}

function closeSocket(host: Host, ws: Socket) {
  if (isPan(ws)) {
    ws.data.lifetime.abort();
    leave(host.stream, ws);
  } else if (ws.data.kind === "ahp") {
    host.ahp?.close(ws.data.socket);
  }
}

export function serve(pan: Pan, port: number, options: ServeOptions) {
  const host: Host = {
    pan,
    ...options,
    heartbeatMs: options.heartbeatMs ?? HEARTBEAT_MS,
    stream: streamOf(pan),
  };
  return Bun.serve<SocketData>({
    hostname: "127.0.0.1",
    port,
    idleTimeout: 0,
    fetch: async (request, server) => onRequest(host, request, server),
    websocket: {
      closeOnBackpressureLimit: true,
      idleTimeout: 0,
      open: (ws) => openSocket(host, ws),
      message: (ws, raw) => receive(host, ws, raw),
      close: (ws) => closeSocket(host, ws),
    },
  });
}
