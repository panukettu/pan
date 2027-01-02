import { clipOutput, textItem, toolItem } from "../../core/items.ts";
import { stripBridgeNote, stripBridgePreview } from "../../shared/bridge.ts";
import { shownMessage } from "../../shared/images.ts";
import { parseMarkdown } from "../../shared/markdown.ts";
import { clip } from "../../shared/text.ts";
import type { Item, PlanStep, ToolAction, ToolStatus } from "../../types.ts";
import { planFields } from "../plan.ts";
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
  const texts = content.flatMap((part) => {
    if (part.type === "text") {
      return [stripBridgeNote(part.text)];
    }
    return part.type === "image" || part.type === "localImage" ? [] : [`[${part.type}]`];
  });
  const images = content.flatMap((part) => {
    if (part.type === "localImage") {
      return [part.path];
    }
    return part.type === "image" ? [""] : [];
  });
  return shownMessage(texts.join("\n"), images);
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
      const message = textItem("assistant", item.text, item.id);
      return item.phase === "commentary" ? { ...message, commentary: true } : message;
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

function commandItem(item: Extract<ThreadItem, { type: "commandExecution" }>) {
  const output = item.aggregatedOutput ?? "";
  const run = tool(item, "shell", item.command, output, commandShown(item.commandActions));
  if (item.exitCode !== null && item.status !== "declined" && run.summary === item.command.trim()) {
    run.exitCode = item.exitCode;
  }
  return run;
}

function mapTool(item: ThreadItem): Item | null {
  switch (item.type) {
    case "commandExecution": {
      return commandItem(item);
    }
    case "fileChange": {
      const paths = item.changes.map((c) => c.path);
      return tool(item, "edit", paths.join(", "), "", { action: "edit", targets: paths });
    }
    case "mcpToolCall": {
      const output = mcpOutput(item.result, item.error);
      const name = `${item.server}.${item.tool}`;
      const call = tool(item, name, item.arguments, output, { action: "other", targets: [name] });
      return item.server === "pan" ? { ...call, ...planFields(item.tool, item.arguments) } : call;
    }
    case "dynamicToolCall": {
      const call = tool(item, item.tool, item.arguments, "", {
        action: "other",
        targets: [item.tool],
      });
      return { ...call, ...planFields(item.tool, item.arguments) };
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

export function proposedPlan(text: string): PlanStep[] {
  const steps = parseMarkdown(text).filter((block) => block.kind === "item");
  return steps.map((block) => {
    const label = block.spans.map((span) => span.text).join("");
    const title = label.replace(/^\[[ x]\]\s+/iu, "");
    return { title, status: /^\[x\]/iu.test(label) ? "done" : "pending" };
  });
}

function turnItems(turn: Thread["turns"][number], fallbackAt: number): Item[] {
  const at = (turn.startedAt ?? fallbackAt) * 1000;
  const proposal = turn.items.findLast((raw) => raw.type === "plan");
  const items = turn.items.flatMap((raw) => {
    const item = mapItem(raw);
    return item ? [{ ...item, at: raw.startedAtMs ?? at }] : [];
  });
  const users = items.filter((item) => item.kind === "user");
  for (const extra of users.slice(1)) {
    if (extra.kind === "user") {
      extra.steer = true;
    }
  }
  const [user] = users;
  if (proposal && user?.kind === "user") {
    user.plan = proposedPlan(proposal.text);
  }
  return items;
}

export function threadItems(thread: Thread): Item[] {
  return thread.turns.flatMap((turn) => turnItems(turn, thread.createdAt));
}

export function threadTitle(thread: Thread) {
  return thread.name ?? (clip(stripBridgePreview(thread.preview), 80) || "(untitled)");
}
