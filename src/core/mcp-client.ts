import type { Subprocess } from "bun";

import { envRefsOf, expandEnvTemplate, headlessEnv } from "../shared/env.ts";
import { VERSION } from "../shared/version.ts";
import { waitFor } from "../shared/wait.ts";
import { parseJson, wire } from "../shared/wire.ts";
import type {
  AppMcp,
  HttpMcpRelay,
  McpOAuthRequest,
  McpOAuthResult,
  McpOAuthStatus,
  McpRelayCallRequest,
  McpRelayCallResult,
  McpRelayConfig,
  McpRelayTool,
  StdioMcpRelay,
} from "../types.ts";
import { expandHome } from "./config.ts";
import { McpOAuth } from "./mcp-oauth.ts";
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
  oauthStatus: (server: string) => McpOAuthStatus | undefined;
  authorize: (request: McpOAuthRequest) => Promise<McpOAuthResult>;
  replace: (servers: Record<string, McpRelayConfig>) => Promise<void>[];
  listTools: (signal?: AbortSignal) => Promise<McpRelayTool[]>;
  callTool: (req: McpRelayCallRequest, signal?: AbortSignal) => Promise<McpRelayCallResult>;
  dispose: () => Promise<void>;
}

export interface McpRelayOptions {
  home?: string;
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
const RETRY_FAILED_MS = 60_000;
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

interface HttpResult {
  response: Response;
  token?: string;
}

function redactErrors(reply: Reply, token: string) {
  if (reply.error) {
    const { message } = reply.error;
    reply.error.message =
      typeof message === "string" ? message.replaceAll(token, "***") : "MCP request failed";
  }
  if (wire<McpRelayCallResult | null>(reply.result)?.isError) {
    reply.result = parseJson(
      JSON.stringify(reply.result, (_, value: unknown) =>
        typeof value === "string" ? value.replaceAll(token, "***") : value,
      ),
    );
  }
}

async function failureDetail({ response, token }: HttpResult) {
  if (token) {
    await response.body?.cancel();
    return "";
  }
  return `: ${await response.text()}`;
}

async function checkedReply(sent: HttpResult, id: number): Promise<Reply> {
  const { response, token } = sent;
  if (!response.ok) {
    const { status } = response;
    const message = `MCP HTTP ${status}${await failureDetail(sent)}`;
    return { id, error: { code: status, message } };
  }
  const reply = await httpReply(response, id);
  if (token) {
    redactErrors(reply, token);
  }
  return reply;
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
  token?: string;
}

interface AuthorizedRequest extends RequestInit {
  headers: Headers;
  signal: AbortSignal;
}

class HttpClient extends Upstream<HttpSession> {
  private readonly url: string;
  private readonly direct: boolean;
  private readonly headers: Headers;
  private readonly oauth: McpOAuth | undefined;

  constructor(config: HttpMcpRelay | AppMcp, env?: Env, oauth?: McpOAuth) {
    super();
    if (env && "oauth" in config && config.oauth && !oauth) {
      throw new Error("OAuth requires a configured MCP relay");
    }
    this.url = env ? expandEnvTemplate(config.url, env) : config.url;
    this.headers = new Headers(env ? expandEntries(config.headers, env) : config.headers);
    this.direct = !env;
    this.oauth = oauth;
    this.headers.set("content-type", "application/json");
    this.headers.set("accept", "application/json, text/event-stream");
  }

  private sessionHeaders(session: HttpSession | null) {
    const headers = new Headers(this.headers);
    if (session?.id) {
      headers.set(SESSION_HEADER, session.id);
    }
    if (session?.protocolVersion) {
      headers.set(PROTOCOL_HEADER, session.protocolVersion);
    }
    if (session?.token) {
      headers.set("authorization", `Bearer ${session.token}`);
    }
    return headers;
  }

  private async send(
    session: HttpSession | null,
    signal: AbortSignal,
    message?: RpcRequest | RpcNotification,
  ): Promise<HttpResult> {
    const headers = this.sessionHeaders(session);
    const init = message ? { method: "POST", body: JSON.stringify(message) } : { method: "DELETE" };
    if (this.direct) {
      return {
        response: await fetch(this.url, {
          ...init,
          headers,
          signal,
          redirect: "error",
          proxy: false,
        }),
      };
    }
    if (this.oauth && message) {
      const result = await this.sendAuthorized(this.oauth, { ...init, headers, signal });
      if (session) {
        session.token = result.token;
      }
      return result;
    }
    return { response: await fetchSameOrigin(this.url, { ...init, headers, signal }) };
  }

  private async sendAuthorized(oauth: McpOAuth, init: AuthorizedRequest) {
    let token = await oauth.token(init.signal);
    init.headers.set("authorization", `Bearer ${token}`);
    let response = await fetchSameOrigin(this.url, init);
    if (response.status === 401) {
      await response.body?.cancel();
      token = await oauth.refresh(token, init.signal);
      init.headers.set("authorization", `Bearer ${token}`);
      response = await fetchSameOrigin(this.url, init);
      if (response.status === 401) {
        oauth.reject(token);
      }
    }
    return { response, token };
  }

  private async deleteSession(session: HttpSession) {
    if (!session.id) {
      return;
    }
    try {
      const { response } = await this.send(session, AbortSignal.timeout(2000));
      await response.body?.cancel();
    } catch {
      // Session cleanup is best-effort.
    }
  }

  private async confirmInitialized(session: HttpSession, signal: AbortSignal) {
    try {
      const sent = await this.send(session, signal, INITIALIZED);
      const { response } = sent;
      if (!response.ok) {
        const detail = await failureDetail(sent);
        throw new Error(`MCP initialized failed (${response.status})${detail}`);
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
    const sent = await this.send(null, signal, message);
    const result = resultOf(await checkedReply(sent, message.id));
    const session: HttpSession = {
      id: sent.response.headers.get(SESSION_HEADER),
      ...(sent.token && { token: sent.token }),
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
      const sent = await this.send(session, deadline(method, this.closed.signal, signal), message);
      const reply = await checkedReply(sent, message.id);
      if (!session.id || sent.response.status !== 404 || attempt > 0) {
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
  oauth?: McpOAuth;
  cache?: { generation: number; tools: McpRelayTool[] };
  /** when discovery last failed; listings leave the server out for `RETRY_FAILED_MS` */
  failedAt?: number;
}

function relayEnvRefs(config: McpRelayConfig) {
  if (config.type === "stdio") {
    return Object.values(config.env ?? {}).flatMap(envRefsOf);
  }
  const credentials = config.oauth ? [config.oauth.clientId, config.oauth.clientSecret ?? ""] : [];
  return [config.url, ...Object.values(config.headers ?? {}), ...credentials].flatMap(envRefsOf);
}

function missingEnvOf(config: McpRelayConfig, env: Env) {
  const unique = [...new Set(relayEnvRefs(config))];
  return unique.filter((name) => !env[name]?.trim());
}

/** A caller that gave up, or a sign-in still under way, says nothing about the server. */
async function upstreamTools(relay: Relay, signal?: AbortSignal) {
  const { client, oauth } = relay;
  try {
    const tools = await client.listTools(signal);
    delete relay.failedAt;
    return tools;
  } catch (error) {
    const signingIn = oauth?.status().state === "pending";
    if (!signal?.aborted && !signingIn && relay.client === client) {
      relay.failedAt = Date.now();
    }
    throw error;
  }
}

function relayTool(server: string, tool: McpUpstreamTool): McpRelayTool {
  const { name, description, inputSchema } = tool;
  return {
    name: `${server}__${name}`,
    server,
    tool: name,
    description: description ? `[${server}] ${description}` : `[${server}]`,
    inputSchema,
  };
}

function failedLately({ failedAt }: Relay) {
  return failedAt !== undefined && Date.now() - failedAt < RETRY_FAILED_MS;
}

async function discover(relay: Relay, signal?: AbortSignal) {
  const { server, client, cache, oauth } = relay;
  if (oauth && !oauth.hasGrant()) {
    return [];
  }
  if (cache && cache.generation === client.generation) {
    return cache.tools;
  }
  if (failedLately(relay)) {
    return [];
  }
  const tools = await upstreamTools(relay, signal);
  if (relay.client !== client) {
    return [];
  }
  relay.cache = {
    generation: client.generation,
    tools: tools.map((tool) => relayTool(server, tool)),
  };
  return relay.cache.tools;
}

function buildRelay(server: string, config: McpRelayConfig, options: McpRelayOptions): Relay {
  const env = options.env ?? process.env;
  if (config.type === "stdio") {
    return { server, config, client: stdioMcpClient(config, env) };
  }
  if (!config.oauth) {
    return { server, config, client: httpMcpClient(config, env) };
  }
  if (!options.home) {
    throw new Error("MCP OAuth needs a Pan home");
  }
  const { clientId, clientSecret } = config.oauth;
  const oauth = new McpOAuth({
    home: options.home,
    server,
    url: config.url,
    config: {
      ...config.oauth,
      clientId: expandEnvTemplate(clientId, env),
      ...(clientSecret && { clientSecret: expandEnvTemplate(clientSecret, env) }),
    },
  });
  return { server, config, client: new HttpClient(config, env, oauth), oauth };
}

function oauthRelay(relay: Relay | undefined, action: McpOAuthRequest["action"], env: Env) {
  if (!relay?.oauth || relay.config.type !== "http") {
    throw new Error("MCP server has no OAuth configuration");
  }
  const { oauth, config, client } = relay;
  if (action !== "login" && action !== "logout") {
    throw new Error("Unknown MCP OAuth action");
  }
  const missing = missingEnvOf(config, env);
  if (action === "login" && missing.length) {
    throw new Error(`Missing ${missing.join(", ")}`);
  }
  return { relay, oauth, config, client };
}

async function authorizeRelay(
  target: Relay | undefined,
  action: McpOAuthRequest["action"],
  env: Env,
) {
  const { relay, oauth, config, client } = oauthRelay(target, action, env);
  relay.client = new HttpClient(config, env, oauth);
  delete relay.cache;
  delete relay.failedAt;
  const closing = client.close();
  try {
    if (action === "login") {
      return { url: await oauth.login() };
    }
    await oauth.logout();
    return {};
  } finally {
    await closing;
  }
}

function relayMap(
  servers: Record<string, McpRelayConfig>,
  options: McpRelayOptions,
  previous?: Map<string, Relay>,
) {
  const next = new Map<string, Relay>();
  for (const [server, config] of Object.entries(servers)) {
    const old = previous?.get(server);
    next.set(
      server,
      old && Bun.deepEquals(old.config, config) ? old : buildRelay(server, config, options),
    );
  }
  return next;
}

async function closeRelay({ client, oauth }: Relay, forget: boolean) {
  const closing = client.close();
  try {
    if (forget) {
      await oauth?.logout();
    }
  } finally {
    await oauth?.close();
    await closing;
  }
}

function closeRelays(previous: Map<string, Relay>, next?: Map<string, Relay>) {
  const closing: Promise<void>[] = [];
  for (const [server, relay] of previous) {
    const replacement = next?.get(server);
    if (relay !== replacement) {
      const forget = Boolean(next) && !relay.oauth?.sameIdentity(replacement?.oauth);
      closing.push(closeRelay(relay, forget));
    }
  }
  return closing;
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
  let relays = relayMap(servers, options);
  return {
    oauthStatus: (server) => relays.get(server)?.oauth?.status(),
    authorize: async ({ server, action }) => await authorizeRelay(relays.get(server), action, env),
    replace: (configs) => {
      const previous = relays;
      relays = relayMap(configs, options, previous);
      return closeRelays(previous, relays);
    },
    missingEnv: (server) => {
      const relay = relays.get(server);
      return relay ? missingEnvOf(relay.config, env) : null;
    },
    listTools: async (signal) =>
      listRelays(
        [...relays.values()].filter(({ server }) => !hidden.has(server)),
        signal,
      ),
    callTool: async (req, signal) => {
      const relay = relays.get(req.server);
      if (!relay) {
        throw new Error(`unknown MCP server "${req.server}"`);
      }
      return relay.client.callTool(req.tool, req.arguments, signal);
    },
    dispose: async () => {
      await Promise.allSettled(closeRelays(relays));
    },
  };
}
