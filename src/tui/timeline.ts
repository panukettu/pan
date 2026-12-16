import { bold, StyledText } from "@opentui/core";

import { stripTerminalEscapes } from "../shared/ansi.ts";
import { TOOL_MARK } from "../shared/format.ts";
import { parseMarkdown } from "../shared/markdown.ts";
import type { Item, ToolItem, ToolStatus } from "../types.ts";
import { type Row, widthOf } from "./bars.ts";
import { fit, wrapCells, wrapWords } from "./cells.ts";
import { TAB, wrappedMarkdownRows } from "./md.ts";
import { chunk, clipRow, over, segmentChunk, TONE } from "./theme.ts";
import { clock, windowStart } from "./view.ts";

interface ToolsGroup {
  kind: "tools";
  id: string;
  tools: ToolItem[];
  failed: number;
  status: ToolStatus;
}

interface More {
  kind: "more";
  id: string;
  hidden: ToolItem[];
  failed: number;
}

type Step = Item | ToolsGroup | More;

interface StepOptions {
  showTools: boolean;
  open: Set<string>;
  pinned: string | undefined;
}

const RUN_LIMIT = 6;
const EDGE = 2;

function runStatus(run: ToolItem[]): ToolStatus {
  if (run.some((item) => item.status === "running")) {
    return "running";
  }
  return run.some((item) => item.status === "failed") ? "failed" : "done";
}

function foldedRun(run: ToolItem[], open: Set<string>, pinned?: string): Step[] {
  const first = run[EDGE];
  if (run.length <= RUN_LIMIT || !first || open.has(first.id)) {
    return run;
  }
  const middle = run.slice(EDGE, -EDGE);
  if (middle.some((item) => item.id === pinned)) {
    open.add(first.id);
    return run;
  }
  const failed = middle.filter((item) => item.status === "failed").length;
  const more: More = { kind: "more", id: first.id, hidden: middle, failed };
  return [...run.slice(0, EDGE), more, ...run.slice(-EDGE)];
}

function toolSteps(run: ToolItem[], opts: StepOptions): Step[] {
  const [first] = run;
  if (!first) {
    return [];
  }
  if (opts.showTools) {
    return foldedRun(run, opts.open, opts.pinned);
  }
  if (opts.open.has(first.id) || run.some((item) => item.id === opts.pinned)) {
    opts.open.add(first.id);
    return run;
  }
  const failed = run.filter((item) => item.status === "failed").length;
  return [{ kind: "tools", id: first.id, tools: run, failed, status: runStatus(run) }];
}

function steps(items: Item[], opts: StepOptions) {
  const rows: Step[] = [];
  let run: ToolItem[] = [];
  for (const item of items) {
    if (item.kind === "tool") {
      run.push(item);
    } else if (item.text.trim()) {
      rows.push(...toolSteps(run, opts), item);
      run = [];
    }
  }
  return [...rows, ...toolSteps(run, opts)];
}

function containsId(step: Step, id: string) {
  if (step.id === id) {
    return true;
  }
  if (step.kind === "tools") {
    return step.tools.some((item) => item.id === id);
  }
  return step.kind === "more" && step.hidden.some((item) => item.id === id);
}

function label(item: Item, width: number) {
  if (item.kind === "tool") {
    return [segmentChunk(TOOL_MARK[item.status]), TONE.cyan.fg(fit(` ${item.name}`, width - 1))];
  }
  if (item.kind === "notice" && item.level === "error") {
    return [TONE.red.fg(fit("error", width))];
  }
  const tone = {
    user: TONE.accent,
    assistant: TONE.blue,
    reasoning: TONE.subtle,
    notice: TONE.yellow,
  };
  return [tone[item.kind].fg(fit(item.kind === "user" ? "you" : item.kind, width))];
}

function toolsPreview(step: ToolsGroup, width: number): Row {
  const [first] = step.tools;
  const time = first?.at ? clock(first.at).slice(-5) : "";
  const count = step.tools.length;
  const text = `${count} ${count === 1 ? "tool call" : "tool calls"}`;
  return [
    TONE.subtle.fg(width >= 35 ? fit(time, 7) : ""),
    segmentChunk(TOOL_MARK[step.status]),
    TONE.subtle.fg(` ${text}`),
    TONE.red.fg(step.failed ? ` · ${step.failed} failed` : ""),
  ];
}

function itemPreview(step: Item, width: number): Row {
  const time = step.at ? clock(step.at).slice(-5) : "";
  const raw = step.kind === "tool" ? step.summary : step.text;
  const line = (/\S[^\n]*/u.exec(raw)?.[0] ?? "").replace(/^#{1,6}\s+/u, "");
  return [
    TONE.subtle.fg(width >= 35 ? fit(time, 7) : ""),
    ...label(step, Math.min(10, Math.floor(width / 3))),
    chunk(" "),
    chunk(stripTerminalEscapes(line).replaceAll(/\s+/gu, " ")),
  ];
}

function preview(step: Step, width: number): Row {
  if (step.kind === "more") {
    return [
      TONE.subtle.fg(`… ${step.hidden.length} more calls`),
      TONE.red.fg(step.failed ? ` · ${step.failed} failed` : ""),
    ];
  }
  return step.kind === "tools" ? toolsPreview(step, width) : itemPreview(step, width);
}

function summary(step: Step, width: number, selected: boolean, expanded: boolean) {
  const marker = expanded ? "▾ " : "› ";
  const lead = TONE.accent.fg(selected ? marker : "  ");
  const row = clipRow([lead, ...preview(step, width)], width);
  if (!selected) {
    return row;
  }
  const padding = Math.max(0, width - widthOf(row));
  return over([...row, chunk(" ".repeat(padding))], TONE.select);
}

function detail(item: Item, width: number): Row[] {
  if (item.kind === "assistant" || item.kind === "reasoning") {
    return wrappedMarkdownRows(parseMarkdown(item.text), width);
  }
  if (item.kind === "tool") {
    const tone = item.status === "failed" ? TONE.red : TONE.subtle;
    const input = stripTerminalEscapes(`${item.name} ${item.summary}`).replaceAll("\t", TAB);
    const output = stripTerminalEscapes(item.output).trimEnd().replaceAll("\t", TAB);
    return [
      ...wrapWords(input, width).map((line) => [TONE.cyan.fg(line)]),
      ...(output ? output.split("\n") : []).flatMap((line) =>
        wrapCells(line, width).map((s) => [tone.fg(s)]),
      ),
    ];
  }
  return item.text
    .split("\n")
    .flatMap((line) => wrapWords(line.replaceAll("\t", TAB), width).map((s) => [chunk(s)]));
}

function isToolStep(step: Step | undefined) {
  return step?.kind === "tool" || step?.kind === "more";
}

function pinnedForToggle(showTools: boolean, current: Step | undefined) {
  return showTools && current && current.kind !== "tools" ? current.id : undefined;
}

export class TimelinePanel {
  private items: Item[] = [];
  private rows: Step[] = [];
  private readonly open = new Set<string>();
  private showTools = false;
  private at = 0;
  private expanded = false;
  private offset = 0;
  private room = 1;
  private width = 1;
  private body: { item: Item; width: number; lines: Row[] } | undefined;

  update(items: Item[], width: number, height: number) {
    this.items = items;
    this.width = width;
    this.room = Math.max(1, height - 1);
    const current = this.rows[this.at];
    const follow = !this.expanded && this.at >= this.rows.length - 1;
    const isGroup = current?.kind === "more" || current?.kind === "tools";
    this.applyRows(current, follow, follow || isGroup ? undefined : current?.id);
  }

  toggleTools() {
    const current = this.rows[this.at];
    const follow = !this.expanded && this.at >= this.rows.length - 1;
    this.showTools = !this.showTools;
    this.open.clear();
    if (!this.showTools && isToolStep(current)) {
      this.collapse();
    }
    this.applyRows(current, follow, pinnedForToggle(this.showTools, current));
  }

  private collapse() {
    this.expanded = false;
    this.body = undefined;
    this.offset = 0;
  }

  private applyRows(current: Step | undefined, follow: boolean, pinned?: string) {
    this.rows = steps(this.items, { showTools: this.showTools, open: this.open, pinned });
    const index = follow ? -1 : this.restoreIndex(current);
    if (index < 0) {
      this.move(Infinity);
    } else {
      this.at = index;
    }
  }

  /** Replayed text can get a fresh ID when the host re-reads provider history. */
  private restoreIndex(current: Step | undefined) {
    if (!current) {
      return -1;
    }
    const index = this.rows.findIndex((row) => containsId(row, current.id));
    if (index !== -1 || !("text" in current)) {
      return index;
    }
    const row = this.rows[this.at];
    return row?.kind === current.kind && row.text === current.text ? this.at : -1;
  }

  move(delta: number) {
    this.at = Math.max(0, Math.min(this.rows.length - 1, this.at + delta));
    this.expanded = false;
    this.body = undefined;
    this.offset = 0;
  }

  scroll(delta: number) {
    if (this.expanded) {
      this.offset += delta;
    } else {
      this.move(delta);
    }
  }

  page(direction: number) {
    this.scroll(direction * Math.max(1, this.room - 1));
  }

  toggle() {
    const step = this.rows[this.at];
    if (step?.kind === "more") {
      this.open.add(step.id);
      this.rows.splice(this.at, 1, ...step.hidden);
    } else if (step?.kind === "tools") {
      this.open.add(step.id);
      this.rows.splice(this.at, 1, ...step.tools);
    } else if (step) {
      this.expanded = !this.expanded;
      this.offset = 0;
    }
  }

  private unfolded(width: number) {
    const item = this.rows[this.at];
    if (!this.expanded || !item || item.kind === "more" || item.kind === "tools") {
      return [];
    }
    if (this.body?.item !== item || this.body.width !== width) {
      this.body = { item, width, lines: detail(item, Math.max(1, width - 4)) };
    }
    const body = this.body.lines;
    const page = Math.max(0, this.room - 1);
    this.offset = Math.max(0, Math.min(this.offset, body.length - page));
    return body.slice(this.offset, this.offset + page).map((row) => [chunk("    "), ...row]);
  }

  private title(shown: number) {
    const position = this.rows.length ? `${this.at + 1}/${this.rows.length}` : "empty";
    const mode = this.showTools ? "  ·  tools" : "";
    const count = this.body?.lines.length ?? 0;
    const range =
      shown > 0 && shown < count
        ? `  ·  lines ${this.offset + 1}–${this.offset + shown}/${count}`
        : "";
    return [bold(TONE.cream.fg("Timeline  ")), TONE.subtle.fg(position + mode + range)];
  }

  render() {
    const { width } = this;
    const body = this.unfolded(width);
    const count = this.room - body.length;
    const start = windowStart(this.at, this.rows.length, count);
    const visible = this.rows.slice(start, start + count);
    const lines = visible.map((step, i) => {
      const selected = start + i === this.at;
      return summary(step, width, selected, selected && this.expanded);
    });
    lines.splice(this.at - start + 1, 0, ...body);
    const title = this.title(body.length);
    return new StyledText([title, ...lines].flatMap((row, i) => [chunk(i ? "\n " : " "), ...row]));
  }
}
