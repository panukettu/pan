import { clip } from "../shared/text.ts";
import type { Item, NoticeItem, TextItem, ToolItem, ToolStatus } from "../types.ts";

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
  if (!input || typeof input !== "object") {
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
  input: unknown;
  status?: ToolStatus;
  output?: string;
}

export function toolItem(spec: ToolSpec): ToolItem {
  return {
    id: spec.id,
    kind: "tool",
    name: spec.name,
    summary: summarizeInput(spec.input),
    status: spec.status ?? "running",
    output: clipOutput(spec.output ?? ""),
    at: Date.now(),
  };
}

export function notice(text: string, level: NoticeItem["level"] = "info"): NoticeItem {
  return { id: crypto.randomUUID(), kind: "notice", level, text, at: Date.now() };
}

export function withTime<T extends Item>(item: T, at: number): T {
  return { ...item, at };
}
