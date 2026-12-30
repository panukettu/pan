import { isJson } from "../shared/config.ts";
import { isCompaction } from "../shared/items.ts";
import { clip, sliceDetached } from "../shared/text.ts";
import type {
  Item,
  NoticeItem,
  PendingPrompt,
  SessionState,
  TextItem,
  ToolAction,
  ToolItem,
  ToolStatus,
} from "../types.ts";

const SUMMARY_MAX = 160;
const OUTPUT_MAX = 4000;

const SUMMARY_KEYS = [
  "command",
  "CommandLine",
  "cmd",
  "file_path",
  "path",
  "AbsolutePath",
  "TargetFile",
  "pattern",
  "Query",
  "query",
  "url",
  "description",
  "prompt",
];

export function commandExit(result: unknown) {
  if (!isJson(result)) {
    return {};
  }
  const exitCode = result["exitCode"] ?? result["exit_code"] ?? result["ExitCode"];
  return typeof exitCode === "number" ? { exitCode } : {};
}

export function clipOutput(text: string) {
  return text.length > OUTPUT_MAX ? `${sliceDetached(text, OUTPUT_MAX)}\n…` : text;
}

function pickValue(input: Record<string, unknown>) {
  const key = SUMMARY_KEYS.find((k) => typeof input[k] === "string");
  if (key) {
    return String(input[key]);
  }
  if (Array.isArray(input["command"])) {
    return input["command"].join(" ");
  }
  return JSON.stringify(input);
}

export function summarizeInput(input: unknown) {
  if (typeof input === "string") {
    return clip(input, SUMMARY_MAX);
  }
  if (!input || typeof input !== "object" || Object.keys(input).length === 0) {
    return "";
  }
  return clip(pickValue(Object.fromEntries(Object.entries(input))), SUMMARY_MAX);
}

export function textItem(
  kind: TextItem["kind"],
  text: string,
  id: string = crypto.randomUUID(),
): TextItem {
  return { id, kind, text, at: Date.now() };
}

export interface ToolSpec {
  id: string;
  name: string;
  action: ToolAction;
  input: unknown;
  /** what the call is about, when its input doesn't say */
  targets?: string[];
  status?: ToolStatus;
  output?: string;
}

/** Input keys that name what a call of each action is about, by provider (claude, agy) */
const TARGET_KEYS: Record<ToolAction, string[]> = {
  read: ["file_path", "notebook_path", "AbsolutePath", "path"],
  search: ["pattern", "Query", "query", "path"],
  edit: ["file_path", "notebook_path", "TargetFile", "AbsolutePath", "path"],
  run: ["command", "CommandLine", "cmd"],
  web: ["url", "Url", "query", "Query"],
  delegate: ["description", "prompt"],
  other: [],
};

function targetOf(action: ToolAction, input: unknown) {
  if (!input || typeof input !== "object") {
    return null;
  }
  const fields = Object.fromEntries(Object.entries(input));
  const key = TARGET_KEYS[action].find((k) => typeof fields[k] === "string");
  if (!key) {
    return null;
  }
  const value = String(fields[key]).trim();
  return clip(action === "run" ? value.replaceAll(/[\r\n]+/gu, " ↵ ") : value, SUMMARY_MAX);
}

/** A call of another kind goes by its tool's name, as does one whose input says nothing. */
function fallbackTarget(spec: ToolSpec, summary: string) {
  return spec.action === "other" || !summary ? spec.name : summary;
}

export function toolItem(spec: ToolSpec): ToolItem {
  const summary = summarizeInput(spec.input);
  return {
    id: spec.id,
    kind: "tool",
    name: spec.name,
    action: spec.action,
    summary,
    targets: spec.targets ?? [targetOf(spec.action, spec.input) ?? fallbackTarget(spec, summary)],
    status: spec.status ?? "running",
    output: clipOutput(spec.output ?? ""),
    at: Date.now(),
  };
}

export function notice(text: string, level: NoticeItem["level"] = "info"): NoticeItem {
  return { id: crypto.randomUUID(), kind: "notice", level, text, at: Date.now() };
}

const MESSAGE_MAX = 200;

/** The latest user or agent message in `items` in one line; empty when there is none. */
export function latestMessage(items: Item[]) {
  const texts = beforeCompaction(items).flatMap((i) =>
    i.kind === "user" || i.kind === "assistant" ? [i.text] : [],
  );
  return clip(texts.findLast((t) => t.trim()) ?? "", MESSAGE_MAX);
}

/** The items without closing `/compact` turns, which say nothing about the work. */
function beforeCompaction(items: Item[]): Item[] {
  const at = items.findLastIndex((i) => i.kind === "user");
  const last = items[at];
  return last && isCompaction(last) ? beforeCompaction(items.slice(0, at)) : items;
}

/** Final reply: assistant text after the most recent user message or tool call. */
export function lastReply(all: Item[]) {
  const items = beforeCompaction(all);
  const after = items.findLastIndex((i) => i.kind === "user" || i.kind === "tool");
  return items
    .slice(after + 1)
    .flatMap((i) => (i.kind === "assistant" && i.text.trim() ? [i.text] : []))
    .join("\n\n")
    .trim();
}

export function withTime<T extends Item>(item: T, at: number): T {
  return { ...item, at };
}

const STATUS_MAX = 80;
const CD_PREFIX = /^cd \S+ *(?:&&|;) */u;

const ACTION_VERB: Record<ToolAction, string> = {
  read: "Reading",
  search: "Searching",
  edit: "Editing",
  run: "Running",
  web: "Browsing",
  delegate: "Delegating",
  other: "Calling",
};

function shortTarget(action: ToolAction, target: string) {
  if (action === "read" || action === "edit") {
    return target.split("/").at(-1) || target;
  }
  return action === "run" ? target.replace(CD_PREFIX, "") : target;
}

function toolStatus(tool: ToolItem) {
  const target = shortTarget(tool.action, tool.targets[0] ?? tool.name);
  return clip(`${ACTION_VERB[tool.action]} ${target}`.trim(), STATUS_MAX);
}

function reasoningStatus(text: string) {
  const first = text.split("\n").find((line) => line.trim()) ?? "";
  const clean = first
    .replace(/^#+\s*/u, "")
    .replaceAll(/\*\*|`/gu, "")
    .trim();
  return clean ? clip(clean, STATUS_MAX) : "Thinking…";
}

function turnItems(items: Item[]) {
  const lastUser = items.findLastIndex((i) => i.kind === "user");
  return lastUser === -1 ? items : items.slice(lastUser + 1);
}

function activeItemStatus(active: Item[]) {
  const runningTool = active.findLast(
    (i): i is ToolItem => i.kind === "tool" && i.status === "running",
  );
  if (runningTool) {
    return toolStatus(runningTool);
  }
  const latest = active.at(-1);
  if (!latest) {
    return "Working…";
  }
  if (latest.kind === "reasoning") {
    return reasoningStatus(latest.text);
  }
  return latest.kind === "assistant" && latest.text.trim() ? "Responding…" : "Working…";
}

/** One-line live activity while a session is working; empty when idle or closed. */
export function liveStatus(items: Item[], prompts: PendingPrompt[], state: SessionState) {
  if (state !== "running" && state !== "waiting") {
    return "";
  }
  const [first] = prompts;
  if (first) {
    return clip(`waiting: ${first.title}`, STATUS_MAX);
  }
  return activeItemStatus(turnItems(items));
}
