import { VERSION } from "../shared/version.ts";
import { wire } from "../shared/wire.ts";
import type { PanClient } from "../types.ts";
import { TOOLS, type ToolContext } from "./tools.ts";

type Id = number | string;

interface McpParams {
  protocolVersion?: string;
  name?: string;
  arguments?: Record<string, unknown>;
}

type Params = McpParams | undefined;

/** A parsed line's fields before they are checked; anything but a JSON object has none. */
interface Envelope {
  id?: unknown;
  method?: unknown;
  params?: McpParams;
}

type Reply = { result: unknown } | { error: { code: number; message: string } };

/** Where the server reads requests and writes replies: stdin and stdout for `pan mcp`. */
export interface McpIo {
  input: AsyncIterable<Uint8Array>;
  write: (text: string) => void;
}

const PROTOCOL_VERSION = "2025-06-18";
const PARSE_ERROR = -32_700;
const INVALID_REQUEST = -32_600;
const METHOD_NOT_FOUND = -32_601;

function toolList() {
  return {
    tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
  };
}

async function initialize(params: Params) {
  return Promise.resolve({
    protocolVersion: params?.protocolVersion ?? PROTOCOL_VERSION,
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

function send(io: McpIo, id: Id | null, message: Reply) {
  io.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...message })}\n`);
}

function envelopeOf(message: unknown): Envelope {
  const isObject = typeof message === "object" && message !== null && !Array.isArray(message);
  return isObject ? wire<Envelope>(message) : {};
}

function isId(id: unknown): id is Id {
  return typeof id === "string" || typeof id === "number";
}

/** A request needs a string method and, unless it is a notification, a string or number id. */
async function onMessage(ctx: ToolContext, io: McpIo, { id, method, params }: Envelope) {
  const replyId = isId(id) ? id : null;
  if (typeof method !== "string" || (id !== undefined && replyId === null)) {
    send(io, replyId, failure(INVALID_REQUEST, "invalid request"));
  } else if (replyId !== null) {
    send(io, replyId, await reply(ctx, method, params));
  }
}

async function onLine(ctx: ToolContext, io: McpIo, line: string) {
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    send(io, null, failure(PARSE_ERROR, "parse error"));
    return;
  }
  await onMessage(ctx, io, envelopeOf(message));
}

/** The input's lines; the last one counts even without a trailing newline. */
async function* lines(input: AsyncIterable<Uint8Array>) {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of input) {
    const parts = (buffer + decoder.decode(chunk, { stream: true })).split("\n");
    buffer = parts.pop() ?? "";
    yield* parts;
  }
  yield buffer + decoder.decode();
}

/**
 * MCP server (JSON-RPC lines) that lets an agent session use pan: ask peers, hand off, coordinate. Requests run
 * concurrently; when the input ends, every reply still in flight is written before the client closes.
 */
export async function runMcp(client: PanClient, self: string, io: McpIo) {
  const ctx: ToolContext = { api: client, self };
  const replies: Promise<void>[] = [];
  for await (const line of lines(io.input)) {
    if (line.trim()) {
      replies.push(onLine(ctx, io, line));
    }
  }
  await Promise.allSettled(replies);
  client.close();
}
