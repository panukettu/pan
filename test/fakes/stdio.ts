import { httpMcpClient } from "../../src/core/mcp-client.ts";
import type { HttpMcpRelay } from "../../src/types.ts";
import thread from "../fixtures/codex-thread.json";

let app: HttpMcpRelay | undefined;
const [, , provider, cwd, ...args] = process.argv;
const sessionId = "conversation";
const threadId = "thread";
const turn = { id: "turn" };
const input = { command: "rm build" };
let resumed = args.includes("--resume") ? args[args.indexOf("--resume") + 1] : "";
let promptId: number;

function out(message: object) {
  console.log(JSON.stringify(message));
}

function rpc(message: object) {
  out({ jsonrpc: "2.0", ...message });
}

function update(update: object) {
  rpc({ method: "session/update", params: { sessionId, update } });
}

function notify(method: string, params: object) {
  rpc({ method, params: { threadId, turnId: turn.id, ...params } });
}

function stream(event: object) {
  out({ type: "stream_event", event });
}

function say(...parts: string[]) {
  if (provider === "claude") {
    stream({ type: "message_start", message: { id: crypto.randomUUID() } });
    stream({ type: "content_block_start", index: 0, content_block: { type: "text" } });
    for (const text of parts) {
      stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } });
    }
  } else if (provider === "codex") {
    notify("item/started", { item: { type: "agentMessage", id: "a", text: "" } });
    for (const delta of parts) notify("item/agentMessage/delta", { itemId: "a", delta });
  } else {
    for (const text of parts) {
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
    }
  }
}

function end(interrupted = false) {
  if (provider === "claude") {
    out({ type: "result", subtype: "success", modelUsage: {} });
  } else if (provider === "codex") {
    const status = interrupted ? "interrupted" : "completed";
    notify("turn/completed", { turn: { ...turn, status } });
  } else {
    rpc({ id: promptId, result: { stopReason: interrupted ? "cancelled" : "end_turn" } });
  }
}

function permission() {
  if (provider === "claude") {
    const content = [{ type: "tool_use", id: "x", name: "Bash", input }];
    const message = { id: "m", model: "sonnet", usage: { input_tokens: 1 }, content };
    out({ type: "assistant", message });
    const request = { subtype: "can_use_tool", tool_name: "Bash", input };
    out({ type: "control_request", request_id: "approve", request });
  } else if (provider === "codex") {
    const item = { type: "commandExecution", id: "x", ...input, commandActions: [] };
    notify("item/started", { item });
    const params = { threadId, turnId: turn.id, itemId: "x", ...input };
    rpc({ method: "item/commandExecution/requestApproval", id: 100, params });
  } else {
    const toolCall = { toolCallId: "x", title: "shell", kind: "execute", rawInput: input };
    update({ sessionUpdate: "tool_call", ...toolCall });
    const options = [
      { optionId: "allow", name: "Allow", kind: "allow_once" },
      { optionId: "reject", name: "Reject", kind: "reject_once" },
    ];
    const params = { sessionId, toolCall, options };
    rpc({ method: "session/request_permission", id: 100, params });
  }
}

async function search(name: string) {
  const file = args[args.indexOf("--mcp-config") + 1]!;
  const server = app ?? (await Bun.file(file).json()).mcpServers.pan;
  const client = httpMcpClient(server);
  try {
    const tools = await client.listTools();
    if (!tools.some((t) => t.name === name)) return "missing tool";
    const result = await client.callTool(name, { query: "inbox" });
    return result.content[0]!.text!;
  } finally {
    await client.close();
  }
}

async function start(text: string) {
  if (text === "crash") process.exit(17);
  if (text === input.command) return permission();
  if (text === "continue") say("resumed ", resumed!);
  else say(await search(text));
  end();
}

function claude(line: string) {
  const { type, request_id, request, response, message } = JSON.parse(line);
  if (type === "user") return start(message.content[0].text);
  if (type === "control_response" && response.request_id === "approve") {
    say("decision ", response.response.behavior);
    if (app) end();
    return;
  }
  if (request.subtype === "initialize") app = request.mcpServers?.mail;
  const status = { name: "mail", status: "connected", tools: [{ name: "search" }] };
  const applied = { mcp_servers_applied: !!app, mcpServers: [status] };
  out({
    type: "control_response",
    response: { subtype: "success", request_id, response: applied },
  });
  if (request.subtype === "interrupt") end(true);
}

const results: Record<string, object> = {
  initialize: { protocolVersion: 1 },
  "session/new": { sessionId },
  "session/list": { sessions: [{ sessionId, cwd }] },
  "thread/start": { thread: { id: threadId }, model: "gpt" },
  "thread/resume": { thread: { id: threadId }, model: "gpt" },
  "thread/read": { thread },
  "thread/list": { data: [] },
  "skills/list": { data: [] },
  "model/list": { data: [] },
  "turn/start": { turn },
};

function onRpc(line: string) {
  const { id, method, params, result } = JSON.parse(line);
  if (method === "initialize" && process.env["FAKE_INIT"] === "fail") {
    return rpc({ id, error: { code: -32000, message: "initialize refused" } });
  }
  if (id === 100 && !method) return say("decision ", result.decision ?? result.outcome.optionId);
  if (method === "session/prompt") {
    promptId = id;
    return start(params.prompt[0].text);
  }
  if (method === "session/load") {
    const content = { type: "text", text: input.command };
    update({ sessionUpdate: "user_message_chunk", content });
  }
  if (id !== undefined) rpc({ id, result: results[method] ?? {} });
  if (method === "session/resume") resumed = params.sessionId;
  if (method === "thread/resume") resumed = params.threadId;
  if (method === "turn/start") {
    notify("turn/started", { turn });
    const item = { type: "userMessage", id: crypto.randomUUID(), content: params.input };
    notify("item/started", { item });
    return start(params.input[0].text);
  }
  if (method === "session/cancel" && params.sessionId === sessionId) end(true);
  if (method === "turn/interrupt" && params.turnId === turn.id) end(true);
}

if (args.includes("--mcp-config")) await Bun.write(cwd + "/args", JSON.stringify(args));

if (args.includes("--session-id")) {
  const id = args[args.indexOf("--session-id") + 1];
  const entry = { type: "user", cwd, message: { content: input.command } };
  await Bun.write(`${cwd}/projects/app/${id}.jsonl`, JSON.stringify(entry));
}

for await (const line of console) {
  if (provider === "claude") await claude(line);
  else await onRpc(line);
}
