import { StyledText, type TextChunk, bold } from "@opentui/core";

import {
  BUSY_MARK,
  STATE_MARK,
  contextPercent,
  modelName,
  tildify,
  twoDigits,
} from "../shared/format.ts";
import type { PermissionMode, SessionInfo, UsageReport, UsageWindow } from "../types.ts";
import { type Row, labelChunk, widthOf } from "./bars.ts";
import { cells, clipCells, clipStart } from "./cells.ts";
import type { Layout } from "./layout.ts";
import {
  type GitInfo,
  type ListView,
  launchMaxAgents,
  shownPermissions,
  type TuiState,
  waitingIds,
} from "./state.ts";
import { TONE, type Tone, chunk, clipRow, levelTone, pill } from "./theme.ts";
import { spinner, usageSummary } from "./view.ts";

/** Key hints are joined with " · "; the branch and what is said about it go together. */
const HINTS = "hints";
const GIT = "git";
type Chain = typeof HINTS | typeof GIT;

interface Segment {
  chunks: TextChunk[];
  /** a line too narrow drops the highest ranks first; rank 0 always stays */
  rank: number;
  /** sits at the line's right end */
  right?: boolean;
  /** a chain stops at its first segment without room: a later one never stands in an earlier one's place */
  chain?: Chain;
  /** what joins it to the segment before, instead of the gap */
  glue?: string;
}

const GAP = "  ";

function visible(segments: Segment[]) {
  return segments.filter((s) => widthOf(s.chunks) > 0);
}

function joined(segments: Segment[]): TextChunk[] {
  return segments.flatMap((s, i) => {
    const prev = segments[i - 1];
    if (!prev) {
      return s.chunks;
    }
    const gap = prev.chain === HINTS && s.chain === HINTS ? " · " : GAP;
    return [TONE.faint.fg(s.glue ?? gap), ...s.chunks];
  });
}

/**
 * Lowest rank first, each segment that still fits joins the line, in display order; rank 0 always does. A chain
 * ends at its first segment without room.
 */
function fitted(segments: Segment[], width: number) {
  const shown = visible(segments);
  let kept: Segment[] = [];
  const broken = new Set<Chain>();
  for (const segment of shown.toSorted((a, b) => a.rank - b.rank)) {
    const next = shown.filter((s) => s === segment || kept.includes(s));
    const fits = segment.rank === 0 || widthOf(joined(next)) <= width;
    if (fits && !(segment.chain && broken.has(segment.chain))) {
      kept = next;
    } else if (segment.chain) {
      broken.add(segment.chain);
    }
  }
  return kept;
}

/** The left segments, then the right ones pushed to the end of a line `width` cells wide. */
function spread(segments: Segment[], width: number): Row {
  const left = joined(segments.filter((s) => !s.right));
  const right = joined(segments.filter((s) => s.right));
  if (left.length === 0 || right.length === 0) {
    return [...left, ...right];
  }
  const gap = Math.max(GAP.length, width - widthOf(left) - widthOf(right));
  return [...left, chunk(" ".repeat(gap)), ...right];
}

const WORKTREE = /^(?<repo>.+)\/(?:\.claude\/worktrees|\.worktrees)\/(?<tree>.+)$/u;
const FOLDER_CELLS = 40;
const BRANCH_CELLS = 40;

/** Where new sessions start: `repo/worktree` inside a worktree, else the path under `~`. */
function folderChunks(cwd: string): TextChunk[] {
  const { repo, tree } = WORKTREE.exec(cwd)?.groups ?? {};
  if (!repo || !tree) {
    return [TONE.cyan.fg(clipStart(tildify(cwd), FOLDER_CELLS))];
  }
  const name = repo.split("/").at(-1) ?? "";
  return [TONE.cyan.fg(name), TONE.subtle.fg("/"), TONE.cyan.fg(clipStart(tree, FOLDER_CELLS))];
}

function gitChunks(git: GitInfo): TextChunk[] {
  return [
    TONE.green.fg(clipCells(git.branch, BRANCH_CELLS)),
    TONE.yellow.fg(git.dirty ? " ●" : ""),
    TONE.cyan.fg(git.ahead > 0 ? ` ↑${git.ahead}` : ""),
    TONE.red.fg(git.behind > 0 ? ` ↓${git.behind}` : ""),
  ];
}

const SECOND = 1000;

function elapsed(ms: number) {
  const s = Math.floor(ms / SECOND);
  if (s < 60) {
    return `${s}s`;
  }
  if (s < 3600) {
    return `${Math.floor(s / 60)}m${twoDigits(s % 60)}s`;
  }
  return `${Math.floor(s / 3600)}h${twoDigits(Math.floor(s / 60) % 60)}m`;
}

/** A turn that is running or waiting on a prompt shows how long it has run. */
function stateText(state: TuiState, session: SessionInfo, now: number) {
  if (session.busyElsewhere) {
    return `${BUSY_MARK.text} open elsewhere`;
  }
  if (!session.attached) {
    return "saved";
  }
  const started = state.turns.get(session.id);
  const live = session.state === "running" || session.state === "waiting";
  const mark = session.state === "running" ? spinner(state.spin) : STATE_MARK[session.state].text;
  const label = `${mark} ${session.state}`;
  return started !== undefined && live ? `${label} ${elapsed(now - started)}` : label;
}

/** cells for the target's label on a narrow line */
const TARGET_MIN = 20;

/** The selected session, unless sessions are marked. */
function targetSession(state: TuiState) {
  return state.marked.size > 0 ? undefined : state.sessions.find((s) => s.id === state.selected);
}

function orchestrateSummary(state: TuiState) {
  const config = state.panchestrator;
  const who = config.model ? `${config.profile}/${modelName(config.model)}` : config.profile;
  return `panchestrator · ${who} · max ${launchMaxAgents(state)}`;
}

/** `→ profile · title` of the selected session, or the marked count; never the full id. */
function targetChunks(state: TuiState, width: number): TextChunk[] {
  if (state.focus === "orchestrate") {
    const label = clipCells(orchestrateSummary(state), Math.max(TARGET_MIN, width));
    return [TONE.orange.fg(bold("◈ ")), TONE.orange.fg(label)];
  }
  if (state.marked.size > 0) {
    return [TONE.subtle.fg("→ "), TONE.yellow.fg(`${state.marked.size} marked`)];
  }
  const session = targetSession(state);
  if (!session) {
    return [TONE.subtle.fg("→ none")];
  }
  return [
    TONE.subtle.fg("→ "),
    labelChunk(state, session.id, Math.max(TARGET_MIN, Math.floor(width / 4))),
  ];
}

/** The notice gets the room the other rank-0 segments leave, half the line at most. */
function noticeSegment(state: TuiState, others: Segment[], width: number): Segment {
  const room = width - widthOf(joined(visible(others))) - GAP.length;
  return {
    chunks: [TONE.yellow.fg(clipCells(state.notice, Math.min(Math.floor(width / 2), room)))],
    rank: 0,
  };
}

const NEW_OUTPUT = "↓ new output · end";
const INFO_RANK = { folder: 1, git: 2, upstream: 6 } as const;

function infoStatus(state: TuiState, now: number) {
  if (state.focus === "orchestrate") {
    return "opt+p / esc cancel";
  }
  const session = targetSession(state);
  return session ? stateText(state, session, now) : "";
}

function infoSegments(state: TuiState, width: number, now: number): Segment[] {
  const { git } = state;
  const target = { chunks: targetChunks(state, width), rank: 0 };
  const status = infoStatus(state, now);
  const unseen = { chunks: [TONE.accent.fg(state.unseen ? NEW_OUTPUT : "")], rank: 0, right: true };
  const right = [unseen, { chunks: [TONE.subtle.fg(status)], rank: 0, right: true }];
  return [
    { chunks: folderChunks(state.cwd), rank: INFO_RANK.folder },
    { chunks: git ? gitChunks(git) : [], rank: INFO_RANK.git, chain: GIT, glue: "@" },
    {
      chunks: [TONE.subtle.fg(git && !git.upstream ? "(no upstream)" : "")],
      rank: INFO_RANK.upstream,
      chain: GIT,
    },
    target,
    noticeSegment(state, [target, ...right], width),
    ...right,
  ];
}

/** a rounded border's top corners, each with its dash */
const CORNERS = { left: "╭─", right: "─╮" } as const;
const DASH = "─";
/** the space each side of a title */
const TITLE_PAD = 2;

/** A border title: the row with a space each side, nothing when the row is empty. */
function titled(row: Row): Row {
  return widthOf(row) > 0 ? [chunk(" "), ...row, chunk(" ")] : [];
}

/**
 * The composer's top border in `frame`, the info in it: at the left, where new sessions start and its branch, what a
 * message goes to, the last notice; at the right, a hint while the transcript is scrolled up past new output, then the
 * target's state.
 */
export function infoBorder(state: TuiState, layout: Layout, frame: Tone, now = Date.now()) {
  const inner = Math.max(0, layout.width - cells(CORNERS.left + CORNERS.right));
  const width = Math.max(0, inner - GAP.length * 2);
  const kept = fitted(infoSegments(state, width, now), width);
  const right = titled(joined(kept.filter((s) => s.right)));
  const left = titled(
    clipRow(joined(kept.filter((s) => !s.right)), inner - widthOf(right) - TITLE_PAD),
  );
  const fill = Math.max(0, inner - widthOf(left) - widthOf(right));
  return new StyledText([
    frame.fg(CORNERS.left),
    ...left,
    frame.fg(DASH.repeat(fill)),
    ...right,
    frame.fg(CORNERS.right),
  ]);
}

type Mode = ListView | "composer" | "orchestrate";

/** Key hints, most useful first: a narrow line keeps the first ones; `?` lists every key. */
const KEYS: Record<Mode, string[]> = {
  sessions: [
    "enter write",
    "? help",
    "opt+p orchestrate",
    "space mark",
    "ctrl+f filter",
    "G groups",
    "q quit",
  ],
  groups: ["enter write to group", "? help", "space mark group", "G sessions"],
  composer: ["enter send", "esc list", "/ commands", "↑↓ history"],
  orchestrate: ["enter launch", "shift+tab perm", "opt+↑↓ max", "opt+p / esc cancel"],
};

/** What has the keys, as the chip that opens the status line. */
const MODE: Record<Mode, { label: string; tone: Tone }> = {
  sessions: { label: "list", tone: TONE.accent },
  groups: { label: "groups", tone: TONE.cyan },
  composer: { label: "write", tone: TONE.green },
  orchestrate: { label: "panchestrator", tone: TONE.orange },
};

/**
 * Lower ranks win the room on a narrow line: the session's group, the first usage source (usage has no other place
 * then), the top hints, the other sources, the permission mode, the other hints.
 */
const RANK = { session: 1, usage: 1.5, hint: 2, more: 4, perm: 5, rest: 6 } as const;
const TOP_HINTS = 2;

function hintRank(index: number) {
  return index < TOP_HINTS ? RANK.hint + index : RANK.rest + index;
}

/** `key what`: the key stands out, what it does is subtle. */
function hintChunks(hint: string): TextChunk[] {
  const space = hint.indexOf(" ");
  if (space === -1) {
    return [TONE.accent.fg(hint)];
  }
  return [TONE.accent.fg(hint.slice(0, space)), TONE.subtle.fg(hint.slice(space))];
}

function usageSegments(state: TuiState, layout: Layout): Segment[] {
  if (layout.usage.place !== "status") {
    return [];
  }
  return state.usage.map((r, i) => ({
    chunks: usageSummary(r),
    rank: i === 0 ? RANK.usage : RANK.more + i / 10,
  }));
}

function connectionChunk(state: TuiState) {
  if (state.connection === "open") {
    return chunk("");
  }
  return TONE.red.fg(
    bold(state.connection === "reconnecting" ? "⚠ host lost, reconnecting…" : "⚠ disconnected"),
  );
}

/** The model on a pill filled by the context use; the name alone while that is unknown. */
/** `model@effort`, filled with the context use when it is known. */
function modelChunks(session: SessionInfo): TextChunk[] {
  const name = session.model ? modelName(session.model) : "";
  const label = [name, session.effort ?? ""].filter(Boolean).join("@");
  const percent = contextPercent(session.context);
  if (percent === null) {
    return [TONE.cream.fg(label)];
  }
  return pill(` ${label || "context"} `, percent);
}

const DAY = 86_400_000;
/** a provider's windows shown: the short one and the long one */
const LIMITS = 2;

function clockTime(at: number) {
  const date = new Date(at);
  return `${twoDigits(date.getHours())}:${twoDigits(date.getMinutes())}`;
}

/** A usage window as `31%`, with `:HH:MM` when it resets within a day. */
function limitChunks(window: UsageWindow, now: number): TextChunk[] {
  const { resetsAt, usedPercent } = window;
  const soon = resetsAt !== null && resetsAt > now && resetsAt - now < DAY;
  return [
    levelTone(usedPercent).fg(`${Math.round(usedPercent)}%`),
    TONE.subtle.fg(soon ? `:${clockTime(resetsAt)}` : ""),
  ];
}

/** The usage of the account a session runs on: its profile's own source, else its provider's. */
function usageOf(state: TuiState, session: SessionInfo): UsageReport | undefined {
  const own = state.usage.find((r) => r.source === session.profile);
  return own ?? state.usage.find((r) => r.source === session.provider);
}

/** `[a · b · c]` of the parts that have text. */
function bracketed(parts: TextChunk[][]): TextChunk[] {
  const shown = parts.filter((part) => widthOf(part) > 0);
  if (shown.length === 0) {
    return [];
  }
  const body = shown.flatMap((part, i) => (i > 0 ? [TONE.green.fg(" · "), ...part] : part));
  return [TONE.subtle.fg("["), ...body, TONE.subtle.fg("]")];
}

/** `[model@effort · 5h%:reset · 7d%]` of the selected session; nothing while marks or orchestrate mode active. */
function sessionChunks(state: TuiState, now: number): TextChunk[] {
  const session = state.sessions.find((s) => s.id === state.selected);
  if (!session || state.marked.size > 0 || state.focus === "orchestrate") {
    return [];
  }
  const windows = usageOf(state, session)?.windows.slice(0, LIMITS) ?? [];
  return bracketed([modelChunks(session), ...windows.map((w) => limitChunks(w, now))]);
}

function modeOf(state: TuiState): Mode {
  if (state.focus === "orchestrate") {
    return "orchestrate";
  }
  return state.focus === "composer" ? "composer" : state.view;
}

/** The more a mode lets through unasked, the louder it shows. */
const PERM_TONE: Record<PermissionMode, Tone> = {
  ask: TONE.subtle,
  auto: TONE.yellow,
  full: TONE.red,
};

function permChunks(mode: PermissionMode): TextChunk[] {
  return [PERM_TONE[mode].fg(mode)];
}

function amphetamineChunk(state: TuiState) {
  if (!state.amphetamine.active) {
    return TONE.subtle.fg("");
  }
  return TONE.orange.fg(bold(state.amphetamine.lidClosed ? "⚡ awake+lid" : "⚡ awake"));
}

function statusSegments(state: TuiState, layout: Layout, now: number): Segment[] {
  const waiting = waitingIds(state).length;
  const mode = MODE[modeOf(state)];
  const flag = waiting > 0 ? `⚑ ${waiting} waiting` : "";
  return [
    { chunks: [mode.tone.bg(TONE.night.fg(bold(` ${mode.label} `)))], rank: 0 },
    { chunks: permChunks(shownPermissions(state)), rank: RANK.perm },
    { chunks: [amphetamineChunk(state)], rank: 0 },
    { chunks: [connectionChunk(state)], rank: 0 },
    { chunks: [TONE.yellow.fg(bold(flag))], rank: 0 },
    { chunks: sessionChunks(state, now), rank: RANK.session },
    ...usageSegments(state, layout),
  ];
}

/** What has the keys, who waits, the selected session's model and limits; the key hints at the right end. */
export function statusLine(state: TuiState, layout: Layout, now = Date.now()) {
  const hints = KEYS[modeOf(state)].map((h, i): Segment => ({
    chunks: hintChunks(h),
    rank: hintRank(i),
    right: true,
    chain: HINTS,
  }));
  const kept = fitted([...statusSegments(state, layout, now), ...hints], layout.width);
  return new StyledText(clipRow(spread(kept, layout.width), layout.width));
}
