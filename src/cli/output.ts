import { cells, clipCells, clipStart, fit } from "../native/cells.ts";
import { type Paint, painter, paintSegments, stripTerminalEscapes } from "../shared/ansi.ts";
import {
  NOTICE_MARK,
  PROVIDER_COLOR,
  TOOL_MARK,
  ago,
  bar,
  levelStyle,
  sessionMark,
  shortId,
  tildify,
  until,
} from "../shared/format.ts";
import { markdownLines, parseMarkdown } from "../shared/markdown.ts";
import type {
  AskResult,
  ColorMode,
  Group,
  Item,
  NoticeItem,
  PendingPrompt,
  Profile,
  Segment,
  SessionDetail,
  SessionInfo,
  Style,
  TranscriptHit,
  UsageReport,
  UsageWindow,
} from "../types.ts";

const GAP = "  ";
const INDENT = "    ";
const LABEL_WIDTH = 22;

function seg(text: string, ...styles: Style[]): Segment {
  return { text, styles };
}

/** Each column's widest cell, in terminal cells. */
function columnWidths(rows: Segment[][]) {
  return (rows[0] ?? []).map((_, i) => Math.max(...rows.map((row) => cells(row[i]?.text ?? ""))));
}

function cellText(cell: Segment, width: number, paint: Paint) {
  return `${paint(cell.text, ...cell.styles)}${" ".repeat(Math.max(0, width - cells(cell.text)))}`;
}

/** Rows of cells, each column padded to its widest cell; no trailing spaces. */
function aligned(rows: Segment[][], paint: Paint) {
  const widths = columnWidths(rows);
  return rows.map((row) =>
    row
      .map((cell, i) => cellText(cell, i < row.length - 1 ? (widths[i] ?? 0) : 0, paint))
      .join(GAP)
      .trimEnd(),
  );
}

function header(titles: string[]) {
  return titles.map((title) => seg(title, "bold"));
}

/** Rows to print, every session an id prefix resolves against, and how to color them. */
interface ListView<T> {
  items: T[];
  all: SessionInfo[];
  color: ColorMode;
}

interface SessionView extends ListView<SessionInfo> {
  width: number;
}

const SESSION_HEADER = header(["", "ID", "AGE", "PROFILE", "CWD", "TITLE"]);
const MIN_FLEX = 24;
const CWD_SHARE = 0.4;

interface FlexWidths {
  cwd: number;
  title: number;
}

function fixedCells(session: SessionInfo, all: SessionInfo[]) {
  return [
    sessionMark(session),
    seg(shortId(session, all)),
    seg(ago(session.updatedAt), "dim"),
    seg(session.profile, PROVIDER_COLOR[session.provider]),
  ];
}

/** Whatever the fixed columns (sized to their cells) leave goes to the cwd (at most 40% of it) and the title. */
function flexWidths(view: SessionView, fixed: Segment[][]): FlexWidths {
  let used = GAP.length * (SESSION_HEADER.length - 1);
  for (const width of columnWidths([SESSION_HEADER.slice(0, -2), ...fixed])) {
    used += width;
  }
  const flex = Math.max(MIN_FLEX, view.width - used);
  const cwd = Math.min(
    Math.max(3, ...view.items.map((s) => cells(tildify(s.cwd)))),
    Math.floor(flex * CWD_SHARE),
  );
  return { cwd, title: flex - cwd };
}

/** `ls`: a header, then one line per session with the shortest id prefix the CLI accepts, fitted to `width`. */
export function sessionTable(view: SessionView) {
  if (view.items.length === 0) {
    return [];
  }
  const fixed = view.items.map((s) => fixedCells(s, view.all));
  const widths = flexWidths(view, fixed);
  const rows = view.items.map((s, i) => [
    ...(fixed[i] ?? []),
    seg(clipStart(stripTerminalEscapes(tildify(s.cwd)), widths.cwd), "dim"),
    seg(clipCells(stripTerminalEscapes(s.name || s.title || s.id), widths.title)),
  ]);
  return aligned([SESSION_HEADER, ...rows], painter(view.color));
}

function hitCells(hit: TranscriptHit, all: SessionInfo[]) {
  const session = all.find((s) => s.id === hit.sessionId);
  return [
    seg(stripTerminalEscapes(session ? shortId(session, all) : hit.sessionId)),
    seg(hit.at ? ago(hit.at) : "", "dim"),
    seg(stripTerminalEscapes(tildify(hit.cwd)), "dim"),
  ];
}

/** `search`: per message its session's short id, its age and folder, then the text around the match. */
export function hitLines(view: ListView<TranscriptHit>) {
  const rows = aligned(
    view.items.map((hit) => hitCells(hit, view.all)),
    painter(view.color),
  );
  return view.items.flatMap((hit, i) => [
    rows[i] ?? "",
    `${INDENT}${stripTerminalEscapes(hit.excerpt)}`,
  ]);
}

export function profileTable(profiles: Profile[], color: ColorMode) {
  const rows = profiles.map((p) => [
    seg(stripTerminalEscapes(p.id)),
    seg(p.provider, PROVIDER_COLOR[p.provider]),
    seg(stripTerminalEscapes(p.model ?? ""), "dim"),
  ]);
  return aligned([header(["ID", "PROVIDER", "MODEL"]), ...rows], painter(color));
}

/** How the CLI names a group: `g:` and the start of its id. */
export function groupRef(group: Group) {
  return `g:${group.id.slice(0, 8)}`;
}

function memberProfiles(group: Group, all: SessionInfo[]) {
  return group.sessionIds.flatMap((id) => all.find((s) => s.id === id)?.profile ?? []).join(",");
}

export function groupTable(view: ListView<Group>) {
  const rows = view.items.map((g) => [
    seg(groupRef(g)),
    seg(ago(g.createdAt), "dim"),
    seg(memberProfiles(g, view.all)),
    seg(stripTerminalEscapes(g.title)),
  ]);
  return aligned([header(["GROUP", "AGE", "PROFILES", "TITLE"]), ...rows], painter(view.color));
}

/** A prompt's id, title and detail, then its options as `id=label` (free text for a question). */
function promptBody(prompt: PendingPrompt, paint: Paint) {
  const options = prompt.options.map(
    (o) => `${paint(stripTerminalEscapes(o.id), "yellow")}=${stripTerminalEscapes(o.label)}`,
  );
  const free = prompt.kind === "question" ? [paint("text=…", "dim")] : [];
  const detail = prompt.detail ? stripTerminalEscapes(prompt.detail).trimEnd().split("\n") : [];
  return [
    `  ${paint("?", "yellow", "bold")} ${paint(stripTerminalEscapes(prompt.id), "yellow")}  ${paint(stripTerminalEscapes(prompt.title), "bold")}`,
    ...detail.map((line) => `${INDENT}${line}`),
    `${INDENT}${[...options, ...free].join(GAP)}`,
  ];
}

export function promptText(prompt: PendingPrompt, color: ColorMode) {
  const paint = painter(color);
  return ["", paint(prompt.sessionId, "dim"), ...promptBody(prompt, paint)].join("\n");
}

function promptSession(id: string, all: SessionInfo[], paint: Paint) {
  const session = all.find((s) => s.id === id);
  if (!session) {
    return id;
  }
  const profile = paint(session.profile, PROVIDER_COLOR[session.provider]);
  return `${shortId(session, all)}${GAP}${profile}${GAP}${stripTerminalEscapes(session.name || session.title)}`;
}

/** `pending`: per prompt its session (short id, profile, title), then what `pan answer` needs. */
export function pendingLines(view: ListView<PendingPrompt>) {
  const paint = painter(view.color);
  return view.items.flatMap((prompt, i) => [
    ...(i > 0 ? [""] : []),
    promptSession(prompt.sessionId, view.all, paint),
    ...promptBody(prompt, paint),
  ]);
}

function windowText(window: UsageWindow, paint: Paint) {
  const reset = window.resetsAt ? paint(` ↻${until(window.resetsAt)}`, "dim") : "";
  const used = paint(bar(window.usedPercent), levelStyle(window.usedPercent));
  return `${fit(stripTerminalEscapes(window.label), LABEL_WIDTH)} ${used} ${String(Math.round(window.usedPercent)).padStart(3)}%${reset}`;
}

export function usageLines(report: UsageReport, color: ColorMode) {
  const paint = painter(color);
  const note = report.note ? paint(`  (${stripTerminalEscapes(report.note)})`, "dim") : "";
  const title = `${paint(stripTerminalEscapes(report.label), "bold")}${note}`;
  if (report.error && report.windows.length === 0) {
    return [title, paint(`  error: ${stripTerminalEscapes(report.error)}`, "red")];
  }
  const stale = report.error
    ? [paint(`  stale: ${stripTerminalEscapes(report.error)}`, "dim")]
    : [];
  return [title, ...report.windows.map((w) => `  ${windowText(w, paint)}`), ...stale];
}

/** Agent markdown for a terminal, styled like the TUI's transcript with color; without, as written. */
export function markdown(text: string, color: ColorMode) {
  const safe = stripTerminalEscapes(text);
  if (color === "none") {
    return safe;
  }
  const paint = painter(color);
  return markdownLines(parseMarkdown(safe))
    .map((line) => paintSegments(line, paint))
    .join("\n");
}

/** An agent's answer under its profile; rendered on its own, so an open fence in it ends with it. */
export function answerText(answer: AskResult, color: ColorMode) {
  return `## ${answer.profile}${answer.ok ? "" : " (failed)"}\n\n${markdown(answer.text, color)}`;
}

function noticeText(item: NoticeItem, paint: Paint) {
  const mark = NOTICE_MARK[item.level];
  return paint(`  ${mark.text} ${stripTerminalEscapes(item.text)}`, ...mark.styles);
}

export function itemText(item: Item, color: ColorMode) {
  const paint = painter(color);
  if (item.kind === "user") {
    return `\n${paint("› ", "cyan", "bold")}${paint(stripTerminalEscapes(item.text), "cyan")}`;
  }
  if (item.kind === "assistant") {
    return `\n${markdown(item.text, color)}`;
  }
  if (item.kind === "tool") {
    return `  ${paintSegments([TOOL_MARK[item.status]], paint)} ${paint(stripTerminalEscapes(item.name), "dim")} ${stripTerminalEscapes(item.summary)}`;
  }
  return item.kind === "notice" ? noticeText(item, paint) : "";
}

/** `show`: title, then profile · cwd · full id, the transcript and what the session waits on. */
export function transcriptLines(detail: SessionDetail, color: ColorMode) {
  const paint = painter(color);
  const { session } = detail;
  const meta = paint(` · ${stripTerminalEscapes(tildify(session.cwd))} · ${session.id}`, "dim");
  return [
    paint(stripTerminalEscapes(session.name || session.title || session.id), "bold"),
    `${paint(session.profile, PROVIDER_COLOR[session.provider])}${meta}`,
    ...detail.items.map((item) => itemText(item, color)).filter((line) => line.length > 0),
    ...detail.prompts.map((prompt) => promptText(prompt, color)),
  ];
}
