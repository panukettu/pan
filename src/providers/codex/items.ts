import { clipOutput, textItem, toolItem } from "../../core/items.ts";
import { clip } from "../../shared/text.ts";
import type { Item, ToolAction, ToolStatus } from "../../types.ts";
import type { CommandAction } from "./protocol/v2/CommandAction.ts";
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

/** How a call shows in a transcript: what it does, and what it is about when its input doesn't say. */
interface Shown {
  action: ToolAction;
  targets?: string[];
}

function tool(item: ThreadItem, name: string, input: unknown, output: string, shown: Shown) {
  const state = "status" in item ? item.status : "completed";
  return toolItem({
    id: item.id,
    name,
    input,
    ...shown,
    status: status(state, false),
    output: clipOutput(output),
  });
}

/** Codex's parse of a shell command: reads and searches show as such, anything else as a command run. */
function commandShown(actions: CommandAction[]): Shown {
  if (actions.length > 0 && actions.every((a) => a.type === "read")) {
    return { action: "read", targets: actions.flatMap((a) => (a.type === "read" ? [a.path] : [])) };
  }
  const looks = actions.every((a) => a.type !== "unknown");
  if (actions.length > 0 && looks) {
    const queries = actions.map(
      (a) => ("query" in a && a.query) || ("path" in a && a.path) || a.command,
    );
    return { action: "search", targets: queries };
  }
  return { action: "run" };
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
      const output = item.aggregatedOutput ?? "";
      return tool(item, "shell", item.command, output, commandShown(item.commandActions));
    }
    case "fileChange": {
      const paths = item.changes.map((c) => c.path);
      return tool(item, "edit", paths.join(", "), "", { action: "edit", targets: paths });
    }
    case "mcpToolCall": {
      const output = mcpOutput(item.result, item.error);
      const name = `${item.server}.${item.tool}`;
      return tool(item, name, item.arguments, output, { action: "other", targets: [name] });
    }
    case "dynamicToolCall": {
      return tool(item, item.tool, item.arguments, "", { action: "other", targets: [item.tool] });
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
