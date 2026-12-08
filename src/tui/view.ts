import { StyledText, type TextChunk, bold, italic } from "@opentui/core";

import {
  NOTICE_MARK,
  PROVIDER_COLOR,
  STATE_MARK,
  TOOL_MARK,
  ago,
  contextPercent,
  modelName,
  sessionMark,
  tildify,
  twoDigits,
  until,
} from "../shared/format.ts";
import { CODE_GUTTER, markdownLines, parseMarkdown } from "../shared/markdown.ts";
import type {
  CodeBlock,
  Group,
  Item,
  MdBlock,
  NoticeItem,
  Segment,
  SessionInfo,
  TextItem,
  ToolItem,
  UsageReport,
  UsageWindow,
} from "../types.ts";
import { type Row, widthOf } from "./bars.ts";
import { cells, clipCells, clipStart, fit, splitCells, wrapCells, wrapWords } from "./cells.ts";
import type { Columns, Layout } from "./layout.ts";
import { HELP_KEYS } from "./slash.ts";
import {
  type Output,
  type TuiState,
  cursorGroup,
  groupMarked,
  visibleGroups,
  visibleSessions,
  waitingIds,
} from "./state.ts";
import {
  TONE,
  chunk,
  clipRow,
  levelTone,
  meter,
  over,
  painted,
  pill,
  segmentChunk,
} from "./theme.ts";

const NL = "\n";
const CURSOR = "▌";
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/** The glyph of a turn in progress at animation frame `frame`. */
export function spinner(frame: number) {
  return SPINNER[frame % SPINNER.length] ?? "";
}

function lineChunks(line: Segment[]) {
  return [...line.map(segmentChunk), chunk(NL)];
}

const WAITING = segmentChunk(STATE_MARK.waiting);

function stateChunk(state: TuiState, session: SessionInfo, waiting: boolean): TextChunk {
  if (waiting) {
    return WAITING;
  }
  const running = session.attached && session.state === "running";
  return running ? TONE.cyan.fg(spinner(state.spin)) : segmentChunk(sessionMark(session));
}

/** The row's first cell: a mark, else the cursor (bright while the list has the keys). */
function leadChunk(state: TuiState, marked: boolean, cursor: boolean) {
  if (marked) {
    return TONE.yellow.fg("✓");
  }
  if (!cursor) {
    return chunk(" ");
  }
  return state.focus === "list" ? TONE.accent.fg(CURSOR) : TONE.subtle.fg(CURSOR);
}

/** A column of `width` cells incl. its trailing space; empty when hidden. */
function cell(text: string, width: number) {
  return width > 0 ? `${fit(text, width - 1)} ` : "";
}

/** The model column: the name on a pill filled by the context use, or the name alone while that is unknown. */
function modelCell(session: SessionInfo, width: number): TextChunk[] {
  if (width <= 0) {
    return [];
  }
  const name = ` ${fit(session.model ? modelName(session.model) : "", width - 3)} `;
  const percent = contextPercent(session.context);
  const body = percent === null ? [TONE.subtle.fg(name)] : pill(name, percent);
  return [...body, chunk(" ")];
}

function rowCells(session: SessionInfo, columns: Columns) {
  return {
    meta: cell(ago(session.updatedAt), columns.meta),
    profile: cell(session.profile, columns.profile),
    cwd: cell(clipStart(tildify(session.cwd), columns.cwd - 1), columns.cwd),
    title: fit(session.title || session.id, columns.title),
  };
}

function sessionRow(state: TuiState, session: SessionInfo, columns: Columns, waiting: Set<string>) {
  const text = rowCells(session, columns);
  const selected = session.id === state.selected;
  const row = [
    leadChunk(state, state.marked.has(session.id), selected),
    stateChunk(state, session, waiting.has(session.id)),
    TONE.subtle.fg(` ${text.meta}`),
    painted(text.profile, PROVIDER_COLOR[session.provider]),
    ...modelCell(session, columns.model),
    TONE.subtle.fg(text.cwd),
    session.attached ? bold(text.title) : chunk(text.title),
    chunk(NL),
  ];
  return selected ? over(row, TONE.select) : row;
}

/** The slice of `count` rows that keeps `index` in view. */
function windowStart(index: number, count: number, height: number) {
  return Math.max(0, Math.min(Math.max(0, index) - Math.floor(height / 2), count - height));
}

interface Listed {
  id: string;
}

/** The `height` rows of `all` on screen, keeping the row with id `current` in view. */
function shown<T extends Listed>(all: T[], current: string | null | undefined, height: number) {
  const index = all.findIndex((row) => row.id === current);
  const start = windowStart(index, all.length, height);
  return all.slice(start, start + Math.max(0, height));
}

/** The session or group on list row `row` of `height` shown; null on an empty row. */
export function listRowId(state: TuiState, height: number, row: number) {
  const rows =
    state.view === "groups"
      ? shown(visibleGroups(state), cursorGroup(state)?.id, height)
      : shown(visibleSessions(state), state.selected, height);
  return rows[row]?.id ?? null;
}

function noSessions(state: TuiState) {
  if (state.filter && state.sessions.length > 0) {
    return `no sessions match "${state.filter}"`;
  }
  return "no sessions yet — type /new claude,codex,agy <prompt>";
}

/** The visible slice of the session list, keeping the selection in view. */
export function sessionList(state: TuiState, layout: Layout, height: number) {
  const sessions = visibleSessions(state);
  if (sessions.length === 0) {
    return new StyledText([TONE.subtle.fg(clipCells(noSessions(state), layout.list))]);
  }
  const waiting = new Set(waitingIds(state));
  const rows = shown(sessions, state.selected, height).flatMap((s) =>
    sessionRow(state, s, layout.columns, waiting),
  );
  return new StyledText(rows);
}

function groupRow(state: TuiState, group: Group, layout: Layout, cursor: boolean) {
  const members = state.sessions.filter((s) => group.sessionIds.includes(s.id));
  const waiting = new Set(waitingIds(state));
  const profiles = members.map((s) => s.profile).join(",") || "—";
  const meta = cell(ago(group.createdAt), layout.columns.meta);
  const count = `${group.sessionIds.length}× `;
  const width = Math.max(1, layout.list - 3 - cells(meta) - cells(count));
  const profileWidth = Math.min(cells(profiles) + 1, Math.floor(width / 2));
  const row = [
    leadChunk(state, groupMarked(state, group), cursor),
    members.some((s) => waiting.has(s.id)) ? WAITING : TONE.cyan.fg("⊞"),
    TONE.subtle.fg(` ${meta}`),
    TONE.accent.fg(count),
    bold(fit(group.title || group.id, width - profileWidth)),
    TONE.subtle.fg(fit(profiles, profileWidth)),
    chunk(NL),
  ];
  return cursor ? over(row, TONE.select) : row;
}

/** The groups view: one row per group, the cursor kept in view. */
export function groupList(state: TuiState, layout: Layout, height: number) {
  const groups = visibleGroups(state);
  if (groups.length === 0) {
    return new StyledText([
      TONE.subtle.fg(clipCells("no groups — /new with several profiles makes one", layout.list)),
    ]);
  }
  const cursor = cursorGroup(state);
  const rows = shown(groups, cursor?.id, height).flatMap((g) =>
    groupRow(state, g, layout, g.id === cursor?.id),
  );
  return new StyledText(rows);
}

const PREVIEW_LINES = 3;
const OUTPUT_INDENT = "    ";

function outputLines(item: ToolItem) {
  const output = item.output.replace(/\s+$/u, "");
  return output ? output.split("\n") : [];
}

function previewLine(line: string, width: number) {
  return `${OUTPUT_INDENT}${clipCells(line, width - OUTPUT_INDENT.length)}`;
}

/** First and last few lines, each clipped to one row. */
function preview(lines: string[], width: number) {
  if (lines.length <= PREVIEW_LINES * 2 + 1) {
    return lines.map((line) => previewLine(line, width));
  }
  return [
    ...lines.slice(0, PREVIEW_LINES),
    `… ${lines.length - PREVIEW_LINES * 2} more lines`,
    ...lines.slice(-PREVIEW_LINES),
  ].map((line) => previewLine(line, width));
}

/** A failed tool's output is red, collapsed or expanded; other output is subtle and only shows expanded. */
function outputBody(item: ToolItem, lines: string[], expanded: boolean, width: number) {
  const failed = item.status === "failed";
  if (!expanded && !failed) {
    return [];
  }
  const shown = expanded ? lines.map((line) => `${OUTPUT_INDENT}${line}`) : preview(lines, width);
  const text = shown.map((line) => `${line}${NL}`).join("");
  return [failed ? TONE.red.fg(text) : TONE.subtle.fg(text)];
}

/** Collapsed: a failed tool's output as a preview, other tools' as a line count. Expanded: all of it. */
function toolChunks(item: ToolItem, expanded: boolean, width: number) {
  const lines = outputLines(item);
  const counted = !expanded && item.status !== "failed" && lines.length > 0;
  return [
    segmentChunk(TOOL_MARK[item.status]),
    TONE.cyan.fg(` ${item.name} `),
    chunk(item.summary),
    counted ? TONE.subtle.fg(` · ${lines.length} lines`) : chunk(""),
    chunk(NL),
    ...outputBody(item, lines, expanded, width),
  ];
}

function noticeChunks(item: NoticeItem) {
  const mark = NOTICE_MARK[item.level];
  return [painted(`${mark.text} ${item.text}`, ...mark.styles), chunk(NL)];
}

/** How the transcript renders: its width, whether tool output and thinking show in full, the reply lead. */
interface TranscriptView {
  width: number;
  expanded: boolean;
  /** the session's provider color on a mark that starts each assistant reply */
  lead: TextChunk;
}

const TAB = "    ";

/** Code lines wrap to rows that fit behind the gutter; tabs become spaces. */
function wrapCode(block: CodeBlock, width: number): CodeBlock {
  const lines = block.lines.flatMap((line) =>
    wrapCells(line.replaceAll("\t", TAB), width - cells(CODE_GUTTER)),
  );
  return { ...block, lines };
}

function markdownChunks(blocks: MdBlock[], width: number) {
  const wrapped = blocks.map((b) => (b.kind === "code" ? wrapCode(b, width) : b));
  return markdownLines(wrapped, width).flatMap(lineChunks);
}

/** The lead goes on a line of its own above a reply that opens with code, so the gutter stays aligned. */
function assistantChunks(item: TextItem, view: TranscriptView): TextChunk[] {
  const blocks = parseMarkdown(item.text);
  return [
    view.lead,
    chunk(blocks[0]?.kind === "code" ? NL : ""),
    ...markdownChunks(blocks, view.width),
    chunk(NL),
  ];
}

function clock(at: number, now = new Date()) {
  const date = new Date(at);
  const time = `${twoDigits(date.getHours())}:${twoDigits(date.getMinutes())}`;
  if (date.toDateString() === now.toDateString()) {
    return time;
  }
  return `${date.getFullYear()}-${twoDigits(date.getMonth() + 1)}-${twoDigits(date.getDate())} ${time}`;
}

/** the bar, a space either side of the text */
const USER_CHROME = 3;

/** One row of a user message: the bar, the text on the block's tint, `tail` (the time, or its room) at the right. */
function userRow(text: string, width: number, tail: string): TextChunk[] {
  return [
    TONE.accent.fg(CURSOR),
    TONE.surface.bg(TONE.cream.fg(` ${fit(text, width)} `)),
    TONE.surface.bg(TONE.subtle.fg(tail)),
    chunk(NL),
  ];
}

/** Each user message opens a turn: a tinted block across the transcript, its time (when known) at the right. */
function userChunks(item: TextItem, width: number): TextChunk[] {
  const time = item.at ? `${clock(item.at)} ` : "";
  const room = Math.max(1, width - USER_CHROME - cells(time));
  const rows = item.text
    .trimEnd()
    .split(NL)
    .flatMap((line) => wrapWords(line.replaceAll("\t", TAB), room));
  const blank = " ".repeat(cells(time));
  return [...rows.flatMap((row, i) => userRow(row, room, i === 0 ? time : blank)), chunk(NL)];
}

/** Collapsed: one subtle line with the first words. Expanded (with tool output): all of it, subtle. */
function reasoningChunks(item: TextItem, view: TranscriptView): TextChunk[] {
  if (view.expanded) {
    const blocks = parseMarkdown(item.text);
    const body = markdownChunks(blocks, view.width).map((c) => TONE.subtle.fg(c));
    return [TONE.subtle.fg(italic("thinking · ")), ...body];
  }
  const words = item.text.replaceAll(/\*\*|`/gu, "");
  return [TONE.subtle.fg(italic(`${clipCells(`thinking · ${words}`, view.width)}${NL}`))];
}

function textChunks(item: TextItem, view: TranscriptView): TextChunk[] {
  if (!item.text.trim()) {
    return [];
  }
  if (item.kind === "user") {
    return userChunks(item, view.width);
  }
  return item.kind === "reasoning" ? reasoningChunks(item, view) : assistantChunks(item, view);
}

const METER_MIN = 6;
const METER_MAX = 20;
const LABEL_MIN = 2;
/** the spaces around the label, " 100%" */
const WINDOW_TEXT = 7;
/** " ↻23h59m" */
const RESET_CELLS = 8;

/** `text` in rows of at most `inner` cells, each after a space. */
function indented(text: string, inner: number) {
  return wrapWords(text, inner - 1)
    .map((line) => ` ${line}${NL}`)
    .join("");
}

/**
 * One row per window, at most `inner` cells: label, meter, percent, time to reset. A label too long for its column
 * gets the row above.
 */
function usageWindow(report: UsageReport, inner: number) {
  const longest = Math.max(LABEL_MIN, ...report.windows.map((w) => cells(w.label)));
  const fixed = WINDOW_TEXT + RESET_CELLS;
  const label = Math.max(LABEL_MIN, Math.min(longest, inner - fixed - METER_MIN));
  const width = Math.max(METER_MIN, Math.min(METER_MAX, inner - fixed - label));
  const room = inner - label - width - WINDOW_TEXT;
  return report.windows.flatMap((w) => [
    TONE.subtle.fg(cells(w.label) > label ? indented(w.label, inner) : ""),
    TONE.subtle.fg(` ${fit(cells(w.label) > label ? "" : w.label, label)} `),
    ...meter(w.usedPercent, width),
    levelTone(w.usedPercent).fg(` ${String(Math.round(w.usedPercent)).padStart(3)}%`),
    TONE.subtle.fg(w.resetsAt ? clipCells(` ↻${until(w.resetsAt)}`, room) : ""),
    chunk(NL),
  ]);
}

/** The usage panel, `width` cells including its border. */
export function usagePanel(reports: UsageReport[], width: number) {
  if (reports.length === 0) {
    return new StyledText([TONE.subtle.fg("usage: loading…")]);
  }
  const inner = width - 2;
  const chunks = reports.flatMap((r) => [
    bold(TONE.cream.fg(clipCells(r.label, inner))),
    TONE.subtle.fg(r.note ? clipCells(` ${r.note}`, Math.max(0, inner - cells(r.label))) : ""),
    chunk(NL),
    ...(r.error ? [TONE.red.fg(indented(r.error, inner))] : usageWindow(r, inner)),
  ]);
  return new StyledText(chunks);
}

/** a source's label in the rows above the list, at most */
const ROW_LABEL = 14;

function windowChunks(w: UsageWindow): TextChunk[] {
  return [
    TONE.subtle.fg(`  ${w.label} `),
    levelTone(w.usedPercent).fg(`${String(Math.round(w.usedPercent)).padStart(3)}%`),
    TONE.subtle.fg(w.resetsAt ? ` ↻${until(w.resetsAt)}` : ""),
  ];
}

/** A source's rows: its label, then its windows (or error) side by side, wrapping under the label. */
function sourceRows(report: UsageReport, label: number, inner: number): Row[] {
  const entries = report.error
    ? wrapWords(report.error, inner - label - 2).map((line) => [TONE.red.fg(`  ${line}`)])
    : report.windows.map((w) => windowChunks(w));
  const rows: Row[] = [];
  let row: Row = [bold(TONE.cream.fg(fit(report.label, label)))];
  for (const entry of entries) {
    if (row.length > 1 && widthOf(row) + widthOf(entry) > inner) {
      rows.push(row);
      row = [chunk(" ".repeat(label))];
    }
    row = [...row, ...entry];
  }
  return [...rows, row].map((r) => clipRow(r, inner));
}

/** The usage panel above the list, `width` cells incl. its border: rows per source, its windows side by side. */
export function usageRows(reports: UsageReport[], width: number) {
  if (reports.length === 0) {
    return usagePanel(reports, width);
  }
  const label = Math.min(ROW_LABEL, Math.max(...reports.map((r) => cells(r.label))));
  const rows = reports.flatMap((r) => sourceRows(r, label, width - 2));
  return new StyledText(rows.flatMap((row, i) => (i === 0 ? row : [chunk(NL), ...row])));
}

function peak(report: UsageReport) {
  return Math.max(0, ...report.windows.map((w) => w.usedPercent));
}

/** A source's fullest window in a few cells, for narrow terminals. */
export function usageSummary(report: UsageReport): TextChunk[] {
  const level = levelTone(peak(report));
  return [
    TONE.subtle.fg(`${clipCells(report.label, 12)} `),
    report.error ? TONE.red.fg("!") : level.fg(`${Math.round(peak(report))}%`),
  ];
}

function itemChunks(item: Item, view: TranscriptView): TextChunk[] {
  if (item.kind === "tool") {
    return toolChunks(item, view.expanded, view.width);
  }
  return item.kind === "notice" ? noticeChunks(item) : textChunks(item, view);
}

/** Kinds that end without a blank line: a reply or a user message right after one gets a blank line first. */
const DENSE = new Set<Item["kind"]>(["tool", "notice", "reasoning"]);
const SPACED = new Set<Item["kind"]>(["assistant", "user"]);

function itemsChunks(items: Item[], view: TranscriptView) {
  return items.flatMap((item, i) => {
    const prev = items[i - 1];
    const gap = SPACED.has(item.kind) && prev !== undefined && DENSE.has(prev.kind);
    return [chunk(gap ? NL : ""), ...itemChunks(item, view)];
  });
}

/** Trailing line breaks would leave empty rows under the latest output. */
function trimEnd(chunks: TextChunk[]) {
  const end = chunks.findLastIndex((c) => c.text.trim() !== "");
  const last = chunks[end];
  return last ? [...chunks.slice(0, end), { ...last, text: last.text.trimEnd() }] : [];
}

function selectedSession(state: TuiState) {
  return state.sessions.find((s) => s.id === state.selected);
}

/** Everything the transcript is drawn from: equal keys draw the same transcript. */
export function transcriptKey(state: TuiState, width: number): unknown[] {
  const id = state.selected ?? "";
  const timeline = state.timelines.get(id);
  const provider = selectedSession(state)?.provider;
  return [
    state.output,
    width,
    id,
    provider,
    state.expanded.has(id),
    timeline,
    ...(timeline?.items ?? []),
  ];
}

export function sameKey(a: unknown[], b: unknown[]) {
  return a.length === b.length && a.every((value, i) => value === b[i]);
}

/** A help line: a heading, or a row whose keys stand out from what they do. */
function helpLine(line: string): TextChunk[] {
  if (!line.startsWith(" ")) {
    return [bold(TONE.cream.fg(line)), chunk(NL)];
  }
  const [keys, about] = splitCells(line, HELP_KEYS);
  return [TONE.accent.fg(keys), chunk(about), chunk(NL)];
}

/** Help as rows of keys; an /ask answer renders like a reply. */
function outputText({ text, kind }: Output, width: number) {
  const chunks =
    kind === "help" ? text.split(NL).flatMap(helpLine) : markdownChunks(parseMarkdown(text), width);
  return new StyledText(trimEnd(chunks));
}

/** The selected session's transcript, `width` cells wide, or the output shown instead. */
export function transcript(state: TuiState, width: number) {
  if (state.output !== null) {
    return outputText(state.output, width);
  }
  const id = state.selected ?? "";
  const timeline = state.timelines.get(id);
  if (!timeline) {
    return new StyledText([
      TONE.subtle.fg("↑ ↓ pick a session — → or enter writes to it, ? shows every key"),
    ]);
  }
  if (!timeline.loaded) {
    return new StyledText([TONE.subtle.fg("loading…")]);
  }
  const provider = selectedSession(state)?.provider;
  const lead = provider ? painted("● ", PROVIDER_COLOR[provider]) : chunk("● ");
  const view: TranscriptView = { width, expanded: state.expanded.has(id), lead };
  return new StyledText(trimEnd(itemsChunks(timeline.items, view)));
}
