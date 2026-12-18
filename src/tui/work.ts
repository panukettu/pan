import { type TextChunk, bold, italic } from "@opentui/core";

import { clipCells } from "../native/cells.ts";
import { TOOL_MARK } from "../shared/format.ts";
import type { Item, TextItem, ToolAction, ToolItem, ToolStatus } from "../types.ts";
import { TONE, chunk, clipRow, segmentChunk } from "./theme.ts";

const NL = "\n";
const PREVIEW_LINES = 3;
const OUTPUT_INDENT = "    ";
const TARGET_CELLS = 32;

/** The agent's work between two messages: its latest thought and the tool calls it made. */
export interface Work {
  kind: "work";
  thought: TextItem | null;
  tools: ToolItem[];
}

/** Reads and searches explore; other calls group by what they do. */
type Group = "explore" | "edit" | "run" | "web" | "delegate" | "other";

const GROUP: Record<ToolAction, Group> = {
  read: "explore",
  search: "explore",
  edit: "edit",
  run: "run",
  web: "web",
  delegate: "delegate",
  other: "other",
};

/** A group's verb while a call of it runs, and once all are done. */
const VERB: Record<Group, [string, string]> = {
  explore: ["Exploring", "Explored"],
  edit: ["Editing", "Edited"],
  run: ["Running", "Ran"],
  web: ["Browsing", "Browsed"],
  delegate: ["Delegating", "Delegated"],
  other: ["Calling", "Called"],
};

/** What the calls of an action count: one, many. */
const NOUN: Record<ToolAction, [string, string]> = {
  read: ["file", "files"],
  search: ["search", "searches"],
  edit: ["file", "files"],
  run: ["command", "commands"],
  web: ["page", "pages"],
  delegate: ["task", "tasks"],
  other: ["tool", "tools"],
};

const ACTION_ORDER: ToolAction[] = ["read", "search", "edit", "run", "web", "delegate", "other"];
const CD_PREFIX = /^cd \S+ *(?:&&|;) */u;

/** Tool calls and thinking between messages fold into one `Work`; other items stay as they are. */
export function foldWork(items: Item[]): (Item | Work)[] {
  const entries: (Item | Work)[] = [];
  for (const item of items) {
    if (item.kind === "tool" || (item.kind === "reasoning" && item.text.trim())) {
      addToWork(workAtEnd(entries), item);
    } else if (item.kind !== "reasoning") {
      entries.push(item);
    }
  }
  return entries;
}

function workAtEnd(entries: (Item | Work)[]) {
  const last = entries.at(-1);
  if (last?.kind === "work") {
    return last;
  }
  const work: Work = { kind: "work", thought: null, tools: [] };
  entries.push(work);
  return work;
}

function addToWork(work: Work, item: ToolItem | TextItem) {
  if (item.kind === "tool") {
    work.tools.push(item);
  } else {
    work.thought = item;
  }
}

/** Consecutive calls of the same group. */
function runsOf(tools: ToolItem[]) {
  const runs: ToolItem[][] = [];
  for (const tool of tools) {
    const run = runs.at(-1);
    if (run?.[0] && GROUP[run[0].action] === GROUP[tool.action]) {
      run.push(tool);
    } else {
      runs.push([tool]);
    }
  }
  return runs;
}

/** Running while a call runs; once all are done, failed if one failed. */
function runStatus(run: ToolItem[]): ToolStatus {
  if (run.some((t) => t.status === "running")) {
    return "running";
  }
  return run.some((t) => t.status === "failed") ? "failed" : "done";
}

/** "3 files, 2 searches": what the calls of each action counted. */
function counts(run: ToolItem[]) {
  return ACTION_ORDER.flatMap((action) => {
    const n = run.filter((t) => t.action === action).flatMap((t) => t.targets).length;
    const [one, many] = NOUN[action];
    return n > 0 ? [`${n} ${n === 1 ? one : many}`] : [];
  }).join(", ");
}

/** Files by name, commands without a leading `cd`. */
function shortTarget(action: ToolAction, target: string) {
  if (action === "read" || action === "edit") {
    return target.split("/").at(-1) || target;
  }
  return action === "run" ? target.replace(CD_PREFIX, "") : target;
}

/** Each target once, in order, with how many times it came up. */
function tally(run: ToolItem[]) {
  const seen = new Map<string, number>();
  for (const tool of run) {
    for (const target of tool.targets) {
      const name = clipCells(shortTarget(tool.action, target), TARGET_CELLS);
      seen.set(name, (seen.get(name) ?? 0) + 1);
    }
  }
  return [...seen].map(([name, n]) => (n > 1 ? `${name} ×${n}` : name)).join(" · ");
}

/** A failed call's input and the first and last few lines of its output. */
function failure(tool: ToolItem, width: number): TextChunk[] {
  const room = width - OUTPUT_INDENT.length;
  const lines = outputLines(tool);
  const shown = lines.length <= PREVIEW_LINES * 2 + 1 ? lines : elide(lines);
  const body = shown.map((line) => `${OUTPUT_INDENT}${clipCells(line, room)}${NL}`).join("");
  const head = `${OUTPUT_INDENT}${clipCells(tool.summary, room)}${NL}`;
  return [bold(TONE.red.fg(head)), TONE.red.fg(body)];
}

function elide(lines: string[]) {
  return [
    ...lines.slice(0, PREVIEW_LINES),
    `… ${lines.length - PREVIEW_LINES * 2} more lines`,
    ...lines.slice(-PREVIEW_LINES),
  ];
}

/** One row for a run of calls, what failed under it. */
function runChunks(run: ToolItem[], width: number): TextChunk[] {
  const status = runStatus(run);
  const [running, done] = VERB[GROUP[run[0]?.action ?? "other"]];
  const row = clipRow(
    [
      segmentChunk(TOOL_MARK[status]),
      TONE.cyan.fg(` ${status === "running" ? running : done} `),
      chunk(counts(run)),
      TONE.subtle.fg(`  ${tally(run)}`),
    ],
    width,
  );
  const failed = run.filter((t) => t.status === "failed").flatMap((t) => failure(t, width));
  return [...row, chunk(NL), ...failed];
}

function thoughtChunks(thought: TextItem, width: number): TextChunk[] {
  const words = thought.text.replaceAll(/\*\*|`/gu, "");
  return [TONE.subtle.fg(italic(`${clipCells(`thinking · ${words}`, width)}${NL}`))];
}

/** Collapsed work: the latest thought, then a row for each run of similar calls. */
export function workChunks(work: Work, width: number): TextChunk[] {
  const thought = work.thought ? thoughtChunks(work.thought, width) : [];
  return [...thought, ...runsOf(work.tools).flatMap((run) => runChunks(run, width))];
}

export function outputLines(item: ToolItem) {
  const output = item.output.replace(/\s+$/u, "");
  return output ? output.split(NL) : [];
}

/** Expanded: a call with its whole input line and output, red when it failed. */
export function toolChunks(item: ToolItem): TextChunk[] {
  const text = outputLines(item)
    .map((line) => `${OUTPUT_INDENT}${line}${NL}`)
    .join("");
  return [
    segmentChunk(TOOL_MARK[item.status]),
    TONE.cyan.fg(` ${item.name} `),
    chunk(item.summary),
    chunk(NL),
    item.status === "failed" ? TONE.red.fg(text) : TONE.subtle.fg(text),
  ];
}
