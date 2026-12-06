import { clipOutput, textItem, toolItem } from "../../core/items.ts";
import { clip } from "../../shared/text.ts";
import type { Item, ToolStatus } from "../../types.ts";
import type { Thread } from "./protocol/v2/Thread.ts";
import type { ThreadItem } from "./protocol/v2/ThreadItem.ts";
import type { UserInput } from "./protocol/v2/UserInput.ts";

const FAILED = new Set(["failed", "declined", "error"]);
const RUNNING = new Set(["inProgress", "pending", "running"]);

function status(value: unknown, done: boolean): ToolStatus {
  const text = String(value);
  if (FAILED.has(text)) {
    return "failed";
  }
  if (RUNNING.has(text) && !done) {
    return "running";
  }
  return "done";
}

function userText(content: UserInput[]) {
  return content
    .map((part) => (part.type === "text" ? part.text : `[${part.type}]`))
    .join("\n")
    .trim();
}

function tool(item: ThreadItem, name: string, input: unknown, output: string) {
  const state = "status" in item ? item.status : "completed";
  return toolItem({
    id: item.id,
    name,
    input,
    status: status(state, false),
    output: clipOutput(output),
  });
}

function mapText(item: ThreadItem): Item | null {
  switch (item.type) {
    case "userMessage": {
      return textItem("user", userText(item.content), item.id);
    }
    case "agentMessage": {
      return textItem("assistant", item.text, item.id);
    }
    case "reasoning": {
      return textItem("reasoning", [...item.summary, ...item.content].join("\n"), item.id);
    }
    default: {
      return null;
    }
  }
}

function mcpOutput(result: unknown, error: unknown) {
  return JSON.stringify(result ?? error ?? "");
}

function mapTool(item: ThreadItem): Item | null {
  switch (item.type) {
    case "commandExecution": {
      return tool(item, "shell", item.command, item.aggregatedOutput ?? "");
    }
    case "fileChange": {
      return tool(item, "edit", item.changes.map((c) => c.path).join(", "), "");
    }
    case "mcpToolCall": {
      const output = mcpOutput(item.result, item.error);
      return tool(item, `${item.server}.${item.tool}`, item.arguments, output);
    }
    case "dynamicToolCall": {
      return tool(item, item.tool, item.arguments, "");
    }
    default: {
      return null;
    }
  }
}

/** Map a codex ThreadItem to a timeline item; null for kinds the timeline doesn't show. */
export function mapItem(item: ThreadItem): Item | null {
  return mapText(item) ?? mapTool(item);
}

function turnItems(turn: Thread["turns"][number], fallbackAt: number): Item[] {
  const at = (turn.startedAt ?? fallbackAt) * 1000;
  return turn.items.flatMap((raw) => {
    const item = mapItem(raw);
    return item ? [{ ...item, at: raw.startedAtMs ?? at }] : [];
  });
}

export function threadItems(thread: Thread): Item[] {
  return thread.turns.flatMap((turn) => turnItems(turn, thread.createdAt));
}

export function threadTitle(thread: Thread) {
  return thread.name ?? (clip(thread.preview, 80) || "(untitled)");
}
