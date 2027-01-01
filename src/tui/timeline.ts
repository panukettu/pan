import { bold, StyledText } from "@opentui/core";

import { fit, wrapCells, wrapWords } from "../native/cells.ts";
import { stripTerminalEscapes } from "../shared/ansi.ts";
import { TOOL_MARK, clockTime } from "../shared/format.ts";
import { parseMarkdown } from "../shared/markdown.ts";
import { containsId, steps, stepText, type Step, type ToolsGroup } from "../shared/timeline.ts";
import type { Item } from "../types.ts";
import { type Row, widthOf } from "./bars.ts";
import { BORDER } from "./layout.ts";
import { TAB, wrappedMarkdownRows } from "./md.ts";
import { chunk, clipRow, over, segmentChunk, TONE } from "./theme.ts";
import { userLine, windowStart } from "./view.ts";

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

function timeColumn(at: number | undefined, width: number) {
  const time = at ? clockTime(new Date(at)) : "";
  return TONE.subtle.fg(width >= 35 ? fit(time, 10) : "");
}

function toolsPreview(step: ToolsGroup, width: number): Row {
  const count = step.tools.length;
  const text = `${count} ${count === 1 ? "tool call" : "tool calls"}`;
  return [
    timeColumn(step.tools[0]?.at, width),
    segmentChunk(TOOL_MARK[step.status]),
    TONE.subtle.fg(` ${text}`),
    TONE.red.fg(step.failed ? ` · ${step.failed} failed` : ""),
  ];
}

function itemPreview(step: Item, width: number): Row {
  const raw = step.kind === "tool" ? step.summary : step.text;
  const line = (/\S[^\n]*/u.exec(raw)?.[0] ?? "").replace(/^#{1,6}\s+/u, "");
  return [
    timeColumn(step.at, width),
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

function padded(row: Row, width: number): Row {
  return [...row, chunk(" ".repeat(Math.max(0, width - widthOf(row))))];
}

function summary(step: Step, width: number, selected: boolean, expanded: boolean) {
  const marker = expanded ? "▾ " : "› ";
  const user = step.kind === "user";
  const lead = TONE.accent.fg((user ? "" : " ") + (selected ? marker : "  "));
  const inner = user ? width - BORDER : width;
  const row = clipRow([lead, ...preview(step, width)], inner);
  if (user) {
    return userLine(padded(row, inner), selected);
  }
  return selected ? over(padded(row, width), TONE.select) : row;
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

  selectedText() {
    const step = this.rows[this.at];
    return step && stepText(step);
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
    return body.slice(this.offset, this.offset + page).map((row) => {
      if (item.kind === "user") {
        return userLine(padded([chunk("  "), ...row], width - BORDER));
      }
      return [chunk("    "), ...row];
    });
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
