import { StyledText, type TextChunk, bold } from "@opentui/core";

import { cells, clipCells, clipStart } from "../native/cells.ts";
import {
  BUSY_MARK,
  PROVIDER_COLOR,
  STATE_MARK,
  contextPercent,
  footerStats,
  modelName,
  panWorktreeFolder,
  twoDigits,
} from "../shared/format.ts";
import type { GitInfo, PermissionMode, RemoteHost, SessionInfo } from "../types.ts";
import { coordinatorLabel, type Row, widthOf } from "./bars.ts";
import { isLaunch } from "./composer.ts";
import { checkedOut } from "./files.ts";
import type { Command } from "./keybindings.ts";
import { pageKeys } from "./keys.ts";
import { filesLayout, type Layout } from "./layout.ts";
import { canSteer, inTurn, pickedMessage, queueHints } from "./queue.ts";
import { signInKeys } from "./settings-mcp.ts";
import { selectedMcpServer } from "./settings.ts";
import {
  agentSpec,
  selectedSession,
  isStartingOrRunning,
  composerCwd,
  composerGit,
  type ListView,
  launchAllowedProfiles,
  launchMaxAgents,
  shownPermissions,
  totalGroups,
  totalSessions,
  type TuiState,
  visibleGroups,
  visibleSessions,
  waitingIds,
} from "./state.ts";
import { TONE, type Tone, chunk, clipRow, painted, pill } from "./theme.ts";
import { folderLabel, spinner } from "./view.ts";

/** Key hints are joined with " · "; the branch and what is said about it go together. */
const HINTS = "hints";
const GIT = "git";
type Chain = typeof HINTS | typeof GIT;

export interface Segment {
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

export const GAP = "  ";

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
  if (right.length === 0) {
    return left;
  }
  const room = width - widthOf(left) - widthOf(right);
  const gap = left.length === 0 ? Math.max(0, room) : Math.max(GAP.length, room);
  return [...left, chunk(" ".repeat(gap)), ...right];
}

const WORKTREE = /^(?<repo>.+)\/(?:\.claude\/worktrees|\.worktrees)\/(?<tree>.+)$/u;
const FOLDER_CELLS = 40;
const BRANCH_CELLS = 40;

function pathChunks(cwd: string, remote: RemoteHost | null): TextChunk[] {
  const { repo, tree } = WORKTREE.exec(cwd)?.groups ?? {};
  if (!repo || !tree || panWorktreeFolder(cwd)) {
    return [TONE.cyan.fg(folderLabel(cwd, remote, FOLDER_CELLS))];
  }
  const name = repo.split("/").at(-1) ?? "";
  return [TONE.cyan.fg(name), TONE.subtle.fg("/"), TONE.cyan.fg(clipStart(tree, FOLDER_CELLS))];
}

/** On a remote host the folder follows its alias: `alias · ~/path`. */
function folderChunks(cwd: string, remote: RemoteHost | null): TextChunk[] {
  const path = pathChunks(cwd, remote);
  return remote ? [TONE.accent.fg(remote.alias), TONE.subtle.fg(DOT), ...path] : path;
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
  const mark = isStartingOrRunning(session) ? spinner(state.spin) : STATE_MARK[session.state].text;
  const label = `${mark} ${session.state}`;
  return started !== undefined && live ? `${label} ${elapsed(now - started)}` : label;
}

/** cells for the target's label on a narrow line */
const TARGET_MIN = 20;

/** The selected session, unless sessions are marked. */
export function targetSession(state: TuiState) {
  return state.marked.size > 0 || isLaunch(state.focus) ? undefined : selectedSession(state);
}

function orchestrateSummary(state: TuiState) {
  const allowed = launchAllowedProfiles(state);
  const subset = allowed.length < state.profiles.length ? ` · allow ${allowed.join(", ")}` : "";
  return `panchestrator · ${coordinatorLabel(state)} · max ${launchMaxAgents(state)}${subset}`;
}

/** The selected session's profile in its provider's color, leading the line. */
function profileChunks(state: TuiState): TextChunk[] {
  const session = targetSession(state);
  return session ? [painted(session.profile, PROVIDER_COLOR[session.provider])] : [];
}

/** The selected session's name or latest message, the marked count, or the launch summary; never the full id. */
function targetChunks(state: TuiState, width: number): TextChunk[] {
  if (state.focus === "new") {
    const label = `new session · ${state.newAgents.map(agentSpec).join(", ")}`;
    return [TONE.cyan.fg(clipCells(label, width))];
  }
  if (state.focus === "orchestrate") {
    const label = clipCells(orchestrateSummary(state), Math.max(TARGET_MIN, width));
    return [TONE.orange.fg(bold("◈ ")), TONE.orange.fg(label)];
  }
  return sessionTarget(state, width);
}

function sessionTarget(state: TuiState, width: number) {
  if (state.marked.size > 0) {
    return [TONE.yellow.fg(`${state.marked.size} marked`)];
  }
  const session = targetSession(state);
  if (!session) {
    return [];
  }
  const description = session.name || session.title || session.nativeId;
  return [TONE.cream.fg(clipCells(description, Math.max(TARGET_MIN, Math.floor(width / 3))))];
}

function newOutput(state: TuiState) {
  const { bindings, focus, search, files } = state;
  const key = bindings.hint("thread.latest");
  if (search || files || !key) {
    return "↓ new output";
  }
  const shortcut = focus === "list" ? key : bindings.hint("thread.latest", true) || `esc ${key}`;
  return `↓ new output · ${shortcut}`;
}
const INFO_RANK = { folder: 1, git: 3, upstream: 6 } as const;

/** A folder and its branch, dropped from the branch's end on a narrow line. */
function placeSegments(state: TuiState, cwd: string, git: GitInfo | null): Segment[] {
  return [
    { chunks: folderChunks(cwd, state.remote), rank: INFO_RANK.folder, chain: GIT },
    { chunks: git ? gitChunks(git) : [], rank: INFO_RANK.git, chain: GIT, glue: "@" },
    {
      chunks: [TONE.subtle.fg(git && !git.upstream ? "(no upstream)" : "")],
      rank: INFO_RANK.upstream,
      chain: GIT,
    },
  ];
}

/** The composer's folder (the selected session's) and its branch. */
export function whereSegments(state: TuiState): Segment[] {
  return placeSegments(state, composerCwd(state), composerGit(state));
}

function transcriptCovered(state: TuiState, screenWidth: number) {
  return (
    state.timelinePanel !== null ||
    state.settings !== null ||
    state.output !== null ||
    (state.files !== null && filesLayout(screenWidth).place === "full")
  );
}

/** At the line's right end: a hint while the transcript is scrolled up past new output, then the target's state. */
export function stateSegments(state: TuiState, now: number, screenWidth: number): Segment[] {
  return [
    {
      chunks: [
        TONE.accent.fg(
          state.unseen && !transcriptCovered(state, screenWidth) ? newOutput(state) : "",
        ),
      ],
      rank: 0,
      right: true,
    },
    { chunks: [TONE.subtle.fg(infoStatus(state, now))], rank: 0, right: true },
  ];
}

export function profileSegment(state: TuiState): Segment {
  return { chunks: profileChunks(state), rank: 0 };
}

export function targetSegment(state: TuiState, width: number): Segment {
  return { chunks: targetChunks(state, width), rank: 0 };
}

function infoStatus(state: TuiState, now: number) {
  if (state.focus === "new") {
    return state.permissions;
  }
  if (state.focus === "orchestrate") {
    return state.profilePick === null ? cancelHint(state) : "tab / enter / esc done";
  }
  const session = targetSession(state);
  return session ? stateText(state, session, now) : "";
}

export const DOT = " · ";

/** The segments, the first joined to the one before by `glue`. */
function led(segments: Segment[], glue: string): Segment[] {
  return segments.map((s, i) => (i === 0 ? { ...s, glue } : s));
}

function infoSegments(state: TuiState, width: number, now: number, screenWidth: number): Segment[] {
  return [
    profileSegment(state),
    ...led(whereSegments(state), DOT),
    { ...targetSegment(state, width), glue: DOT },
    ...stateSegments(state, now, screenWidth),
  ];
}

/** A rounded border's corners on one side, each with its dash. */
export interface Corners {
  left: string;
  right: string;
}

export const TOP: Corners = { left: "╭─", right: "─╮" };
export const BOTTOM: Corners = { left: "╰─", right: "─╯" };
const DASH = "─";
/** the space each side of a title */
const TITLE_PAD = 2;

/** A border title: the row with a space each side, nothing when the row is empty. */
function titled(row: Row): Row {
  return widthOf(row) > 0 ? [chunk(" "), ...row, chunk(" ")] : [];
}

/**
 * The composer's top border in `frame`, the info in it: at the left, the target's profile, the composer's folder and
 * its branch, the target's name; at the right, a hint while the transcript is scrolled up past new output, then
 * the target's state.
 */
export function infoBorder(
  state: TuiState,
  layout: Layout,
  frame: Tone,
  now = Date.now(),
  borderWidth = layout.width,
) {
  const width = titleWidth(borderWidth, TOP);
  return borderLine(infoSegments(state, width, now, layout.width), borderWidth, frame, TOP);
}

/** Cells the segments of a border `width` wide fit in. */
export function titleWidth(width: number, corners: Corners) {
  return Math.max(0, titleRoom(width, corners) - GAP.length * 2);
}

function titleRoom(width: number, corners: Corners) {
  return Math.max(0, width - cells(corners.left + corners.right));
}

/** A border `width` cells wide in `frame`, the segments as its titles: left ones at its start, right ones at its end. */
export function borderLine(segments: Segment[], width: number, frame: Tone, corners: Corners) {
  const inner = titleRoom(width, corners);
  const kept = fitted(segments, titleWidth(width, corners));
  const right = titled(
    clipRow(joined(kept.filter((s) => s.right)), Math.max(0, inner - TITLE_PAD)),
  );
  const left = titled(
    clipRow(joined(kept.filter((s) => !s.right)), inner - widthOf(right) - TITLE_PAD),
  );
  const fill = Math.max(0, inner - widthOf(left) - widthOf(right));
  return new StyledText([
    frame.fg(corners.left),
    ...left,
    frame.fg(DASH.repeat(fill)),
    ...right,
    frame.fg(corners.right),
  ]);
}

/** The segments that fit `width` cells: left ones from its start, right ones at its end. */
export function plainLine(segments: Segment[], width: number): Row {
  return clipRow(spread(fitted(segments, width), width), width);
}

const FILTER_TITLE_CELLS = 16;

function listCount(shown: number, total: number, filtered: boolean) {
  return filtered ? `${shown}/${total}` : String(shown);
}

function listTitle(state: TuiState) {
  const filtered = Boolean(state.filter);
  const filter = filtered ? ` · filter "${clipCells(state.filter, FILTER_TITLE_CELLS)}"` : "";
  if (state.view === "groups") {
    const count = listCount(visibleGroups(state).length, totalGroups(state), filtered);
    return `groups (${count})${filter} · ${state.bindings.hint("view.groups") || "esc"} sessions`;
  }
  const count = listCount(visibleSessions(state).length, totalSessions(state), filtered);
  const categorized = state.categorized ? " · categorized" : "";
  return state.view === "archived"
    ? `archived (${count})${filter} · ${state.bindings.hint("view.archived") || "esc"} sessions`
    : `sessions (${count})${filter}${categorized}`;
}

/**
 * The list's top border `width` cells wide, in `active` (faint without the keys): the list's title at the left;
 * where new sessions start and its branch at the right.
 */
export function listHeadBorder(state: TuiState, width: number, active: Tone | null) {
  const title: Segment = { chunks: [(active ?? TONE.subtle).fg(listTitle(state))], rank: 0 };
  const launch = placeSegments(state, state.cwd, state.git).map((s) => ({ ...s, right: true }));
  return borderLine([title, ...launch], width, active ?? TONE.faint, TOP);
}

type Mode =
  | ListView
  | "composer"
  | "new"
  | "profiles"
  | "orchestrate"
  | "workers"
  | "history"
  | "find"
  | "search"
  | "timeline"
  | "files"
  | "preview"
  | "settings"
  | "rename";
type Hint = string | [Command, string];

const KEYS: Record<Mode, Hint[]> = {
  sessions: [
    ["session.write", "write"],
    ["help.open", "help"],
    ["session.rename", "rename"],
    ["thread.timeline", "timeline"],
    ["prompt.chestrator", "orchestrate"],
    ["session.mark", "mark"],
    ["view.filter", "filter"],
    ["thread.find", "find"],
    ["view.groups", "groups"],
    ["app.quit", "quit"],
    ["view.archived", "archived"],
    ["session.archive", "archive"],
    ["thread.copy", "copy"],
  ],
  groups: [
    ["session.write", "write to group"],
    ["help.open", "help"],
    ["session.mark", "mark group"],
    ["view.groups", "sessions"],
    ["view.archived", "archived"],
  ],
  archived: [
    ["view.archived", "sessions"],
    ["help.open", "help"],
    ["session.archive", "unarchive"],
    ["view.filter", "filter"],
    ["app.quit", "quit"],
  ],
  composer: [
    "enter send",
    "esc list",
    "/ commands",
    ["thread.timeline", "timeline"],
    ["prompt.enhance", "enhance"],
    ["prompt.history", "history"],
  ],
  files: ["tab switch", "enter open", "← back", "r refresh", "esc close"],
  settings: ["tab switch", "esc close"],
  preview: ["esc back", "↑↓ scroll", `${pageKeys} page`, "r refresh", "tab switch"],
  timeline: [
    ["timeline.toggle", "toggle"],
    "esc close",
    ["timeline.copy", "copy"],
    ["timeline.tools", "tools"],
    ["timeline.first", "first"],
    ["timeline.last", "latest"],
    ["timeline.previous", "previous"],
    ["timeline.next", "next"],
  ],
  history: ["enter edit", "esc cancel", "↑↓ matches", ["prompt.history", "older"]],
  find: ["enter older", "esc cancel", "↑↓ matches"],
  search: ["enter open", "esc cancel", "↑↓ matches"],
  new: [
    "enter launch",
    "tab profiles",
    "⌥←→ profile",
    "⌥⇧←→ model",
    "⌥⇧↑↓ effort",
    ["prompt.permissions", "perm"],
    "esc cancel",
  ],
  profiles: ["space toggle", "tab done", "←→ move", "⌥⇧←→ model", "⌥⇧↑↓ effort"],
  orchestrate: [
    "enter launch",
    "tab allow",
    "⌥←→ coordinator",
    "⌥⇧←→ model",
    "⌥⇧↑↓ effort",
    "⌥↑↓ max",
    ["prompt.permissions", "perm"],
    "esc cancel",
  ],
  workers: ["space toggle", "tab done", "←→ move", "a all", "⌥1…9 toggle"],
  rename: ["enter save", "esc cancel"],
};

function cancelHint(state: TuiState) {
  const key = state.bindings.hint("prompt.chestrator", true);
  return key ? `${key} / esc cancel` : "esc cancel";
}

function sendHint(state: TuiState) {
  const session = targetSession(state);
  if (!session || /^[/!]/u.test(state.draft.text)) {
    return "enter send";
  }
  return deliveryHint(state, session.id);
}

function deliveryHint(state: TuiState, id: string) {
  if (state.midTurn === "steer" && canSteer(state, id)) {
    return "enter steer";
  }
  const queued = state.timelines.get(id)?.followups?.messages.length;
  return queued || inTurn(state, id) ? "enter queue" : "enter send";
}

function activeHint(state: TuiState, hint: Hint) {
  if (hint === "enter send" && state.followupsEnabled) {
    return sendHint(state);
  }
  if (typeof hint === "string") {
    return hint;
  }
  const [id, label] = hint;
  const key = state.bindings.hint(
    id,
    !state.timelinePanel && (state.focus !== "list" || Boolean(state.search)),
  );
  return key ? `${key} ${label}` : "";
}

/** Lower ranks win the room on a narrow line: the session's group, the top hints, the permission mode, the other hints. */
const RANK = { session: 1, hint: 1, perm: 5, rest: 6 } as const;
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

function localConnectionChunk(state: TuiState) {
  if (state.connection === "open") {
    return chunk("");
  }
  return TONE.red.fg(
    bold(state.connection === "reconnecting" ? "⚠ host lost, reconnecting…" : "⚠ disconnected"),
  );
}

/** A remote host's alias and one of three states: connected (syncing while a reconnect reloads), reconnecting, disconnected. */
function remoteConnectionChunk(state: TuiState, alias: string) {
  if (state.connection === "reconnecting") {
    return TONE.red.fg(bold(`⚠ ${alias} · reconnecting…`));
  }
  if (state.connection !== "open") {
    return TONE.red.fg(bold(`✗ ${alias} · disconnected`));
  }
  return state.syncing
    ? TONE.yellow.fg(bold(`⚠ ${alias} · syncing…`))
    : TONE.green.fg(`⇄ ${alias} · connected`);
}

function connectionChunk(state: TuiState) {
  return state.remote
    ? remoteConnectionChunk(state, state.remote.alias)
    : localConnectionChunk(state);
}

export function modelLabel(session: SessionInfo) {
  const name = session.model ? modelName(session.model) : "";
  return [name, session.effort ?? ""].filter(Boolean).join("@");
}

/** `model@effort`, filled with the context use when it is known. */
function modelChunks(session: SessionInfo): TextChunk[] {
  const label = modelLabel(session);
  const percent = contextPercent(session.context);
  if (percent === null) {
    return [TONE.cream.fg(label)];
  }
  return pill(` ${label || "context"} `, percent);
}

/** `[model@effort]` of the selected session; nothing while marks or orchestrate mode active. */
function sessionChunks(state: TuiState): TextChunk[] {
  const session = targetSession(state);
  if (!session) {
    return [];
  }
  const model = modelChunks(session);
  return widthOf(model) > 0 ? [TONE.subtle.fg("["), ...model, TONE.subtle.fg("]")] : [];
}

function modeOf(state: TuiState): Mode {
  if (state.renaming) {
    return "rename";
  }
  if (state.files) {
    return state.files.preview ? "preview" : "files";
  }
  if (state.timelinePanel) {
    return "timeline";
  }
  return state.focus === "list" ? state.view : composerMode(state);
}

function composerMode({ focus, profilePick, queuePanel }: TuiState) {
  if (focus === "new") {
    return profilePick === null ? "new" : "profiles";
  }
  if (focus === "orchestrate") {
    return profilePick === null ? "orchestrate" : "workers";
  }
  return queuePanel?.edit ? "rename" : "composer";
}

/** The more a mode lets through unasked, the louder it shows. */
export const PERM_TONE: Record<PermissionMode, Tone> = {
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

/** Keep-awake, the connection (a remote host's alias with it) and prompts waiting: they always show. */
export function alertSegments(state: TuiState): Segment[] {
  const waiting = waitingIds(state).length;
  const flag = waiting > 0 ? `⚑ ${waiting} waiting` : "";
  return [
    { chunks: [amphetamineChunk(state)], rank: 0 },
    { chunks: [connectionChunk(state)], rank: 0 },
    { chunks: [TONE.yellow.fg(bold(flag))], rank: 0 },
  ];
}

const STAT_RANK = { context: 4, cache: 7, cost: 8, latency: 6 };

export function telemetrySegments(state: TuiState): Segment[] {
  const session = targetSession(state);
  return footerStats(session?.context ?? null, state.latencyMs).map(({ text, kind }) => ({
    chunks: [TONE.subtle.fg(text)],
    rank: STAT_RANK[kind],
  }));
}

function statusSegments(state: TuiState): Segment[] {
  return [
    { chunks: permChunks(shownPermissions(state)), rank: RANK.perm },
    ...alertSegments(state),
    { chunks: sessionChunks(state), rank: RANK.session },
    ...telemetrySegments(state),
  ];
}

function hintSegment(hint: string, rank: number): Segment {
  return { chunks: hintChunks(hint), rank, right: true, chain: HINTS };
}

/** What the picked MCP server's sign-in offers; a remote host's is read-only. */
function signInHints({ settings }: TuiState) {
  const picked = settings?.tab === "mcp" && !settings.host ? selectedMcpServer(settings) : null;
  return picked ? signInKeys(picked) : [];
}

function modeHints(state: TuiState): Hint[] {
  if (state.settings || state.search) {
    return KEYS[state.search?.mode ?? "settings"];
  }
  if (pickedMessage(state)) {
    return queueHints(state);
  }
  return KEYS[modeOf(state)];
}

/** The key hints of the focus at the line's right end, the most useful kept on a narrow line. */
export function hintSegments(state: TuiState): Segment[] {
  const keys = modeHints(state).map((h) => activeHint(state, h));
  const editable = state.files && !state.remote && checkedOut(state.files);
  const hints = editable ? [...keys, "o editor"] : keys;
  return [
    ...signInHints(state).map((h) => hintSegment(h, 0)),
    ...hints.filter(Boolean).map((h, i) => hintSegment(h, hintRank(i))),
  ];
}

export function statusLine(state: TuiState, layout: Layout) {
  const row = plainLine([...statusSegments(state), ...hintSegments(state)], layout.width);
  return new StyledText(row);
}
