import { bold, StyledText } from "@opentui/core";

import { stripTerminalEscapes } from "../shared/ansi.ts";
import { TOOL_MARK } from "../shared/format.ts";
import { parseMarkdown } from "../shared/markdown.ts";
import type { Item, ToolItem } from "../types.ts";
import { type Row, widthOf } from "./bars.ts";
import { fit, wrapCells, wrapWords } from "./cells.ts";
import { TAB, wrappedMarkdownRows } from "./md.ts";
import { chunk, clipRow, over, segmentChunk, TONE } from "./theme.ts";
import { clock, windowStart } from "./view.ts";

interface More {
  kind: "more";
  id: string;
  hidden: ToolItem[];
  failed: number;
}

type Step = Item | More;

const RUN_LIMIT = 6;
const EDGE = 2;

function tools(run: ToolItem[], open: Set<string>, pinned?: string): Step[] {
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

function steps(items: Item[], open: Set<string>, pinned?: string) {
  const rows: Step[] = [];
  let run: ToolItem[] = [];
  for (const item of items) {
    if (item.kind === "tool") {
      run.push(item);
    } else if (item.text.trim()) {
      rows.push(...tools(run, open, pinned), item);
      run = [];
    }
  }
  return [...rows, ...tools(run, open, pinned)];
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

function preview(step: Step, width: number): Row {
  if (step.kind === "more") {
    return [
      TONE.subtle.fg(`… ${step.hidden.length} more calls`),
      TONE.red.fg(step.failed ? ` · ${step.failed} failed` : ""),
    ];
  }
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

export class TimelinePanel {
  private rows: Step[] = [];
  private readonly open = new Set<string>();
  private at = 0;
  private expanded = false;
  private offset = 0;
  private room = 1;
  private width = 1;
  private body: { item: Item; width: number; lines: Row[] } | undefined;

  update(items: Item[], width: number, height: number) {
    this.width = width;
    this.room = Math.max(1, height - 1);
    const current = this.rows[this.at];
    const follow = !this.expanded && this.at >= this.rows.length - 1;
    const pinned = follow || current?.kind === "more" ? undefined : current?.id;
    this.rows = steps(items, this.open, pinned);
    const index = follow ? -1 : this.restoreIndex(current);
    if (index < 0) {
      this.move(Infinity);
    } else {
      this.at = index;
    }
  }

  /** Replayed text can get a fresh ID when the host re-reads provider history. */
  private restoreIndex(current: Step | undefined) {
    const index = this.rows.findIndex((row) => row.id === current?.id);
    if (index !== -1 || !current || !("text" in current)) {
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
    } else if (step) {
      this.expanded = !this.expanded;
      this.offset = 0;
    }
  }

  private unfolded(width: number) {
    const item = this.rows[this.at];
    if (!this.expanded || !item || item.kind === "more") {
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
    const count = this.body?.lines.length ?? 0;
    const range =
      shown > 0 && shown < count
        ? `  ·  lines ${this.offset + 1}–${this.offset + shown}/${count}`
        : "";
    return [bold(TONE.cream.fg("Timeline  ")), TONE.subtle.fg(position + range)];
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
