import type {
  SessionConfigOption,
  SessionConfigSelectOption,
  SessionUpdate,
  ToolCallContent,
  ToolCallLocation,
  ToolKind,
} from "@agentclientprotocol/sdk";

import { clipOutput, commandExit, notice, textItem, toolItem } from "../../core/items.ts";
import { shownMessage } from "../../shared/images.ts";
import type { DriverEvent, DriverSink, ToolAction, ToolItem, ToolStatus } from "../../types.ts";
import { planFields, planSteps } from "../plan.ts";

type TextKind = "assistant" | "reasoning" | "user";

const ACTIONS: Partial<Record<ToolKind, ToolAction>> = {
  read: "read",
  search: "search",
  edit: "edit",
  delete: "edit",
  move: "edit",
  execute: "run",
  fetch: "web",
};

/** What a call does by its ACP kind; the files it reports touching say what it is about. */
interface ToolCallShape {
  toolCallId: string;
  name?: string | null;
  title?: string | null;
  kind?: ToolKind | null;
  rawInput?: unknown;
  locations?: ToolCallLocation[] | null;
}

function planName(update: ToolCallShape, remembered?: string) {
  return update.name || remembered || update.title || "";
}

function agyTool(update: ToolCallShape, remembered?: string) {
  const paths = (update.locations ?? []).map((l) => l.path);
  const name = update.title ?? update.name ?? "tool";
  return {
    ...toolItem({
      id: update.toolCallId,
      name,
      action: ACTIONS[update.kind ?? "other"] ?? "other",
      input: update.rawInput ?? update.title,
      ...(paths.length > 0 ? { targets: paths } : {}),
    }),
    ...planFields(planName(update, remembered), update.rawInput),
  };
}

type ChunkKind = "agent_message_chunk" | "agent_thought_chunk" | "user_message_chunk";

const STATUS: Record<string, ToolStatus> = {
  pending: "running",
  in_progress: "running",
  completed: "done",
  failed: "failed",
};

function contentText(content: ToolCallContent[] | null | undefined) {
  const parts = (content ?? []).map((c) =>
    c.type === "content" && c.content.type === "text" ? c.content.text : "",
  );
  return parts.filter(Boolean).join("\n");
}

function rawOutputText(raw: unknown) {
  if (!raw) {
    return "";
  }
  if (typeof raw === "string") {
    return raw;
  }
  const { output } = raw as { output?: unknown };
  return typeof output === "string" ? output : JSON.stringify(raw);
}

function currentValue(options: SessionConfigOption[], category: string) {
  const option = options.find((o) => o.category === category);
  return option?.type === "select" ? option.currentValue : undefined;
}

/** The session's model and effort from its config options (ACP categories `model` and `thought_level`). */
function configMeta(options: SessionConfigOption[]): DriverEvent {
  const model = currentValue(options, "model");
  const effort = currentValue(options, "thought_level");
  return { type: "meta", ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

/** The values a select option offers, out of their groups. */
export function choices(
  options: SessionConfigOption[],
  category: string,
): SessionConfigSelectOption[] {
  const option = options.find((o) => o.category === category);
  if (option?.type !== "select") {
    return [];
  }
  return option.options.flatMap((o) => ("options" in o ? o.options : [o]));
}

/** The session's model and effort, and the models it can switch to: every one takes every thought level. */
export function configEvents(options: SessionConfigOption[]): DriverEvent[] {
  const efforts = choices(options, "thought_level").map((c) => c.value);
  const models = choices(options, "model").map((c) => ({
    name: c.value,
    label: c.name,
    id: c.value,
    efforts,
  }));
  return [configMeta(options), { type: "models", models }];
}

const AGENT_ERROR = /^\s*⚠ (?<message>\S[\s\S]*?)\s*$/u;

interface Current {
  kind: TextKind;
  id: string;
  text: string;
  images: string[];
}

/** Folds ACP session updates into timeline items; text chunks coalesce until something else happens. */
export class AcpTimeline {
  private current: Current | null = null;
  private lastError: string | null = null;
  private readonly tools = new Map<string, ToolItem>();
  private readonly toolNames = new Map<string, string>();
  private readonly sink: DriverSink;
  private readonly includeUser: boolean;

  constructor(sink: DriverSink, includeUser: boolean) {
    this.sink = sink;
    this.includeUser = includeUser;
  }

  apply(update: SessionUpdate) {
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
      case "agent_thought_chunk":
      case "user_message_chunk": {
        this.onChunk(update);
        break;
      }
      case "plan": {
        this.sink({ type: "plan", steps: planSteps(update.entries) });
        break;
      }
      case "tool_call": {
        this.onToolCall(update);
        break;
      }
      case "tool_call_update": {
        this.updateTool(update);
        break;
      }
      default: {
        this.onMeta(update);
      }
    }
  }

  /** What the timeline doesn't show: the title, config (model, effort) and context use. */
  private onMeta(update: SessionUpdate) {
    if (update.sessionUpdate === "session_info_update") {
      this.onInfo(update.title);
    }
    if (update.sessionUpdate === "config_option_update") {
      for (const event of configEvents(update.configOptions)) {
        this.sink(event);
      }
    }
    if (update.sessionUpdate === "usage_update") {
      const { used, size, cost } = update;
      const context = {
        usedTokens: used,
        windowTokens: size,
        ...(cost?.currency === "USD" && { costUsd: cost.amount }),
      };
      this.sink({ type: "meta", context });
    }
  }

  terminalError() {
    return this.lastError;
  }

  reset() {
    this.current = null;
    this.lastError = null;
  }

  private onChunk(update: Extract<SessionUpdate, { content: unknown; sessionUpdate: ChunkKind }>) {
    if (update.content.type === "image" && update.sessionUpdate === "user_message_chunk") {
      this.userImage();
    }
    if (update.content.type !== "text") {
      return;
    }
    if (update.sessionUpdate === "agent_message_chunk") {
      const message = AGENT_ERROR.exec(update.content.text)?.groups?.["message"];
      if (message) {
        this.onAgentError(message);
        return;
      }
    }
    this.chunk(kindOf(update.sessionUpdate), update.content.text);
  }

  private onAgentError(message: string) {
    this.current = null;
    this.lastError = message;
    this.sink({ type: "item", item: notice(message, "error") });
  }

  private rememberName(update: ToolCallShape) {
    if (update.name) {
      this.toolNames.set(update.toolCallId, update.name);
    }
    return this.toolNames.get(update.toolCallId);
  }

  private onToolCall(update: Extract<SessionUpdate, { sessionUpdate: "tool_call" }>) {
    this.current = null;
    this.lastError = null;
    const item = agyTool(update, this.rememberName(update));
    this.setTool({ ...item, status: STATUS[update.status ?? "pending"] ?? "running" });
  }

  private onInfo(title: string | null | undefined) {
    if (title) {
      this.sink({ type: "meta", title });
    }
  }

  private chunk(kind: TextKind, text: string) {
    if (kind === "user" && !this.includeUser) {
      return;
    }
    this.lastError = null;
    if (this.current?.kind !== kind) {
      this.current = { kind, id: crypto.randomUUID(), text: "", images: [] };
      this.sink({ type: "item", item: textItem(kind, "", this.current.id) });
    }
    this.current.text += text;
    this.sink({ type: "delta", itemId: this.current.id, text });
  }

  private userImage() {
    this.chunk("user", "");
    if (this.current?.kind === "user") {
      const { id, text, images } = this.current;
      images.push("");
      this.sink({ type: "item", item: textItem("user", shownMessage(text, images), id) });
    }
  }

  private setTool(item: ToolItem) {
    this.tools.set(item.id, item);
    this.sink({ type: "item", item });
  }

  private updateTool(update: Extract<SessionUpdate, { sessionUpdate: "tool_call_update" }>) {
    this.lastError = null;
    const remembered = this.rememberName(update);
    const existing = this.tools.get(update.toolCallId);
    const base = existing ?? agyTool(update, remembered);
    const output = contentText(update.content) || rawOutputText(update.rawOutput);
    this.setTool({
      ...base,
      ...planFields(planName(update, remembered) || base.name, update.rawInput),
      ...(base.action === "run" && commandExit(update.rawOutput)),
      status: STATUS[update.status ?? ""] ?? base.status,
      output: output ? clipOutput(output) : base.output,
    });
  }
}

function kindOf(update: ChunkKind): TextKind {
  if (update === "agent_message_chunk") {
    return "assistant";
  }
  if (update === "agent_thought_chunk") {
    return "reasoning";
  }
  return "user";
}
