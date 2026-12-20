import type {
  ActionOrigin,
  ChatToolCallCompleteAction,
  ChatToolCallContentChangedAction,
  SessionActiveClient,
  SessionToolClientExecutionRequest,
  ToolCallResult,
  ToolDefinition,
  ToolResultContent,
} from "@microsoft/agent-host-protocol";

import type { McpContentBlock, McpRelayCallResult, McpRelayTool } from "../types.ts";
import {
  ActionType as A,
  SessionInputRequestKind,
  ToolResultContentType as Content,
} from "./enums.ts";
import type { Session } from "./session.ts";

interface Provider {
  clientId: string;
  tool: ToolDefinition;
}

interface Pending {
  clientId: string;
  resolve: (result: McpRelayCallResult) => void;
  reject: (error: Error) => void;
}

function contentBlock(block: ToolResultContent): McpContentBlock {
  if (block.type === Content.Text) {
    return { type: "text", text: block.text };
  }
  if (block.type === Content.EmbeddedResource) {
    const { contentType: mimeType, data } = block;
    if (mimeType.startsWith("image/") || mimeType.startsWith("audio/")) {
      return { type: mimeType.startsWith("image/") ? "image" : "audio", data, mimeType };
    }
  }
  if (block.type === Content.Resource) {
    return { type: "resource_link", uri: block.uri, name: block.uri, mimeType: block.contentType };
  }
  return { type: "text", text: JSON.stringify(block) };
}

function resultMessage({ error, pastTenseMessage }: ToolCallResult) {
  const message =
    typeof pastTenseMessage === "string" ? pastTenseMessage : pastTenseMessage.markdown;
  return error?.message || message;
}

function mcpResult(result: ToolCallResult): McpRelayCallResult {
  const { success, structuredContent } = result;
  const content = result.content?.map(contentBlock) ?? [];
  if (structuredContent) {
    content.push({ type: "text", text: JSON.stringify(structuredContent) });
  }
  if (!content.length) {
    content.push({ type: "text", text: resultMessage(result) });
  }
  return success ? { content } : { content, isError: true };
}

function definition(name: string, { tool }: Provider): McpRelayTool {
  return {
    name,
    server: "vscode",
    tool: tool.name,
    description: tool.description || tool.title || tool.name,
    inputSchema: tool.inputSchema ?? { type: "object", properties: {} },
  };
}

export class ClientTools {
  private readonly session: Session;
  private readonly clients = new Map<string, ToolDefinition[]>();
  private readonly taken = new Set<string>();
  private readonly names = new Map<string, string>();
  private readonly pending = new Map<string, Pending>();
  preferred: string | undefined;

  constructor(session: Session, client?: SessionActiveClient) {
    this.session = session;
    if (client) {
      this.set(client);
    }
  }

  set({ clientId, tools }: SessionActiveClient) {
    this.clients.delete(clientId);
    this.clients.set(clientId, tools);
  }

  private alias(name: string) {
    const known = this.names.get(name);
    if (known) {
      return known;
    }
    const base = `vscode__${name.replaceAll(/[^A-Za-z0-9_-]/gu, "_")}`;
    let alias = base;
    let suffix = 1;
    while (this.taken.has(alias)) {
      suffix += 1;
      alias = `${base}_${suffix}`;
    }
    this.names.set(name, alias);
    this.taken.add(alias);
    return alias;
  }

  private providers() {
    const providers = new Map<string, Provider>();
    const ordered = new Map(this.clients);
    const preferred = this.preferred && ordered.get(this.preferred);
    if (this.preferred && preferred) {
      ordered.delete(this.preferred);
      ordered.set(this.preferred, preferred);
    }
    for (const [clientId, tools] of ordered) {
      for (const tool of tools) {
        providers.set(this.alias(tool.name), { clientId, tool });
      }
    }
    return providers;
  }

  list() {
    return Array.from(this.providers(), ([name, provider]) => definition(name, provider));
  }

  async call(name: string, args: Record<string, unknown>, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const provider = this.providers().get(name);
    const chat = this.session.current;
    const turnId = chat.state.activeTurn?.id;
    if (!provider || !turnId) {
      throw new Error("VS Code tool requires an active turn");
    }
    if (!args || typeof args !== "object" || Array.isArray(args)) {
      throw new Error("VS Code tool arguments must be a JSON object");
    }
    const { clientId, tool } = provider;
    const toolCall = chat.startClientTool(turnId, clientId, tool, JSON.stringify(args));
    return this.wait(
      {
        id: `client-tool:${toolCall.toolCallId}`,
        chat: chat.state.resource,
        kind: SessionInputRequestKind.ToolClientExecution,
        turnId,
        clientId,
        toolCall,
      },
      signal,
    );
  }

  private async wait(request: SessionToolClientExecutionRequest, signal?: AbortSignal) {
    const {
      clientId,
      toolCall: { toolCallId },
    } = request;
    const abort = () => this.cancel(toolCallId, "MCP call aborted");
    signal?.addEventListener("abort", abort, { once: true });
    try {
      return await new Promise<McpRelayCallResult>((resolve, reject) => {
        this.pending.set(toolCallId, { clientId, resolve, reject });
        this.session.apply({ type: A.SessionInputNeededSet, request });
      });
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }

  respond(
    action: ChatToolCallCompleteAction | ChatToolCallContentChangedAction,
    origin: ActionOrigin,
  ) {
    const pending = this.pending.get(action.toolCallId);
    if (!pending || pending.clientId !== origin.clientId) {
      throw new Error("No matching client tool execution");
    }
    const result = action.type === A.ChatToolCallComplete ? mcpResult(action.result) : null;
    this.session.current.apply(action, origin);
    if (result) {
      this.remove(action.toolCallId);
      pending.resolve(result);
    }
  }

  private remove(toolCallId: string) {
    this.pending.delete(toolCallId);
    this.session.apply({ type: A.SessionInputNeededRemoved, id: `client-tool:${toolCallId}` });
  }

  private cancel(toolCallId: string, message: string) {
    const pending = this.pending.get(toolCallId);
    if (!pending) {
      return;
    }
    const chat = this.session.current;
    const turnId = chat.state.activeTurn?.id;
    if (turnId) {
      chat.apply({
        type: A.ChatToolCallComplete,
        turnId,
        toolCallId,
        result: { success: false, pastTenseMessage: message, error: { message } },
      });
    }
    this.remove(toolCallId);
    pending.reject(new Error(message));
  }

  disconnect(clientId: string) {
    this.clients.delete(clientId);
    for (const [id, pending] of this.pending) {
      if (pending.clientId === clientId) {
        this.cancel(id, "VS Code client disconnected");
      }
    }
  }

  endTurn() {
    this.preferred = undefined;
    for (const id of this.pending.keys()) {
      this.cancel(id, "Turn ended");
    }
  }
}
