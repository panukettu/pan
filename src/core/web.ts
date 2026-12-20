import type { WebProvider, WebReaderRequest, WebSearchRequest, WebToolResult } from "../types.ts";
import type { McpRelayService } from "./mcp-client.ts";

const MAX_READ_CONCURRENCY = 5;

export const WEB_RELAY_SERVERS: ReadonlySet<string> = new Set(["exa", "zai-search", "zai-reader"]);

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

type Operation = "web_search" | "web_reader";
type Execute = (provider: WebProvider, signal: AbortSignal) => Promise<string>;

function serverOf(provider: WebProvider, op: Operation) {
  if (provider === "exa") {
    return "exa";
  }
  return op === "web_search" ? "zai-search" : "zai-reader";
}

function unconfiguredNote(relays: McpRelayService, provider: WebProvider, op: Operation) {
  const server = serverOf(provider, op);
  const missing = relays.missingEnv(server);
  if (missing === null) {
    return `mcpServers.${server}`;
  }
  return `mcpServers.${server} (${missing.join(", ")})`;
}

async function call(
  relays: McpRelayService,
  server: string,
  tool: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
) {
  const result = await relays.callTool({ server, tool, arguments: args }, signal);
  const text = result.content
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
  if (result.isError) {
    throw new Error(text || `${server} tool failed`);
  }
  return text;
}

async function search(
  relays: McpRelayService,
  provider: WebProvider,
  req: WebSearchRequest,
  signal: AbortSignal,
) {
  if (provider === "exa") {
    return call(
      relays,
      "exa",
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
    relays,
    "zai-search",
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

async function readManyZai(relays: McpRelayService, req: WebReaderRequest, signal: AbortSignal) {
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
        relays,
        "zai-reader",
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
  relays: McpRelayService,
  provider: WebProvider,
  req: WebReaderRequest,
  signal: AbortSignal,
) {
  if (provider === "exa") {
    return call(
      relays,
      "exa",
      "web_fetch_exa",
      {
        urls: req.urls,
        ...(req.maxCharacters !== undefined && { maxCharacters: req.maxCharacters }),
        ...(req.offset !== undefined && { offset: req.offset }),
      },
      signal,
    );
  }
  return readManyZai(relays, req, signal);
}

async function attempt(provider: WebProvider, execute: Execute, stop: AbortSignal) {
  return { provider, text: await execute(provider, stop) };
}

async function runFallback(
  first: WebProvider,
  second: WebProvider,
  firstError: unknown,
  execute: Execute,
  stop: AbortSignal,
) {
  try {
    return await attempt(second, execute, stop);
  } catch (error) {
    stop.throwIfAborted();
    throw new Error(`${first}: ${String(firstError)}, ${second}: ${String(error)}`, {
      cause: error,
    });
  }
}

class Web implements WebService {
  private readonly relays: McpRelayService;
  private readonly closed = new AbortController();

  constructor(relays: McpRelayService) {
    this.relays = relays;
  }

  private providers(op: Operation, primary: WebProvider, choice?: WebProvider) {
    const other: WebProvider = primary === "exa" ? "zai" : "exa";
    const order = choice ? [choice] : [primary, other];
    const ready = order.filter((provider) => {
      const missing = this.relays.missingEnv(serverOf(provider, op));
      return missing !== null && missing.length === 0;
    });
    if (!ready.length) {
      const needed = order.map((provider) => unconfiguredNote(this.relays, provider, op));
      throw new Error(`${op} needs ${needed.join(" or ")}`);
    }
    return ready;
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
    const [first, second] = this.providers(op, primary, choice);
    if (!first) {
      throw new Error(`${op} has no configured provider`);
    }
    try {
      return await attempt(first, execute, stop);
    } catch (error) {
      stop.throwIfAborted();
      if (!second) {
        throw error;
      }
      return runFallback(first, second, error, execute, stop);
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
      async (provider, stop) => search(this.relays, provider, req, stop),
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
      async (provider, stop) => read(this.relays, provider, req, stop),
      signal,
    );
  }

  async dispose() {
    this.closed.abort(new Error("web service disposed"));
    return Promise.resolve();
  }
}

export function createWebService(relays: McpRelayService): WebService {
  return new Web(relays);
}
