import { type InputRenderable, StyledText, type TextChunk, bold, italic } from "@opentui/core";

import { cells, clipCells, clipStart, fit, splitCells, wrapWords } from "../native/cells.ts";
import { taskListMessages, workKey } from "../shared/agent-output.ts";
import {
  NOTICE_MARK,
  PROVIDER_COLOR,
  STATE_MARK,
  ago,
  clockTime,
  contextPercent,
  homed,
  modelName,
  panWorktreeFolder,
  sessionMark,
  shortId,
  twoDigits,
  until,
} from "../shared/format.ts";
import { markdownSource, parseMarkdown } from "../shared/markdown.ts";
import { isProvider } from "../shared/modes.ts";
import { locateHit } from "../shared/transcript-search.ts";
import type {
  Group,
  Item,
  MdBlock,
  NoticeItem,
  ProviderId,
  RemoteHost,
  SessionInfo,
  TextItem,
  TranscriptHit,
  UsageReport,
  UsageWindow,
} from "../types.ts";
import { arenaText } from "./arena.ts";
import { type Row, widthOf } from "./bars.ts";
import { bufferCells, chrome, keepCopy, softBreak } from "./copy.ts";
import type { Columns, Layout } from "./layout.ts";
import { type WrappedRow, markdownWrappedRows, userWrappedRows } from "./md.ts";
import type { Span } from "./search.ts";
import { providersText } from "./settings-providers.ts";
import { settingsText } from "./settings.ts";
import { HELP_KEYS } from "./slash.ts";
import {
  type ChildSummary,
  type Output,
  type TreeRow,
  type TuiState,
  categoryOf,
  categoryText,
  cursorGroup,
  groupMarked,
  isStartingOrRunning,
  isWaiting,
  sessionChildrenInfo,
  visibleGroups,
  visibleSessions,
  visibleTree,
  waitingIds,
} from "./state.ts";
import {
  TONE,
  type Tone,
  chunk,
  clipRow,
  categoryPalette,
  levelTone,
  meter,
  over,
  painted,
  pill,
  segmentChunk,
} from "./theme.ts";
import { type Work, foldWork, toolChunks, workChunks } from "./work.ts";

const NL = "\n";
const CURSOR = "▌";
const REPLY_BAR = "▎ ";
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/** The glyph of a turn in progress at animation frame `frame`. */
export function spinner(frame: number) {
  return SPINNER[frame % SPINNER.length] ?? "";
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

/** The model column: the name to the right of a pill filled by the context use, or alone while that is unknown. */
function modelCell(session: SessionInfo, width: number): TextChunk[] {
  const text = clipCells(session.model ? modelName(session.model) : "", width - 3);
  const name = ` ${" ".repeat(width - 3 - cells(text))}${text} `;
  const percent = contextPercent(session.context);
  const body = percent === null ? [TONE.subtle.fg(name)] : pill(name, percent);
  return [...body, chunk(" ")];
}

/** Whether the row has a model or its context use to show, and the room for it. */
function showsModel(session: SessionInfo, columns: Columns) {
  return columns.model > 0 && (Boolean(session.model) || contextPercent(session.context) !== null);
}

export function folderLabel(cwd: string, remote: RemoteHost | null, width: number) {
  const path = homed(cwd, remote);
  const project = panWorktreeFolder(path);
  return project ? clipCells(project, width) : clipStart(path, width);
}

/** The folder flush against the model, or against the row's end when there is no model to show. */
function folderCell(
  session: SessionInfo,
  columns: Columns,
  model: boolean,
  remote: RemoteHost | null,
) {
  const room = columns.cwd + columns.spare + (model ? 0 : columns.model);
  const folder = columns.cwd > 0 ? folderLabel(session.cwd, remote, columns.cwd - 1) : "";
  return room > 0 ? `${" ".repeat(Math.max(0, room - 1 - cells(folder)))}${folder} ` : "";
}

const shortIds = new WeakMap<readonly SessionInfo[], Map<string, string>>();

/** `shortId`, kept until `state.sessions` is replaced. */
function cachedShortId(state: TuiState, session: SessionInfo) {
  let ids = shortIds.get(state.sessions);
  if (!ids) {
    ids = new Map();
    shortIds.set(state.sessions, ids);
  }
  const id = ids.get(session.id) ?? shortId(session, state.sessions);
  ids.set(session.id, id);
  return id;
}

/** The id `pan` commands take: its shortest unique prefix. */
function idCell(state: TuiState, session: SessionInfo, width: number) {
  return width > 0 ? cell(cachedShortId(state, session), width) : "";
}

/** Listed sessions that wait for an answer, tree connectors, and parent descendant summaries. */
interface RowMarks {
  waiting: Set<string>;
  connectors: Map<string, string>;
  groups: Map<string, ChildSummary>;
  expanded: Set<string>;
}

function treeConnector(row: TreeRow) {
  if (row.depth === 0) {
    return "";
  }
  const ancestors = row.guides.map((more) => (more ? "│  " : "   ")).join("");
  return `${ancestors}${row.last ? "└─ " : "├─ "}`;
}

function badgeTone(info: ChildSummary, expanded: boolean) {
  if (expanded) {
    return TONE.subtle;
  }
  if (info.waiting) {
    return TONE.yellow;
  }
  return info.running ? TONE.cyan : TONE.accent;
}

function badgeChunk(id: string, room: number, marks: RowMarks, accent?: Tone): TextChunk[] {
  const info = marks.groups.get(id);
  if (!info || room <= 0) {
    return [];
  }
  const expanded = marks.expanded.has(id);
  const tag = clipCells(`${expanded ? "▾" : "▸"}${info.count} `, room);
  const ink = accent && !info.waiting && !info.running ? accent : badgeTone(info, expanded);
  return tag ? [ink.fg(tag)] : [];
}

function showLiveStatus(session: SessionInfo) {
  return (
    session.attached &&
    (session.state === "running" || session.state === "waiting") &&
    session.status !== ""
  );
}

function titleBodyChunk(session: SessionInfo, waiting: boolean, body: string) {
  if (showLiveStatus(session)) {
    const tone = waiting || session.state === "waiting" ? TONE.yellow : TONE.cyan;
    return tone.fg(italic(`${body} `));
  }
  return session.attached ? bold(`${body} `) : chunk(`${body} `);
}

function titleText(session: SessionInfo) {
  if (showLiveStatus(session)) {
    return session.status;
  }
  return session.name || session.lastMessage || session.title || session.id;
}

function titlePrefix(session: SessionInfo, room: number, marks: RowMarks): TextChunk[] {
  const lead = clipCells(marks.connectors.get(session.id) ?? "", room);
  const orch = session.orchestrator ? clipCells("◈ ", room - cells(lead)) : "";
  const badge = badgeChunk(session.id, room - cells(lead) - cells(orch), marks);
  return [
    ...(lead ? [TONE.subtle.fg(lead)] : []),
    ...(orch ? [TONE.orange.fg(orch)] : []),
    ...badge,
  ];
}

function titleChunks(session: SessionInfo, width: number, marks: RowMarks): TextChunk[] {
  if (width <= 0) {
    return [];
  }
  const room = width - 1;
  const prefix = titlePrefix(session, room, marks);
  const body = fit(titleText(session), Math.max(0, room - widthOf(prefix)));
  return [...prefix, titleBodyChunk(session, marks.waiting.has(session.id), body)];
}

function sessionRow(state: TuiState, session: SessionInfo, columns: Columns, marks: RowMarks) {
  const selected = session.id === state.selected;
  const waiting = isWaiting(session, marks.waiting);
  const model = showsModel(session, columns);
  const row = [
    leadChunk(state, state.marked.has(session.id), selected),
    stateChunk(state, session, waiting),
    TONE.subtle.fg(` ${cell(ago(session.updatedAt), columns.meta)}`),
    painted(cell(session.profile, columns.profile), PROVIDER_COLOR[session.provider]),
    TONE.subtle.fg(idCell(state, session, columns.id)),
    ...titleChunks(session, columns.title, marks),
    TONE.subtle.fg(folderCell(session, columns, model, state.remote)),
    ...(model ? modelCell(session, columns.model) : []),
    chunk(NL),
  ];
  const { active, inactive, selected: highlight } = state.sessionTones;
  if (selected) {
    return over(row, highlight);
  }
  return over(row, waiting || isStartingOrRunning(session) ? active : inactive);
}

const CATEGORY_MARK = "≡";

function categoryMark(state: TuiState, info: ChildSummary | undefined, accent: Tone) {
  if (info?.waiting) {
    return WAITING;
  }
  return info?.running ? TONE.cyan.fg(spinner(state.spin)) : accent.fg(CATEGORY_MARK);
}

/** A category's row: its mark, newest activity, open/closed badge with the count, and name. */
function categoryRow(state: TuiState, row: SessionInfo, layout: Layout, marks: RowMarks) {
  const selected = row.id === state.selected;
  const info = marks.groups.get(row.id);
  const { accent, backdrop, time } = categoryPalette(
    row.title,
    state.categoryColors.get(row.title),
    state.sessionTones,
    selected && state.focus === "list",
  );
  const meta = time.fg(` ${cell(ago(row.updatedAt), layout.columns.meta)}`);
  const room = Math.max(1, layout.list - 2 - widthOf([meta]));
  const badge = badgeChunk(row.id, room, marks, accent);
  const title = fit(row.title, Math.max(0, room - widthOf(badge)));
  const line = [
    leadChunk(state, false, selected),
    categoryMark(state, info, accent),
    meta,
    ...badge,
    accent.fg(info?.running || info?.waiting ? bold(title) : chunk(title)),
    chunk(NL),
  ];
  return over(line, backdrop);
}

/** The slice of `count` rows that keeps `index` in view. */
export function windowStart(index: number, count: number, height: number) {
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

export function placeRename(
  input: InputRenderable,
  state: TuiState,
  layout: Layout,
  height: number,
) {
  const rows = shown(visibleSessions(state), state.selected, height);
  const index = rows.findIndex((row) => row.id === state.renaming);
  if (index === -1 || state.renaming !== state.selected) {
    return false;
  }
  const { meta, profile, id } = layout.columns;
  const offset = categoryOf(state.selected) === null ? profile + id : 0;
  const left = Math.min(3 + meta + offset, Math.max(0, layout.list - 5));
  input.left = left;
  input.top = index;
  input.width = layout.list - left;
  input.visible = true;
  return true;
}

function noSessions(state: TuiState) {
  if (state.view === "archived") {
    return state.filter && state.sessions.some((s) => !s.ephemeral && s.archived)
      ? `no archived sessions match "${state.filter}"`
      : "no archived sessions";
  }
  if (state.filter && state.sessions.some((s) => !s.ephemeral && !s.archived)) {
    return `no sessions match "${state.filter}"`;
  }
  return "no sessions yet — type /new claude,codex,agy <prompt>";
}

/** The visible slice of the session list, keeping the selection in view. */
export function sessionList(state: TuiState, layout: Layout, height: number) {
  const tree = visibleTree(state);
  if (tree.length === 0) {
    return new StyledText([TONE.subtle.fg(clipCells(noSessions(state), layout.list))]);
  }
  const sessions = tree.map((r) => r.session);
  const waiting = new Set(waitingIds(state));
  const marks: RowMarks = {
    waiting,
    connectors: new Map(tree.map((r) => [r.session.id, treeConnector(r)])),
    groups: sessionChildrenInfo(state, waiting),
    expanded: state.expandedParents,
  };
  const rows = shown(sessions, state.selected, height).flatMap((s) =>
    categoryOf(s.id) === null
      ? sessionRow(state, s, layout.columns, marks)
      : categoryRow(state, s, layout, marks),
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

function noticeChunks(item: NoticeItem) {
  const mark = NOTICE_MARK[item.level];
  return [painted(`${mark.text} ${item.text}`, ...mark.styles), chunk(NL)];
}

/** How the transcript renders: its width, whether tool calls and thinking show in full, the reply lead. */
interface TranscriptView {
  width: number;
  sessions: readonly SessionInfo[];
  sessionIds: string;
  expanded: boolean;
  /** what starts each assistant reply's header: the bar and the profile, else a mark, in the provider's color */
  lead: TextChunk[];
  /** the provider color again, left of each reply row; null without `assistantBorder` */
  bar: TextChunk | null;
  leadColor: string;
  day: string;
}

interface CachedItemChunks {
  key: string;
  sessionIds: string;
  chunks: readonly TextChunk[];
}

const textChunkCache = new WeakMap<Item, CachedItemChunks>();

function markdownChunks(blocks: MdBlock[], view: TranscriptView) {
  return markdownWrappedRows(blocks, view.width, view.sessions).flatMap(({ chunks, wrap }) => [
    ...chunks,
    wrap === undefined ? chunk(NL) : softBreak(wrap),
  ]);
}

function timestamp(at: number, view: TranscriptView) {
  if (!at || view.width < 16) {
    return "";
  }
  const date = new Date(at);
  const time = `${clockTime(date)} `;
  if (view.width < 32 || date.toDateString() === view.day) {
    return time;
  }
  return `${date.getFullYear()}-${twoDigits(date.getMonth() + 1)}-${twoDigits(date.getDate())} ${time}`;
}

function assistantChunks(item: TextItem, view: TranscriptView): TextChunk[] {
  const time = timestamp(item.at, view);
  const tail = time ? ` ${time}` : "";
  const rule = view.width - widthOf(view.lead) - cells(tail);
  return [
    ...view.lead,
    TONE.faint.fg("─".repeat(Math.max(0, rule))),
    TONE.subtle.fg(tail),
    chunk(NL),
    ...barredReply(item.text, view),
    chunk(NL),
  ];
}

function barredReply(text: string, { bar, ...view }: TranscriptView) {
  if (!bar) {
    return replyChunks(text, { ...view, bar });
  }
  const rows = replyChunks(text, { ...view, bar, width: view.width - cells(bar.text) });
  return rows.flatMap((c, i) => (i === 0 || rows[i - 1]?.text === NL ? [bar, c] : [c]));
}

/** A reply's rendered head: its text through a blank line outside any fence, which no later text changes. */
interface ReplyHead {
  width: number;
  sessionIds: string;
  text: string;
  chunks: TextChunk[];
}

/** The head of the reply drawn last: a streaming reply parses only what came after it. */
let replyHead: ReplyHead | null = null;

/** Where `text` cuts so the rest parses alone: after its last blank line outside a fence; 0 without one. */
function stableEnd(text: string) {
  let at = 0;
  let end = 0;
  for (const { line, fenced } of markdownSource(text)) {
    at += line.length + 1;
    if (!fenced && !line.trim()) {
      end = at;
    }
  }
  return end;
}

function replyHeadFor(text: string, view: TranscriptView): ReplyHead {
  const head = replyHead;
  const fits =
    head?.width === view.width &&
    head.sessionIds === view.sessionIds &&
    text.startsWith(head.text) &&
    text.slice(head.text.length).trim() !== "";
  return fits ? head : { width: view.width, sessionIds: view.sessionIds, text: "", chunks: [] };
}

/** A blank line between the head's blocks and the next ones draws as one empty row. */
function grownHead(head: ReplyHead, rest: string, view: TranscriptView): ReplyHead {
  const end = stableEnd(rest);
  if (end === 0) {
    return head;
  }
  const blocks = parseMarkdown(rest.slice(0, end));
  const chunks =
    blocks.length === 0
      ? head.chunks
      : [...head.chunks, ...markdownChunks(blocks, view), chunk(NL)];
  return { ...head, text: head.text + rest.slice(0, end), chunks };
}

function replyChunks(text: string, view: TranscriptView) {
  const head = replyHeadFor(text, view);
  replyHead = grownHead(head, text.slice(head.text.length), view);
  const tail = text.slice(replyHead.text.length);
  return [...replyHead.chunks, ...markdownChunks(parseMarkdown(tail), view)];
}

/** the bar, a space either side of the text */
const USER_CHROME = 3;

/** One row of a user message: the bar, the text on the block's tint, `tail` (the time, or its room) at the right. */
function userRow(row: WrappedRow, width: number, tail: string): TextChunk[] {
  const pad = " ".repeat(Math.max(0, width - widthOf(row.chunks)) + 1);
  const body = row.chunks.map((c) => (c.fg ? c : TONE.cream.fg(c)));
  const nl = row.wrap === undefined ? chunk(NL) : softBreak(row.wrap);
  return [
    chrome(TONE.accent.fg(CURSOR)),
    ...over([chrome(chunk(" ")), ...body, chrome(chunk(pad))], TONE.surface),
    chrome(TONE.surface.bg(TONE.subtle.fg(tail))),
    nl,
  ];
}

/** Each user message opens a turn: a tinted block across the transcript, its time (when known) at the right. */
function userChunks(item: TextItem, view: TranscriptView): TextChunk[] {
  const time = timestamp(item.at, view);
  const room = Math.max(1, view.width - USER_CHROME - cells(time));
  const rows = userWrappedRows(item.text, room, view.sessions);
  const blank = " ".repeat(cells(time));
  return [...rows.flatMap((row, i) => userRow(row, room, i === 0 ? time : blank)), chunk(NL)];
}

/** Thinking in full (collapsed, it folds into the work around it). */
function reasoningChunks(item: TextItem, view: TranscriptView): TextChunk[] {
  const blocks = parseMarkdown(item.text);
  const body = markdownChunks(blocks, view).map((c) =>
    "sessionId" in c ? c : keepCopy(c, TONE.subtle.fg(c)),
  );
  return [TONE.subtle.fg(italic("thinking · ")), ...body];
}

function textCacheKey(item: TextItem, view: TranscriptView) {
  if (item.kind === "reasoning") {
    return String(view.width);
  }
  const key = `${view.width}:${view.day}`;
  return item.kind === "assistant" ? `${key}:${view.leadColor}:${view.bar !== null}` : key;
}

function renderTextChunks(item: TextItem, view: TranscriptView): TextChunk[] {
  if (!item.text.trim()) {
    return [];
  }
  if (item.kind === "user") {
    return userChunks(item, view);
  }
  return item.kind === "reasoning" ? reasoningChunks(item, view) : assistantChunks(item, view);
}

function textChunks(item: TextItem, view: TranscriptView): readonly TextChunk[] {
  const key = textCacheKey(item, view);
  const hit = textChunkCache.get(item);
  if (hit?.key === key && hit.sessionIds === view.sessionIds) {
    return hit.chunks;
  }
  const chunks = renderTextChunks(item, view);
  textChunkCache.set(item, { key, sessionIds: view.sessionIds, chunks });
  return chunks;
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

function usageNote(report: UsageReport) {
  if (!report.error || report.windows.length === 0) {
    return report.note;
  }
  return report.note ? `${report.note} · stale` : "stale";
}

type ProviderMap = Map<string, ProviderId>;

export function sourceColor(source: string, providers?: ProviderMap) {
  const provider = providers?.get(source) ?? (isProvider(source) ? source : undefined);
  return provider ? PROVIDER_COLOR[provider] : null;
}

function usageLabel(report: UsageReport, text: string, providers?: ProviderMap) {
  const color = sourceColor(report.source, providers);
  return bold(color ? painted(text, color) : TONE.cream.fg(text));
}

/** The usage panel, `width` cells including its border. */
export function usagePanel(reports: UsageReport[], width: number, providers?: ProviderMap) {
  if (reports.length === 0) {
    return new StyledText([TONE.subtle.fg("usage: loading…")]);
  }
  const inner = width - 2;
  const chunks = reports.flatMap((r) => {
    const note = usageNote(r);
    const body =
      r.error && r.windows.length === 0
        ? [TONE.red.fg(indented(r.error, inner))]
        : usageWindow(r, inner);
    return [
      usageLabel(r, clipCells(r.label, inner), providers),
      TONE.subtle.fg(note ? clipCells(` ${note}`, Math.max(0, inner - cells(r.label))) : ""),
      chunk(NL),
      ...body,
    ];
  });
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
function sourceRows(
  report: UsageReport,
  label: number,
  inner: number,
  providers?: ProviderMap,
): Row[] {
  const entries =
    report.error && report.windows.length === 0
      ? wrapWords(report.error, inner - label - 2).map((line) => [TONE.red.fg(`  ${line}`)])
      : [
          ...report.windows.map((w) => windowChunks(w)),
          ...(report.error ? [[TONE.subtle.fg("  stale")]] : []),
        ];
  const rows: Row[] = [];
  let row: Row = [usageLabel(report, fit(report.label, label), providers)];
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
export function usageRows(reports: UsageReport[], width: number, providers?: ProviderMap) {
  if (reports.length === 0) {
    return usagePanel(reports, width, providers);
  }
  const label = Math.min(ROW_LABEL, Math.max(...reports.map((r) => cells(r.label))));
  const rows = reports.flatMap((r) => sourceRows(r, label, width - 2, providers));
  return new StyledText(rows.flatMap((row, i) => (i === 0 ? row : [chunk(NL), ...row])));
}

function peak(report: UsageReport) {
  return Math.max(0, ...report.windows.map((w) => w.usedPercent));
}

/** A source's fullest window in a few cells, for narrow terminals. */
export function usageSummary(report: UsageReport, providers?: ProviderMap): TextChunk[] {
  const color = sourceColor(report.source, providers);
  const name = `${clipCells(report.label, 12)} `;
  const label = color ? painted(name, color) : TONE.subtle.fg(name);
  const level = levelTone(peak(report));
  const value =
    report.error && report.windows.length === 0
      ? TONE.red.fg("!")
      : level.fg(`${Math.round(peak(report))}%`);
  return [label, value];
}

/** The list box's bottom border in `frame`, with colored usage summaries when present. */
export function usageBorder(
  reports: UsageReport[],
  width: number,
  frame: Tone,
  providers?: ProviderMap,
) {
  const inner = Math.max(0, width - 2);
  if (reports.length === 0 || inner < 2) {
    return new StyledText([frame.fg(`╰${"─".repeat(inner)}╯`)]);
  }
  const items = reports.flatMap((r, i) =>
    i === 0 ? usageSummary(r, providers) : [TONE.subtle.fg(" · "), ...usageSummary(r, providers)],
  );
  const body = clipRow([chunk(" "), ...items, chunk(" ")], inner - 2);
  const fill = Math.max(0, inner - 2 - widthOf(body));
  return new StyledText([frame.fg(`╰─${"─".repeat(fill)}`), ...body, frame.fg("─╯")]);
}

type Entry = Item | Work;

function itemChunks(item: Entry, view: TranscriptView): readonly TextChunk[] {
  if (item.kind === "work") {
    return workChunks(item, view.width);
  }
  if (item.kind === "tool") {
    return toolChunks(item);
  }
  return item.kind === "notice" ? noticeChunks(item) : textChunks(item, view);
}

/** A user message needs a gap after these rows. A reply has its own divider. */
const DENSE = new Set<Entry["kind"]>(["work", "tool", "notice", "reasoning"]);

/** Thinking that has no words yet shows nothing. */
function shownExpanded(item: Item) {
  return item.kind !== "reasoning" || item.text.trim() !== "";
}

/** Collapsed, the work between messages folds into a few rows; expanded, every call and thought shows. */
function shownEntries(items: Item[], view: TranscriptView) {
  const entries = view.expanded ? items.filter(shownExpanded) : foldWork(items);
  return entries.map((entry, i) => {
    const prev = entries[i - 1];
    const gap = entry.kind === "user" && prev !== undefined && DENSE.has(prev.kind);
    return { entry, chunks: [chunk(gap ? NL : ""), ...itemChunks(entry, view)] };
  });
}

function itemsChunks(items: Item[], view: TranscriptView) {
  return shownEntries(items, view).flatMap((shown) => shown.chunks);
}

interface RowRange {
  start: number;
  end: number;
  lead: number;
}

export interface TranscriptLayout {
  width: number;
  lineStartCols: readonly number[];
}

export interface TranscriptAnchor {
  index: number;
  range: RowRange;
  row: number;
}

function rowAt(lineStartCols: readonly number[], col: number) {
  return Math.max(
    0,
    lineStartCols.findLastIndex((start) => start <= col),
  );
}

function chunkBufferCells(chunks: readonly TextChunk[]) {
  let total = 0;
  for (const part of chunks) {
    total += bufferCells(part.text);
  }
  return total;
}

function entryRanges(
  state: TuiState,
  { width, lineStartCols }: TranscriptLayout,
): RowRange[] | null {
  const id = state.selected ?? "";
  if (
    lineStartCols.length === 0 ||
    state.settings !== null ||
    state.output !== null ||
    categoryOf(id) !== null
  ) {
    return null;
  }
  const timeline = state.timelines.get(id);
  if (!timeline?.loaded) {
    return null;
  }
  let col = 0;
  return shownEntries(visibleItems(state, timeline.items), transcriptView(state, id, width)).map(
    ({ entry, chunks }) => {
      const startCol = col + (chunks[0]?.text === NL ? 1 : 0);
      col += chunkBufferCells(chunks);
      return {
        start: rowAt(lineStartCols, startCol),
        end: rowAt(lineStartCols, col),
        lead: entry.kind === "assistant" ? 1 : 0,
      };
    },
  );
}

function mappedRow(from: RowRange, to: RowRange, row: number) {
  const offset = Math.max(0, row - from.start);
  if (offset < from.lead) {
    return to.start + offset;
  }
  const prevSpan = Math.max(1, from.end - from.start);
  const nextSpan = Math.max(1, to.end - to.start);
  if (offset >= prevSpan - 1) {
    return to.start + nextSpan - 1;
  }
  const prevBody = Math.max(1, prevSpan - from.lead - 1);
  const nextBody = Math.max(1, nextSpan - to.lead - 1);
  return to.start + to.lead + Math.floor(((offset - from.lead) * nextBody) / prevBody);
}

/** The entry and visual range containing `row` in `layout`, captured before a rewrap. */
export function transcriptAnchor(
  state: TuiState,
  layout: TranscriptLayout,
  row: number,
): TranscriptAnchor | null {
  const ranges = entryRanges(state, layout);
  if (!ranges || ranges.length === 0) {
    return null;
  }
  const index = Math.max(
    0,
    ranges.findLastIndex((range) => range.start <= row),
  );
  const range = ranges[index];
  return range ? { index, range, row } : null;
}

/** Row in `to` matching an anchor captured before a rewrap. */
export function remapTranscriptAnchor(
  state: TuiState,
  anchor: TranscriptAnchor,
  to: TranscriptLayout,
) {
  const next = entryRanges(state, to);
  const target = next?.[anchor.index];
  return target ? mappedRow(anchor.range, target, anchor.row) : null;
}

/** Row in `to` matching `row` in `from`, keeping the same message at the top across rewraps. */
export function remapTranscriptRow(
  state: TuiState,
  from: TranscriptLayout,
  to: TranscriptLayout,
  row: number,
) {
  const anchor = transcriptAnchor(state, from, row);
  return anchor ? remapTranscriptAnchor(state, anchor, to) : null;
}

/**
 * Where the message a search hit came from sits in the selected transcript's text, `width` cells wide; `nth` alike
 * hits came before it.
 */
export function hitSpan(
  state: TuiState,
  width: number,
  hit: TranscriptHit,
  nth: number,
): Span | null {
  const id = state.selected ?? "";
  const items = state.timelines.get(id)?.items ?? [];
  const message = locateHit(items, hit, nth);
  let from = 0;
  for (const { entry, chunks } of shownEntries(items, transcriptView(state, id, width))) {
    const to = from + chunks.reduce((sum, part) => sum + part.text.length, 0);
    if (entry.kind !== "work" && entry.id === message) {
      return { from, to };
    }
    from = to;
  }
  return null;
}

/** Trailing line breaks would leave empty rows under the latest output; a tinted block's padding stays. */
function trimEnd(chunks: TextChunk[]) {
  const end = chunks.findLastIndex(
    (c) => c.text.trim() !== "" || (c.bg && c.text.replaceAll("\n", "") !== ""),
  );
  const last = chunks[end];
  chunks.length = Math.max(0, end);
  if (last) {
    chunks.push({ ...last, text: last.text.replace(/\n+$/u, "") });
  }
  return chunks;
}

function selectedSession(state: TuiState) {
  return state.sessions.find((s) => s.id === state.selected);
}

const sessionIdKeys = new WeakMap<readonly SessionInfo[], string>();

/** The listed ids as one string, kept until `state.sessions` is replaced. */
function sessionIds(state: TuiState) {
  const kept = sessionIdKeys.get(state.sessions);
  if (kept !== undefined) {
    return kept;
  }
  const ids = state.sessions
    .map((s) => s.id)
    .toSorted()
    .join(NL);
  sessionIdKeys.set(state.sessions, ids);
  return ids;
}

function categoryKey(state: TuiState, id: string) {
  const category = categoryOf(id);
  return category === null ? null : categoryText(state, category);
}

function transcriptContent(state: TuiState, id: string) {
  const timeline = state.timelines.get(id);
  const session = selectedSession(state);
  if (showTasks(state) && session) {
    return [timeline?.items, timeline?.taskRevision, ...workKey(session, state.sessions)];
  }
  return [sessionIds(state), ...(timeline?.items ?? [])];
}

/** Everything the transcript is drawn from: equal keys draw the same transcript. */
export function transcriptKey(state: TuiState, width: number): unknown[] {
  const id = state.selected ?? "";
  const timeline = state.timelines.get(id);
  const provider = selectedSession(state)?.provider;
  return [
    categoryKey(state, id),
    state.output,
    state.output?.arena?.run,
    state.settings,
    state.providers,
    state.timelinePanel,
    width,
    id,
    provider,
    new Date().toDateString(),
    state.expanded.has(id),
    timeline,
    ...transcriptContent(state, id),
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

/** Help as rows of keys; raw text as it is. */
function outputText({ text, raw }: Output) {
  return new StyledText(trimEnd(raw ? [chunk(text)] : text.split(NL).flatMap(helpLine)));
}

/** The selected session's transcript, `width` cells wide, or the panel or output shown instead. */
export function transcript(state: TuiState, width: number) {
  if (state.settings?.tab === "providers") {
    return providersText(state.providers, state.settings.host, width);
  }
  if (state.settings !== null) {
    return settingsText(state.settings, width);
  }
  if (state.output?.arena) {
    return arenaText(state.output.arena, width);
  }
  return state.output === null ? selectedTranscript(state, width) : outputText(state.output);
}

/** A selected category shows its sessions. */
function selectedTranscript(state: TuiState, width: number) {
  const category = categoryOf(state.selected);
  return category === null
    ? sessionTranscript(state, width)
    : outputText({ text: categoryText(state, category) });
}

function providerPainted(text: string, provider: ProviderId | undefined) {
  return provider ? painted(text, PROVIDER_COLOR[provider]) : chunk(text);
}

/** With a bar, the header reads like desktop's: the profile in bold, then the rule; without, a mark. */
function replyLead(session: SessionInfo | undefined, bar: TextChunk | null, width: number) {
  if (!bar || !session) {
    return [providerPainted("● ", session?.provider)];
  }
  const name = clipCells(session.profile, Math.max(0, width - cells(bar.text) - 2));
  return [bar, bold(providerPainted(name, session.provider)), chunk(" ")];
}

function transcriptView(state: TuiState, id: string, width: number): TranscriptView {
  const session = selectedSession(state);
  const provider = session?.provider;
  const leadColor = provider ? PROVIDER_COLOR[provider] : "";
  const bar = state.assistantBorder ? chrome(providerPainted(REPLY_BAR, provider)) : null;
  return {
    width,
    sessions: state.sessions,
    sessionIds: sessionIds(state),
    expanded: state.expanded.has(id),
    lead: replyLead(session, bar, width),
    bar,
    leadColor,
    day: new Date().toDateString(),
  };
}

function showTasks(state: TuiState) {
  return state.agentOutput === "task-list" && !state.timelinePanel && state.search?.mode !== "find";
}

function visibleItems(state: TuiState, items: Item[]) {
  const session = selectedSession(state);
  return showTasks(state) && session ? taskListMessages(items, session) : items;
}

function sessionTranscript(state: TuiState, width: number) {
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
  return new StyledText(
    trimEnd(itemsChunks(visibleItems(state, timeline.items), transcriptView(state, id, width))),
  );
}
