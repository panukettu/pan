import type { WebProvider, WebReaderRequest, WebSearchRequest, WebToolResult } from "../types.ts";
import { httpMcpClient, type McpUpstreamClient } from "./mcp-client.ts";

const EXA_MCP_URL = "https://mcp.exa.ai/mcp";
const ZAI_SEARCH_MCP_URL = "https://api.z.ai/api/mcp/web_search_prime/mcp";
const ZAI_READER_MCP_URL = "https://api.z.ai/api/mcp/web_reader/mcp";
const KEYS = { exa: "EXA_API_KEY", zai: "ZAI_API_KEY" };
const MAX_READ_CONCURRENCY = 5;

export interface WebService {
  search: (
    req: WebSearchRequest,
    primary: WebProvider,
    signal?: AbortSignal,
  ) => Promise<WebToolResult>;
  read: (
    req: WebReaderRequest,
    primary: WebProvider,
    signal?: AbortSignal,
  ) => Promise<WebToolResult>;
  dispose: () => Promise<void>;
}

export interface WebServiceOptions {
  env?: Record<string, string | undefined>;
  exaUrl?: string;
  zaiSearchUrl?: string;
  zaiReaderUrl?: string;
}

type Operation = "web_search" | "web_reader";
type Execute = (
  client: McpUpstreamClient,
  provider: WebProvider,
  signal: AbortSignal,
) => Promise<string>;

async function call(
  client: McpUpstreamClient,
  provider: WebProvider,
  name: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
) {
  const result = await client.callTool(name, args, signal);
  const text = result.content
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
  if (result.isError) {
    throw new Error(text || `${provider} tool failed`);
  }
  return text;
}

async function search(
  client: McpUpstreamClient,
  provider: WebProvider,
  req: WebSearchRequest,
  signal: AbortSignal,
) {
  if (provider === "exa") {
    return call(
      client,
      provider,
      "web_search_exa",
      {
        query: req.query,
        objective: req.objective || req.query,
        ...(req.numResults !== undefined && { numResults: req.numResults }),
      },
      signal,
    );
  }
  return call(
    client,
    provider,
    "web_search_prime",
    {
      search_query: req.query,
      location: req.location ?? "us",
      ...(req.domain && { search_domain_filter: req.domain }),
      ...(req.recency && { search_recency_filter: req.recency }),
    },
    signal,
  );
}

async function readManyZai(client: McpUpstreamClient, req: WebReaderRequest, signal: AbortSignal) {
  const batch = new AbortController();
  const stop = AbortSignal.any([signal, batch.signal]);
  const pages: string[] = [];
  let cursor = 0;
  const worker = async () => {
    while (cursor < req.urls.length) {
      const index = cursor;
      cursor += 1;
      const url = req.urls[index] ?? "";
      const text = await call(
        client,
        "zai",
        "webReader",
        { url, ...(req.returnFormat && { return_format: req.returnFormat }) },
        stop,
      );
      pages[index] = req.urls.length === 1 ? text : `## ${url}\n\n${text}`;
    }
  };
  const count = Math.min(MAX_READ_CONCURRENCY, req.urls.length);
  try {
    await Promise.all(Array.from({ length: count }, worker));
    return pages.join("\n\n");
  } catch (error) {
    batch.abort(error);
    throw error;
  }
}

async function read(
  client: McpUpstreamClient,
  provider: WebProvider,
  req: WebReaderRequest,
  signal: AbortSignal,
) {
  if (provider === "exa") {
    return call(
      client,
      provider,
      "web_fetch_exa",
      {
        urls: req.urls,
        ...(req.maxCharacters !== undefined && { maxCharacters: req.maxCharacters }),
        ...(req.offset !== undefined && { offset: req.offset }),
      },
      signal,
    );
  }
  return readManyZai(client, req, signal);
}

function providerRelay(
  provider: WebProvider,
  op: Operation,
  options: WebServiceOptions,
): { url: string; headers: Record<string, string> } {
  const {
    exaUrl = EXA_MCP_URL,
    zaiReaderUrl = ZAI_READER_MCP_URL,
    zaiSearchUrl = ZAI_SEARCH_MCP_URL,
  } = options;
  if (provider === "exa") {
    return { url: exaUrl, headers: { "x-api-key": "$EXA_API_KEY" } };
  }
  return {
    url: op === "web_search" ? zaiSearchUrl : zaiReaderUrl,
    headers: { authorization: "Bearer $ZAI_API_KEY" },
  };
}

class Web implements WebService {
  private readonly options: WebServiceOptions;
  private readonly env: Record<string, string | undefined>;
  private readonly clients = new Map<string, McpUpstreamClient>();
  private readonly closed = new AbortController();

  constructor(options: WebServiceOptions) {
    this.options = options;
    this.env = options.env ?? process.env;
  }

  private client(provider: WebProvider, op: Operation) {
    const endpoint = provider === "exa" ? provider : op;
    const existing = this.clients.get(endpoint);
    if (existing) {
      return existing;
    }
    const client = httpMcpClient(
      { type: "http", ...providerRelay(provider, op, this.options) },
      this.env,
    );
    this.clients.set(endpoint, client);
    return client;
  }

  private providers(primary: WebProvider, choice?: WebProvider) {
    const other: WebProvider = primary === "exa" ? "zai" : "exa";
    const order = choice ? [choice] : [primary, other];
    return order.filter((provider) => this.env[KEYS[provider]]?.trim());
  }

  private async attempt(op: Operation, provider: WebProvider, execute: Execute, stop: AbortSignal) {
    return { provider, text: await execute(this.client(provider, op), provider, stop) };
  }

  private async run(
    op: Operation,
    primary: WebProvider,
    choice: WebProvider | undefined,
    execute: Execute,
    signal?: AbortSignal,
  ) {
    const stop = signal ? AbortSignal.any([this.closed.signal, signal]) : this.closed.signal;
    stop.throwIfAborted();
    const [first, second] = this.providers(primary, choice);
    if (!first) {
      throw new Error(`${op} needs ${choice ? KEYS[choice] : "EXA_API_KEY or ZAI_API_KEY"}`);
    }
    try {
      return await this.attempt(op, first, execute, stop);
    } catch (error) {
      stop.throwIfAborted();
      if (!second) {
        throw error;
      }
      return this.fallback(op, first, second, error, execute, stop);
    }
  }

  private async fallback(
    op: Operation,
    first: WebProvider,
    second: WebProvider,
    firstError: unknown,
    execute: Execute,
    stop: AbortSignal,
  ) {
    try {
      return await this.attempt(op, second, execute, stop);
    } catch (error) {
      stop.throwIfAborted();
      throw new Error(`${first}: ${String(firstError)}, ${second}: ${String(error)}`, {
        cause: error,
      });
    }
  }

  async search(req: WebSearchRequest, primary: WebProvider, signal?: AbortSignal) {
    if (!req.query.trim()) {
      throw new Error("web_search needs a non-empty query");
    }
    return this.run(
      "web_search",
      primary,
      req.provider,
      async (client, provider, stop) => search(client, provider, req, stop),
      signal,
    );
  }

  async read(req: WebReaderRequest, primary: WebProvider, signal?: AbortSignal) {
    if (!req.urls.length || req.urls.some((url) => !url.trim())) {
      throw new Error("web_reader needs non-empty URLs");
    }
    return this.run(
      "web_reader",
      primary,
      req.provider,
      async (client, provider, stop) => read(client, provider, req, stop),
      signal,
    );
  }

  async dispose() {
    this.closed.abort(new Error("web service disposed"));
    const clients = [...this.clients.values()];
    this.clients.clear();
    await Promise.allSettled(clients.map(async (client) => client.close()));
  }
}

export function createWebService(options: WebServiceOptions = {}): WebService {
  return new Web(options);
}
