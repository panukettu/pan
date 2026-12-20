import {
  MessageKind,
  chatReducer,
  type ActionOrigin,
  type ChatAction,
  type ChatState,
  type ChatSummary,
  type ChatTurnStartedAction,
  type ActiveTurn,
  type ToolCallState,
  type ToolDefinition,
  type SessionInputRequest,
  type ChatInputRequest,
} from "@microsoft/agent-host-protocol";

import type {
  Item,
  PendingPrompt,
  PromptOutcome,
  SessionDetail,
  SessionInfo,
  ToolItem,
  TextItem,
} from "../types.ts";
import type { Channels } from "./channels.ts";
import type { ClientTools } from "./client-tools.ts";
import {
  ActionType as A,
  ResponsePartKind as Part,
  ToolCallConfirmationReason as Confirmation,
  ToolCallStatus,
  ToolCallContributorKind,
  ToolCallCancellationReason as Cancellation,
  ToolResultContentType,
  ChatInputQuestionKind,
  ChatInputResponseKind,
  SessionInputRequestKind,
} from "./enums.ts";

export function timestamp(at = Date.now()) {
  return new Date(at).toISOString();
}

export function duration(turn: ActiveTurn, at = Date.now()) {
  return Math.max(0, at - Date.parse(turn.startedAt));
}

function historyModel(info?: SessionInfo) {
  return info?.model || info?.effort
    ? {
        id: info.model ?? "default",
        ...(info.effort ? { config: { reasoningEffort: info.effort } } : {}),
      }
    : undefined;
}

function userTurn(item: Item, info?: SessionInfo): ChatTurnStartedAction {
  const text = item.kind === "user" ? item.text : "";
  const model = historyModel(info);
  return {
    type: A.ChatTurnStarted,
    turnId: item.id,
    startedAt: timestamp(item.at),
    message: { text, origin: { kind: MessageKind.User }, ...(model ? { model } : {}) },
  };
}

function question(prompt: PendingPrompt): ChatInputRequest {
  const { id, title, options } = prompt;
  const base = { id, message: title };
  const field = options.length
    ? ({
        ...base,
        kind: ChatInputQuestionKind.SingleSelect,
        options: options.map((o) => ({ id: o.id, label: o.label })),
        allowFreeformInput: true,
      } as const)
    : ({ ...base, kind: ChatInputQuestionKind.Text } as const);
  return { id, questions: [field] };
}

function cancellation(outcome?: PromptOutcome) {
  return outcome === "denied" ? Cancellation.Denied : Cancellation.Skipped;
}

const responses = {
  allowed: ChatInputResponseKind.Accept,
  denied: ChatInputResponseKind.Decline,
  cancelled: ChatInputResponseKind.Cancel,
};

export class Chat {
  expectedEcho: string | undefined;
  state: ChatState;
  readonly temporary: Bun.BunFile[] = [];
  private readonly channels: Channels;
  private hydrating = false;
  private readonly clientTools: ClientTools;

  constructor(summary: ChatSummary, channels: Channels, clientTools: ClientTools) {
    this.clientTools = clientTools;
    this.state = { ...summary, turns: [] };
    this.channels = channels;
  }

  apply(action: ChatAction, origin?: ActionOrigin) {
    this.state = chatReducer(this.state, action);
    if (this.hydrating) {
      return;
    }
    if (action.type === A.ChatTurnStarted) {
      this.clientTools.preferred = origin?.clientId;
    }
    if (!this.state.activeTurn) {
      this.cleanup();
    }
    this.channels.publish(this.state.resource, action, origin);
  }

  cleanup() {
    this.clientTools.endTurn();
    this.expectedEcho = undefined;
    if (this.temporary.length) {
      void Promise.allSettled(this.temporary.splice(0).map(async (file) => file.delete()));
    }
  }

  hydrate(detail: SessionDetail) {
    this.hydrating = true;
    try {
      const { session, items } = detail;
      const { activeTurn: _, ...rest } = this.state;
      this.state = { ...rest, turns: [] };
      this.history(items, session);
      if (session.state !== "running" && session.state !== "waiting") {
        this.finish(session.state === "error" ? "Session failed" : null, session.updatedAt);
      }
      return detail.prompts.map((p) => this.prompt(p));
    } finally {
      this.hydrating = false;
    }
  }

  private history(items: Item[], session: SessionInfo) {
    for (const item of items) {
      if (item.kind === "user") {
        this.finish(null, item.at);
      }
      this.item(item, session);
    }
  }

  finish(error: string | null, at = Date.now()) {
    const turn = this.state.activeTurn;
    if (!turn) {
      return;
    }
    const base = { turnId: turn.id, duration: duration(turn, at) };
    if (error) {
      this.apply({
        ...base,
        type: A.ChatError,
        part: { kind: Part.Error, error: { errorType: "pan", message: error } },
      });
    } else {
      this.apply({ ...base, type: A.ChatTurnComplete });
    }
  }

  item(item: Item, session?: SessionInfo) {
    if (item.kind === "user") {
      this.user(item, session);
      return;
    }
    if (!this.state.activeTurn && this.hydrating) {
      this.apply(userTurn(item, session));
    }
    const turn = this.state.activeTurn;
    if (!turn) {
      return;
    }
    if (item.kind === "tool") {
      this.tool(turn.id, item);
    } else if (item.kind === "notice") {
      this.apply({
        type: A.ChatResponsePart,
        turnId: turn.id,
        part: { kind: Part.SystemNotification, content: item.text },
      });
    } else {
      this.text(turn, item);
    }
  }

  private user(item: TextItem, session?: SessionInfo) {
    if (item.text === this.expectedEcho) {
      this.expectedEcho = undefined;
      return;
    }
    const turn = this.state.activeTurn;
    if (!turn) {
      this.apply(userTurn(item, session));
      return;
    }
    this.apply({
      type: A.ChatResponsePart,
      turnId: turn.id,
      part: { kind: Part.SystemNotification, content: `User: ${item.text}` },
    });
  }

  private text(turn: ActiveTurn, item: TextItem) {
    const part = turn.responseParts.find((p) => "id" in p && p.id === item.id);
    if (part && "content" in part && typeof part.content === "string") {
      if (item.text.startsWith(part.content)) {
        this.delta(item.id, item.text.slice(part.content.length));
      }
      return;
    }
    const kind = item.kind === "reasoning" ? Part.Reasoning : Part.Markdown;
    this.apply({
      type: A.ChatResponsePart,
      turnId: turn.id,
      part: { kind, id: item.id, content: item.text },
    });
  }

  delta(partId: string, content: string) {
    const turn = this.state.activeTurn;
    if (!turn || !content) {
      return;
    }
    const part = turn.responseParts.find((p) => "id" in p && p.id === partId);
    if (!part) {
      this.apply({
        type: A.ChatResponsePart,
        turnId: turn.id,
        part: { kind: Part.Markdown, id: partId, content: "" },
      });
    }
    const type = part?.kind === Part.Reasoning ? A.ChatReasoning : A.ChatDelta;
    this.apply({ type, turnId: turn.id, partId, content });
  }

  private call(id: string): ToolCallState | undefined {
    const part = this.state.activeTurn?.responseParts.find(
      (p) => p.kind === Part.ToolCall && p.toolCall.toolCallId === id,
    );
    return part?.kind === Part.ToolCall ? part.toolCall : undefined;
  }

  startClientTool(turnId: string, clientId: string, tool: ToolDefinition, toolInput: string) {
    const toolCallId = crypto.randomUUID();
    const displayName = tool.title || tool.name;
    this.apply({
      type: A.ChatToolCallStart,
      turnId,
      toolCallId,
      toolName: tool.name,
      displayName,
      contributor: { kind: ToolCallContributorKind.Client, clientId },
    });
    this.apply({
      type: A.ChatToolCallReady,
      turnId,
      toolCallId,
      invocationMessage: displayName,
      toolInput,
      confirmed: Confirmation.NotNeeded,
    });
    const toolCall = this.call(toolCallId);
    if (toolCall?.status !== ToolCallStatus.Running) {
      throw new Error("Missing running client tool");
    }
    return toolCall;
  }

  private beginTool(turnId: string, toolCallId: string, toolName: string) {
    this.apply({ type: A.ChatToolCallStart, turnId, toolCallId, toolName, displayName: toolName });
  }

  private tool(turnId: string, item: ToolItem) {
    const { id: toolCallId, name, summary, status, output } = item;
    if (/^(?:mcp__pan__|pan(?:__|[./]))?vscode__/.test(name)) {
      return;
    }
    const call = this.call(toolCallId);
    if (!call) {
      this.beginTool(turnId, toolCallId, name);
      this.apply({
        type: A.ChatToolCallReady,
        turnId,
        toolCallId,
        invocationMessage: summary || name,
        toolInput: summary,
        confirmed: Confirmation.NotNeeded,
      });
    }
    if (status !== "running" && call?.status !== ToolCallStatus.PendingConfirmation) {
      this.apply({
        type: A.ChatToolCallComplete,
        turnId,
        toolCallId,
        result: {
          success: status === "done",
          pastTenseMessage: summary || name,
          content: [{ type: ToolResultContentType.Text, text: output }],
        },
      });
    }
  }

  prompt(prompt: PendingPrompt): SessionInputRequest {
    const { id, at } = prompt;
    const chat = this.state.resource;
    if (!this.state.activeTurn) {
      this.apply({
        type: A.ChatTurnStarted,
        turnId: crypto.randomUUID(),
        startedAt: timestamp(at),
        message: { text: "", origin: { kind: MessageKind.User } },
      });
    }
    if (prompt.kind === "question") {
      const request = question(prompt);
      this.apply({ type: A.ChatInputRequested, request });
      return { id, chat, kind: SessionInputRequestKind.ChatInput, request };
    }
    return this.permission(prompt);
  }

  private permission({ id, title, detail }: PendingPrompt): SessionInputRequest {
    const chat = this.state.resource;
    const turnId = this.state.activeTurn?.id ?? id;
    if (!this.call(id)) {
      this.beginTool(turnId, id, title);
    }
    this.apply({
      type: A.ChatToolCallReady,
      turnId,
      toolCallId: id,
      invocationMessage: detail || title,
      confirmationTitle: title,
      toolInput: detail,
    });
    const toolCall = this.call(id);
    if (toolCall?.status !== ToolCallStatus.PendingConfirmation) {
      throw new Error("Missing tool confirmation");
    }
    return { id, chat, kind: SessionInputRequestKind.ToolConfirmation, turnId, toolCall };
  }

  resolved(id: string, outcome?: PromptOutcome) {
    const turn = this.state.activeTurn;
    if (!turn) {
      return;
    }
    this.resolveTool(turn.id, id, outcome);
    if (
      turn.responseParts.some(
        (p) => p.kind === Part.InputRequest && p.request.id === id && !p.response,
      )
    ) {
      this.apply({
        type: A.ChatInputCompleted,
        requestId: id,
        response: responses[outcome ?? "cancelled"],
      });
    }
  }

  private resolveTool(turnId: string, id: string, outcome?: PromptOutcome) {
    const status = this.call(id)?.status;
    const target = { turnId, toolCallId: id };
    if (status === ToolCallStatus.PendingConfirmation) {
      const decision =
        outcome === "allowed"
          ? ({ approved: true, confirmed: Confirmation.UserAction } as const)
          : ({ approved: false, reason: cancellation(outcome) } as const);
      this.apply({ ...target, type: A.ChatToolCallConfirmed, ...decision });
    }
    if (this.call(id)?.status === ToolCallStatus.Running) {
      this.apply({
        ...target,
        type: A.ChatToolCallComplete,
        result: { success: true, pastTenseMessage: "Resolved" },
      });
    }
  }
}
