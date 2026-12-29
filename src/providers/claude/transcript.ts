import { notice, textItem, toolItem, withTime } from "../../core/items.ts";
import { stripBridgePreview } from "../../shared/bridge.ts";
import { shownMessage } from "../../shared/images.ts";
import { clip, sliceDetached } from "../../shared/text.ts";
import { parseJson } from "../../shared/wire.ts";
import type { Item, ToolAction, ToolItem } from "../../types.ts";
import { planFields } from "../plan.ts";

interface Block {
  type: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
}

/** The prompt side of a Messages API usage block: what one request put in the context window. */
export interface PromptUsage {
  input_tokens: number;
  cache_creation_input_tokens: number | null;
  cache_read_input_tokens: number | null;
}

interface CompactMetadata {
  trigger?: string;
  preTokens?: number;
}

export interface Line {
  type?: string;
  subtype?: string;
  cwd?: string;
  isMeta?: boolean;
  isSidechain?: boolean;
  /** the summary Claude writes as a user message right after a compaction boundary */
  isCompactSummary?: boolean;
  compactMetadata?: CompactMetadata;
  timestamp?: string;
  aiTitle?: string;
  customTitle?: string;
  summary?: string;
  /** on assistant lines: the reasoning effort the request ran at */
  effort?: string;
  message?: { role?: string; model?: string; content?: string | Block[]; usage?: PromptUsage };
}

const HIDDEN_USER_PREFIXES = ["<command-", "<local-command", "<system-reminder>", "Caveat:"];

export function parseLines(text: string): Line[] {
  const lines: Line[] = [];
  for (const raw of text.split("\n")) {
    const parsed = parseJson(raw);
    if (parsed && typeof parsed === "object") {
      lines.push(parsed);
    }
  }
  return lines;
}

export function promptContext(usage: PromptUsage, windowTokens: number | null) {
  const inputTokens =
    usage.input_tokens +
    (usage.cache_creation_input_tokens ?? 0) +
    (usage.cache_read_input_tokens ?? 0);
  return {
    usedTokens: inputTokens,
    windowTokens,
    inputTokens,
    ...(typeof usage.cache_read_input_tokens === "number" && {
      cacheReadTokens: usage.cache_read_input_tokens,
    }),
  };
}

export function resultText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .map((part: Block) => part.text ?? "")
    .filter(Boolean)
    .join("\n");
}

export function userText(line: Line) {
  const content = line.message?.content;
  if (line.isMeta || line.isSidechain || line.isCompactSummary) {
    return "";
  }
  const text = typeof content === "string" ? content : textOfBlocks(content ?? []);
  if (HIDDEN_USER_PREFIXES.some((p) => text.startsWith(p))) {
    return "";
  }
  return shownMessage(text, imagesOf(content));
}

/** One "" per image: Claude saves the picture without its name. */
function imagesOf(content: string | Block[] | undefined) {
  return Array.isArray(content) ? content.flatMap((b) => (b.type === "image" ? [""] : [])) : [];
}

function textOfBlocks(blocks: Block[]) {
  return blocks
    .filter((b) => b.type === "text")
    .map((b) => b.text ?? "")
    .join("\n");
}

export function titleOf(lines: Line[]) {
  let title = "";
  for (const line of lines) {
    const next = line.customTitle ?? line.aiTitle ?? (line.type === "summary" ? line.summary : "");
    if (next) {
      title = stripBridgePreview(next);
    }
  }
  return title;
}

export function firstPrompt(lines: Line[]) {
  const text = lines
    .filter((line) => line.type === "user")
    .map(userText)
    .find(Boolean);
  return text ? clip(text, 80) : "";
}

/** Claude Code's tools by what they do; MCP tools and the rest are "other". */
const ACTIONS: Record<string, ToolAction> = {
  Read: "read",
  NotebookRead: "read",
  Glob: "search",
  Grep: "search",
  LS: "search",
  Edit: "edit",
  MultiEdit: "edit",
  Write: "edit",
  NotebookEdit: "edit",
  Bash: "run",
  BashOutput: "run",
  KillShell: "run",
  TaskOutput: "run",
  TaskStop: "run",
  WebFetch: "web",
  WebSearch: "web",
  Task: "delegate",
  Agent: "delegate",
};

export function claudeTool(id: string, name: string, input: unknown) {
  return {
    ...toolItem({ id, name, action: ACTIONS[name] ?? "other", input }),
    ...planFields(name, input),
  };
}

function blockItem(block: Block): Item | null {
  if (block.type === "text" && block.text) {
    return textItem("assistant", block.text);
  }
  if (block.type === "thinking" && block.thinking) {
    return textItem("reasoning", block.thinking);
  }
  if (block.type === "tool_use" && block.id) {
    return claudeTool(block.id, block.name ?? "tool", block.input);
  }
  return null;
}

function assistantItems(line: Line, at: number): Item[] {
  const content = line.message?.content;
  if (!Array.isArray(content) || line.isSidechain) {
    return [];
  }
  return content.flatMap((block) => {
    const item = blockItem(block);
    return item ? [withTime(item, at)] : [];
  });
}

function applyResult(block: Block, tools: Map<string, ToolItem>) {
  const tool = block.type === "tool_result" ? tools.get(block.tool_use_id ?? "") : undefined;
  if (!tool) {
    return;
  }
  tool.status = block.is_error ? "failed" : "done";
  tool.output = sliceDetached(resultText(block.content), 4000);
  tools.delete(tool.id);
}

function applyResults(line: Line, tools: Map<string, ToolItem>) {
  const content = line.message?.content;
  if (!Array.isArray(content)) {
    return;
  }
  for (const block of content) {
    applyResult(block, tools);
  }
}

function trackTools(items: Item[], tools: Map<string, ToolItem>) {
  for (const item of items) {
    if (item.kind === "tool") {
      tools.set(item.id, item);
    }
  }
  return items;
}

export function compactNotice(meta: CompactMetadata | undefined) {
  const detail = [
    meta?.trigger,
    meta?.preTokens ? `${Math.round(meta.preTokens / 1000)}k tokens` : "",
  ]
    .filter(Boolean)
    .join(", ");
  return notice(detail ? `Conversation compacted (${detail})` : "Conversation compacted");
}

function lineItems(line: Line, tools: Map<string, ToolItem>): Item[] {
  const at = line.timestamp ? Date.parse(line.timestamp) : 0;
  if (line.subtype === "compact_boundary" && !line.isSidechain) {
    return [withTime(compactNotice(line.compactMetadata), at)];
  }
  if (line.type === "assistant") {
    return trackTools(assistantItems(line, at), tools);
  }
  if (line.type !== "user") {
    return [];
  }
  applyResults(line, tools);
  const text = userText(line);
  return text ? [withTime(textItem("user", text), at)] : [];
}

/** Convert a Claude Code session JSONL into timeline items. */
export function linesToItems(lines: Line[]): Item[] {
  const tools = new Map<string, ToolItem>();
  return lines.flatMap((line) => lineItems(line, tools));
}

function isHistoryLine(raw: string) {
  return (
    raw.includes('"assistant"') || raw.includes('"user"') || raw.includes('"compact_boundary"')
  );
}

/** Parse and fold one raw JSONL line into `items` without materializing the full transcript. */
export function foldHistoryLine(
  raw: string,
  subAgent: boolean,
  tools: Map<string, ToolItem>,
  items: Item[],
) {
  if (!isHistoryLine(raw)) {
    return;
  }
  const parsed = parseJson(raw);
  if (!parsed || typeof parsed !== "object") {
    return;
  }
  const line: Line = subAgent ? { ...parsed, isSidechain: false } : parsed;
  items.push(...lineItems(line, tools));
}
