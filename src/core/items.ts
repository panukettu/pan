import { clip } from "../shared/text.ts";
import type { Item, NoticeItem, TextItem, ToolAction, ToolItem, ToolStatus } from "../types.ts";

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

export function clipOutput(text: string) {
  return text.length > OUTPUT_MAX ? `${text.slice(0, OUTPUT_MAX)}\n…` : text;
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
  return key ? clip(String(fields[key]), SUMMARY_MAX) : null;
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
  const texts = items.flatMap((i) => (i.kind === "user" || i.kind === "assistant" ? [i.text] : []));
  return clip(texts.findLast((t) => t.trim()) ?? "", MESSAGE_MAX);
}

export function withTime<T extends Item>(item: T, at: number): T {
  return { ...item, at };
}
