import type { Subprocess } from "bun";

import { envRefsOf, expandEnvTemplate, headlessEnv } from "../shared/env.ts";
import { VERSION } from "../shared/version.ts";
import { parseJson, wire } from "../shared/wire.ts";
import type {
  AppMcp,
  HttpMcpRelay,
  McpRelayCallRequest,
  McpRelayCallResult,
  McpRelayConfig,
  McpRelayTool,
  StdioMcpRelay,
} from "../types.ts";
import { expandHome } from "./config.ts";
import { eachLine, stopProc } from "./proc.ts";

type Env = Record<string, string | undefined>;
type Args = Record<string, unknown>;

export interface McpUpstreamTool {
  name: string;
  description?: string;
  inputSchema: Args;
}

export interface McpUpstreamClient {
  readonly generation: number;
  listTools: (signal?: AbortSignal) => Promise<McpUpstreamTool[]>;
  callTool: (name: string, args: Args, signal?: AbortSignal) => Promise<McpRelayCallResult>;
  close: () => Promise<void>;
}

export interface McpRelayService {
  /** Missing env var names for `server`, or `null` when `server` is not configured. */
  missingEnv: (server: string) => string[] | null;
  listTools: (signal?: AbortSignal) => Promise<McpRelayTool[]>;
  callTool: (req: McpRelayCallRequest, signal?: AbortSignal) => Promise<McpRelayCallResult>;
  dispose: () => Promise<void>;
}

export interface McpRelayOptions {
  env?: Env;
  /** Server names kept out of `listTools` (e.g. built-in web backends exposed via dedicated tools). */
  hidden?: ReadonlySet<string>;
}

interface RpcRequest {
  jsonrpc: "2.0";
  id: number;
  method: string;
  params: Args;
}

interface RpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: Args;
}

interface Reply {
  id: number;
  result?: unknown;
  error?: { code: number; message: string };
}

interface ToolList {
  tools: McpUpstreamTool[];
  nextCursor?: string;
}

interface InitResult {
  protocolVersion?: string;
}

const PROTOCOL_VERSION = "2025-06-18";
const SUPPORTED_VERSIONS = new Set(["2024-11-05", "2025-03-26", PROTOCOL_VERSION]);
const MAX_TOOL_PAGES = 50;
const MAX_REDIRECTS = 3;
const MAX_EVENT_BYTES = 16 * 1024 * 1024;
const LF = 10;
const CR = 13;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SESSION_HEADER = "mcp-session-id";
const PROTOCOL_HEADER = "mcp-protocol-version";

const INIT = {
  protocolVersion: PROTOCOL_VERSION,
  capabilities: {},
  clientInfo: { name: "pan", version: VERSION },
};
const INITIALIZED: RpcNotification = { jsonrpc: "2.0", method: "notifications/initialized" };

function expandEntries(values: Record<string, string> | undefined, env: Env) {
  return Object.fromEntries(
    Object.entries(values ?? {}).map(([k, v]) => [k, expandEnvTemplate(v, env)]),
  );
}

function combineSignals(closed: AbortSignal, signal?: AbortSignal) {
  return signal ? AbortSignal.any([closed, signal]) : closed;
}

function deadline(method: string, closed: AbortSignal, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(method === "tools/call" ? 60_000 : 15_000);
  return AbortSignal.any([closed, timeout, ...(signal ? [signal] : [])]);
}

function resultOf(reply: Reply) {
  if (reply.error) {
    throw new Error(reply.error.message);
  }
  return reply.result;
}

function isRpcReply(value: unknown, id?: number): value is Reply {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  if ("method" in value || !("result" in value || "error" in value)) {
    return false;
  }
  const replyId: unknown = Reflect.get(value, "id");
  return id === undefined ? typeof replyId === "number" : replyId === id;
}

interface Startup<T> {
  ready: Promise<T>;
  controller: AbortController;
  waiting: number;
}

async function waitFor<T>(work: Promise<T>, signal?: AbortSignal) {
  if (!signal) {
    return work;
  }
  signal.throwIfAborted();
  const cleanup = new AbortController();
  const cancelled = new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { signal: cleanup.signal });
  });
  try {
    return await Promise.race([work, cancelled]);
  } finally {
    cleanup.abort();
  }
}

abstract class Upstream<T> {
  private id = 0;
  private version = 0;
  protected readonly closed = new AbortController();
  protected startup: Startup<T> | undefined;

  get generation() {
    return this.version;
  }

  protected abstract initialize(signal: AbortSignal): Promise<T>;

  private async startSession(signal: AbortSignal) {
    const value = await this.initialize(signal);
    this.version += 1;
    return value;
  }

  private begin(): Startup<T> {
    const controller = new AbortController();
    const signal = AbortSignal.any([this.closed.signal, controller.signal]);
    return { controller, ready: this.startSession(signal), waiting: 0 };
  }

  protected async connect(signal?: AbortSignal) {
    const stop = combineSignals(this.closed.signal, signal);
    stop.throwIfAborted();
    this.startup ??= this.begin();
    const { startup } = this;
    startup.waiting += 1;
    try {
      return await waitFor(startup.ready, stop);
    } catch (error) {
      if (startup.waiting === 1 && this.startup === startup) {
        this.startup = undefined;
        startup.controller.abort(error);
      }
      throw error;
    } finally {
      startup.waiting -= 1;
    }
  }

  protected message(method: string, params: Args): RpcRequest {
    this.id += 1;
    return { jsonrpc: "2.0", id: this.id, method, params };
  }

  protected abstract request(method: string, params: Args, signal?: AbortSignal): Promise<unknown>;

  async listTools(signal?: AbortSignal) {
    const all: McpUpstreamTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
      const params = cursor ? { cursor } : {};
      const result = wire<ToolList>(await this.request("tools/list", params, signal));
      all.push(...result.tools);
      if (!result.nextCursor) {
        return all;
      }
      cursor = result.nextCursor;
    }
    return all;
  }

  async callTool(name: string, args: Args, signal?: AbortSignal) {
    const result = await this.request("tools/call", { name, arguments: args }, signal);
    return wire<McpRelayCallResult>(result);
  }
}

function matchingReply(value: unknown, id: number): Reply | undefined {
  const items = Array.isArray(value) ? value : [value];
  return items.find((item): item is Reply => isRpcReply(item, id));
}

class EventBuffer {
  private readonly bytes = new Bun.ArrayBufferSink();
  private readonly decoder = new TextDecoder();
  private size = 0;
  private previous: number | undefined;
  private prior: number | undefined;

  constructor() {
    this.bytes.start();
  }

  private boundary(byte: number | undefined) {
    const end =
      byte === LF && (this.previous === LF || (this.previous === CR && this.prior === LF));
    this.prior = this.previous;
    this.previous = end ? undefined : byte;
    return end;
  }

  private append(bytes: Uint8Array) {
    this.size += bytes.length;
    if (this.size > MAX_EVENT_BYTES) {
      throw new Error("MCP SSE event exceeds 16 MiB");
    }
    this.bytes.write(bytes);
  }

  read(chunk: Uint8Array, id: number) {
    let start = 0;
    let reply: Reply | undefined;
    for (let i = 0; i < chunk.length && !reply; i += 1) {
      if (this.boundary(chunk[i])) {
        this.append(chunk.subarray(start, i + 1));
        reply = matchingReply(this.finish(), id);
        start = i + 1;
      }
    }
    if (!reply) {
      this.append(chunk.subarray(start));
    }
    return reply;
  }

  finish() {
    const event = this.decoder.decode(this.bytes.end());
    this.bytes.start();
    this.size = 0;
    return eventData(event);
  }
}

async function eventReply(body: ReadableStream<Uint8Array>, id: number) {
  const buffer = new EventBuffer();
  for await (const chunk of body) {
    const match = buffer.read(chunk, id);
    if (match) {
      return match;
    }
  }
  return matchingReply(buffer.finish(), id);
}

function eventData(event: string) {
  const lines = event.split(/\r?\n/u).filter((line) => line.startsWith("data:"));
  return parseJson(lines.map((line) => line.slice(5).trimStart()).join("\n"));
}

async function httpReply(response: Response, id: number) {
  const sse = response.headers.get("content-type")?.includes("text/event-stream");
  const reply =
    sse && response.body
      ? await eventReply(response.body, id)
      : matchingReply(await response.json(), id);
  if (!reply) {
    throw new Error(`MCP response missing request id ${id}`);
  }
  return reply;
}

async function checkedReply(response: Response, id: number): Promise<Reply> {
  if (!response.ok) {
    const { status } = response;
    const message = `MCP HTTP ${status}: ${await response.text()}`;
    return { id, error: { code: status, message } };
  }
  return httpReply(response, id);
}

function redirectTarget(current: string, location: string) {
  const next = new URL(location, current);
  if (next.origin !== new URL(current).origin) {
    throw new Error(`MCP cross-origin redirect refused (${next.origin})`);
  }
  return next.toString();
}

async function fetchSameOrigin(url: string, init: RequestInit) {
  let target = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const response = await fetch(target, { ...init, redirect: "manual" });
    const location = response.headers.get("location");
    if (!REDIRECT_STATUSES.has(response.status) || !location) {
      return response;
    }
    await response.body?.cancel();
    target = redirectTarget(target, location);
  }
  throw new Error("MCP too many redirects");
}

function negotiatedVersion(result: unknown) {
  const version = wire<InitResult | null>(result)?.protocolVersion ?? PROTOCOL_VERSION;
  if (!SUPPORTED_VERSIONS.has(version)) {
    throw new Error(`unsupported MCP protocol version "${version}"`);
  }
  return version;
}

interface HttpSession {
  id: string | null;
  protocolVersion: string;
}

class HttpClient extends Upstream<HttpSession> {
  private readonly url: string;
  private readonly direct: boolean;
  private readonly headers: Headers;

  constructor(config: HttpMcpRelay | AppMcp, env?: Env) {
    super();
    this.url = env ? expandEnvTemplate(config.url, env) : config.url;
    this.headers = new Headers(env ? expandEntries(config.headers, env) : config.headers);
    this.direct = !env;
    this.headers.set("content-type", "application/json");
    this.headers.set("accept", "application/json, text/event-stream");
  }

  private async send(
    session: HttpSession | null,
    signal: AbortSignal,
    message?: RpcRequest | RpcNotification,
  ) {
    const headers = new Headers(this.headers);
    if (session?.id) {
      headers.set(SESSION_HEADER, session.id);
    }
    if (session?.protocolVersion) {
      headers.set(PROTOCOL_HEADER, session.protocolVersion);
    }
    const init = message ? { method: "POST", body: JSON.stringify(message) } : { method: "DELETE" };
    if (this.direct) {
      return fetch(this.url, { ...init, headers, signal, redirect: "error", proxy: false });
    }
    return fetchSameOrigin(this.url, { ...init, headers, signal });
  }

  private async deleteSession(session: HttpSession) {
    if (!session.id) {
      return;
    }
    try {
      const response = await this.send(session, AbortSignal.timeout(2000));
      await response.body?.cancel();
    } catch {
      // Session cleanup is best-effort.
    }
  }

  private async confirmInitialized(session: HttpSession, signal: AbortSignal) {
    try {
      const response = await this.send(session, signal, INITIALIZED);
      if (!response.ok) {
        throw new Error(`MCP initialized failed (${response.status}): ${await response.text()}`);
      }
      await response.body?.cancel();
    } catch (error) {
      await this.deleteSession(session);
      throw error;
    }
  }

  protected async initialize(stop: AbortSignal): Promise<HttpSession> {
    const signal = deadline("initialize", this.closed.signal, stop);
    const message = this.message("initialize", INIT);
    const response = await this.send(null, signal, message);
    const result = resultOf(await checkedReply(response, message.id));
    const session: HttpSession = {
      id: response.headers.get(SESSION_HEADER),
      protocolVersion: negotiatedVersion(result),
    };
    await this.confirmInitialized(session, signal);
    return session;
  }

  protected async request(method: string, params: Args, signal?: AbortSignal): Promise<unknown> {
    for (let attempt = 0; ; attempt += 1) {
      const session = await this.connect(signal);
      const { startup } = this;
      const message = this.message(method, params);
      const response = await this.send(
        session,
        deadline(method, this.closed.signal, signal),
        message,
      );
      const reply = await checkedReply(response, message.id);
      if (!session.id || response.status !== 404 || attempt > 0) {
        return resultOf(reply);
      }
      if (this.startup === startup) {
        this.startup = undefined;
      }
    }
  }

  async close() {
    const { startup } = this;
    this.startup = undefined;
    this.closed.abort(new Error("MCP server closed"));
    startup?.controller.abort();
    try {
      const session = await startup?.ready;
      if (session) {
        await this.deleteSession(session);
      }
    } catch {
      // Initialization was interrupted before a session was established.
    }
  }
}

export async function checkAppEndpoint(app: AppMcp, signal: AbortSignal) {
  const client = new HttpClient(app);
  try {
    const tools = await client.listTools(signal);
    if (!tools.length || tools.some((tool) => !tool.name)) {
      throw new Error("Missing tools");
    }
  } catch {
    throw new Error("app MCP endpoint unavailable or tool discovery failed");
  } finally {
    await client.close();
  }
}

export function httpMcpClient(config: HttpMcpRelay, env: Env = process.env): McpUpstreamClient {
  return new HttpClient(config, env);
}

type Child = Subprocess<"pipe", "pipe", "pipe">;

interface Pending {
  resolve: (reply: Reply) => void;
  reject: (error: unknown) => void;
}

async function writeMessage(child: Child, message: RpcRequest | RpcNotification) {
  await child.stdin.write(`${JSON.stringify(message)}\n`);
  await child.stdin.flush();
}

async function notifyCancelled(child: Child, requestId: number) {
  try {
    await writeMessage(child, {
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId, reason: "cancelled" },
    });
  } catch {
    // Subprocess stdin may already be closed.
  }
}

class StdioClient extends Upstream<Child> {
  private readonly config: StdioMcpRelay;
  private readonly env: Env;
  private readonly pending = new Map<number, Pending>();
  private child: Child | undefined;

  constructor(config: StdioMcpRelay, env: Env) {
    super();
    this.config = config;
    this.env = headlessEnv(env, expandEntries(config.env, env));
  }

  private receive(line: string) {
    const parsed = parseJson(line);
    if (isRpcReply(parsed)) {
      this.pending.get(parsed.id)?.resolve(parsed);
    }
  }

  private reset(child: Child, error: unknown) {
    if (child !== this.child) {
      return;
    }
    this.child = undefined;
    this.startup = undefined;
    for (const waiter of this.pending.values()) {
      waiter.reject(error);
    }
    this.pending.clear();
  }

  private async watch(child: Child) {
    try {
      await Promise.all([
        eachLine(child.stdout, (line) => this.receive(line)),
        eachLine(child.stderr, () => undefined),
        child.exited,
      ]);
      this.reset(child, new Error(`MCP server exited (${child.exitCode})`));
    } catch (error) {
      this.reset(child, error);
      await stopProc(child, 500);
    }
  }

  protected async initialize(signal: AbortSignal) {
    const child = this.start();
    void this.watch(child);
    try {
      await this.exchange(child, this.message("initialize", INIT), signal);
      await writeMessage(child, INITIALIZED);
      return child;
    } catch (error) {
      this.reset(child, error);
      await stopProc(child, 500);
      throw error;
    }
  }

  private start() {
    const { command, args, cwd } = this.config;
    this.child = Bun.spawn([command, ...(args ?? [])], {
      ...(cwd && { cwd: expandHome(cwd) }),
      env: this.env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    return this.child;
  }

  private async exchange(child: Child, message: RpcRequest, signal?: AbortSignal) {
    const stop = deadline(message.method, this.closed.signal, signal);
    stop.throwIfAborted();
    const { id } = message;
    const response = new Promise<Reply>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
    try {
      const [reply] = await waitFor(Promise.all([response, writeMessage(child, message)]), stop);
      return resultOf(reply);
    } catch (error) {
      if (stop.aborted && !this.closed.signal.aborted) {
        void notifyCancelled(child, id);
      }
      throw error;
    } finally {
      this.pending.delete(id);
    }
  }

  protected async request(method: string, params: Args, signal?: AbortSignal) {
    const child = await this.connect(signal);
    return this.exchange(child, this.message(method, params), signal);
  }

  async close() {
    this.closed.abort(new Error("MCP server closed"));
    const { child } = this;
    if (child) {
      this.reset(child, new Error("MCP server closed"));
      void child.stdin.end();
      await stopProc(child, 500);
    }
  }
}

export function stdioMcpClient(config: StdioMcpRelay, env: Env = process.env): McpUpstreamClient {
  return new StdioClient(config, env);
}

interface Relay {
  server: string;
  config: McpRelayConfig;
  client: McpUpstreamClient;
  cache?: { generation: number; tools: McpRelayTool[] };
}

function relayEnvRefs(config: McpRelayConfig) {
  if (config.type === "stdio") {
    return Object.values(config.env ?? {}).flatMap(envRefsOf);
  }
  return [...envRefsOf(config.url), ...Object.values(config.headers ?? {}).flatMap(envRefsOf)];
}

function missingEnvOf(config: McpRelayConfig, env: Env) {
  const unique = [...new Set(relayEnvRefs(config))];
  return unique.filter((name) => !env[name]?.trim());
}

async function discover(relay: Relay, signal?: AbortSignal) {
  const { server, client, cache } = relay;
  if (cache && cache.generation === client.generation) {
    return cache.tools;
  }
  const tools = await client.listTools(signal);
  const mapped = tools.map(({ name, description, inputSchema }) => ({
    name: `${server}__${name}`,
    server,
    tool: name,
    description: description ? `[${server}] ${description}` : `[${server}]`,
    inputSchema,
  }));
  relay.cache = { generation: client.generation, tools: mapped };
  return mapped;
}

function buildRelays(servers: Record<string, McpRelayConfig>, env: Env) {
  const relays = new Map<string, Relay>();
  for (const [server, config] of Object.entries(servers)) {
    const client =
      config.type === "http" ? httpMcpClient(config, env) : stdioMcpClient(config, env);
    relays.set(server, { server, config, client });
  }
  return relays;
}

async function listRelays(listed: Relay[], signal?: AbortSignal) {
  const results = await Promise.allSettled(listed.map(async (relay) => discover(relay, signal)));
  return results.flatMap((result, index) => {
    if (result.status === "fulfilled") {
      return result.value;
    }
    process.stderr.write(`pan: MCP ${listed[index]?.server}: ${String(result.reason)}\n`);
    return [];
  });
}

export function createMcpRelays(
  servers: Record<string, McpRelayConfig>,
  options: McpRelayOptions = {},
): McpRelayService {
  const env = options.env ?? process.env;
  const hidden = options.hidden ?? new Set<string>();
  const relays = buildRelays(servers, env);
  const all = [...relays.values()];
  const listed = all.filter(({ server }) => !hidden.has(server));
  return {
    missingEnv: (server) => {
      const relay = relays.get(server);
      return relay ? missingEnvOf(relay.config, env) : null;
    },
    listTools: async (signal) => listRelays(listed, signal),
    callTool: async (req, signal) => {
      const relay = relays.get(req.server);
      if (!relay) {
        throw new Error(`unknown MCP server "${req.server}"`);
      }
      return relay.client.callTool(req.tool, req.arguments, signal);
    },
    dispose: async () => {
      await Promise.allSettled(all.map(async ({ client }) => client.close()));
    },
  };
}
