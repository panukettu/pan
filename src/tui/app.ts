import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  BoxRenderable,
  type CliRenderer,
  CliRenderEvents,
  createCliRenderer,
  InputRenderable,
  InputRenderableEvents,
  type KeyBinding,
  decodePasteBytes,
  type KeyEvent,
  MouseButton,
  type PasteEvent,
  type MouseEvent,
  type ProgramStatus,
  type RenderContext,
  type Renderable,
  ScrollBoxRenderable,
  type Selection,
  type StyledText,
  SyntaxStyle,
  TextareaRenderable,
  TextRenderable,
} from "@opentui/core";

import { cells, clipCells, splitCells } from "../native/cells.ts";
import { hasAgentReply, isHumanMessageOrError } from "../shared/agent-output.ts";
import { jsonText } from "../shared/config.ts";
import {
  attachmentRanges,
  EMPTY_DRAFT,
  prepareSend,
  syncAttachments,
  type SavedDraft,
} from "../shared/drafts.ts";
import { editorArgv, terminalEnv } from "../shared/env.ts";
import { DeliveryUnknownError, errorText, NotSentError } from "../shared/errors.ts";
import { applyMention, fileMatches, mentionAt, MentionFiles } from "../shared/mentions.ts";
import { nextPermissionMode } from "../shared/modes.ts";
import { panchestratorWith } from "../shared/panchestrator.ts";
import { versionChange } from "../shared/providers.ts";
import { wire } from "../shared/wire.ts";
import type {
  HostInfo,
  HostSettings,
  Item,
  LocalSettings,
  McpOAuthRequest,
  McpRelayConfig,
  McpServerStatus,
  McpServersPatch,
  PanClient,
  PanEvent,
  PanLocation,
  PendingPrompt,
  ProviderStatus,
  QueuedMessage,
  SessionInfo,
  StartRequest,
  StartResult,
  Settings,
  TerminalCommand,
} from "../types.ts";
import { watchArena } from "./arena.ts";
import { attachPaths, clipboardImage, droppedFiles, shellQuoted } from "./attach.ts";
import {
  composerPlaceholder,
  promptBar,
  READABLE_CELLS,
  setupText,
  shellBody,
  shellText,
  terminalTitle,
} from "./bars.ts";
import {
  catalogOf,
  answerPrompt,
  type CommandResult,
  type SettingsOpen,
  curateTargets,
  DRAFT_FAILURE,
  failureNotice,
  isLocalCommand,
  launchRequest,
  runComposer,
  renameCmd,
  setPermissions,
  startNotice,
} from "./commands.ts";
import {
  editSlot,
  isLaunch,
  restoreSend,
  takeSend,
  failSend,
  finishSend,
  NOBODY,
  park,
  recallLine,
  remember,
  slotText,
  startSend,
  type Outgoing,
} from "./composer.ts";
import { cleanSelectionText } from "./copy.ts";
import {
  checkedOut,
  editorEntry,
  filesFootBorder,
  filesHeadBorder,
  filesKey,
  filesText,
  type FilesPanel,
  type FilesSize,
  openFiles,
  readFiles,
} from "./files.ts";
import {
  type FootGeometry,
  type FrameSpec,
  footGeometry,
  frameOf,
  frameRows,
  frameTexts,
  ruleText,
} from "./frame.ts";
import {
  type Command,
  globalKey,
  keyFile,
  loadBindings,
  seedKeyFile,
  stroke,
} from "./keybindings.ts";
import { arrowName, keyName } from "./keys.ts";
import {
  composerOffer,
  launchCoordinator,
  stepLaunchProfile,
  stepTuning,
  tuneLaunch,
} from "./launch.ts";
import {
  barRows,
  BORDER,
  COMPOSER_GAP,
  COMPOSER_ROWS,
  draftRows,
  filesLayout,
  fitUsage,
  type Layout,
  layoutFor,
  paneFit,
  paneHeight,
  STATUS_ROWS,
  spacing,
  usageAbove,
} from "./layout.ts";
import { infoBorder, listHeadBorder, statusLine } from "./lines.ts";
import { mountMascot } from "./mascot.ts";
import { isWebLink, openLink } from "./open-link.ts";
import { openQueue, pickedMessage, type PickedMessage, pickMessage, QUEUE_KEYS } from "./queue.ts";
import { openBesideInRex, programStatus, rexBlock, sameStatus } from "./rex.ts";
import { Search, type SearchMode, searchPane } from "./search.ts";
import { sessionAt } from "./session-links.ts";
import {
  API_KEY_STARTER,
  mcpEditTemplate,
  OAUTH_STARTER,
  parseMcpEdit,
  signInRefusal,
} from "./settings-mcp.ts";
import type { ProvidersPanel } from "./settings-providers.ts";
import {
  type SettingsPanel,
  movedPanel,
  onHostRow,
  pickedLine,
  selectedMcpServer,
  settingsTabs,
  steppedSetting,
  switchedTab,
} from "./settings.ts";
import { completeSlash, type LaunchTuning, launchTuning } from "./slash.ts";
import {
  closeQueue,
  editQueued,
  endQueueEdit,
  applyEvent,
  applyExperimental,
  applySnapshot,
  blockedNotice,
  composerCwd,
  composerSession,
  finishShell,
  newShell,
  type ShellRun,
  cursorGroup,
  hostLabel,
  hostReady,
  type HostSnapshot,
  type Focus,
  initialState,
  isPending,
  isHostSession,
  clearStarting,
  showStarting,
  toggleNewProfile,
  listPass,
  type ListView,
  loadingTimeline,
  moveGroupCursor,
  neighbourAfter,
  nextWaiting,
  type Output,
  type QuickKey,
  quickOption,
  samePrompt,
  setSessions,
  setTimeline,
  launchAllowedProfiles,
  launchMaxAgents,
  shownPermissions,
  NEXT_USAGE_VIEW,
  stepMaxAgents,
  takeDraft,
  targets,
  expandAncestors,
  toggleAllowedProfile,
  toggleChildren,
  toggleGroupMarks,
  type TuiInit,
  type Answer,
  type Timeline,
  type TuiState,
  visibleGroups,
  visibleSessions,
  withChanged,
  withSnapshot,
  selectDraft,
  editDraft,
  enhanceDraft,
  orphanDraft,
  undoEnhancement,
  settleDraft,
  selectedPrompt,
  stepTrail,
  visit,
  categoryOf,
  categoryMaps,
  storeOf,
  toggleCategoryMarks,
} from "./state.ts";
import { SwarmPanel } from "./swarm.ts";
import { TaskList } from "./task-list.ts";
import { TONE, type Tone } from "./theme.ts";
import { TimelinePanel } from "./timeline.ts";
import { type Picked, TranscriptSearch } from "./transcript-search.ts";
import {
  groupList,
  hitSpan,
  listRowId,
  placeRename,
  remapTranscriptAnchor,
  sameKey,
  sessionList,
  transcript,
  transcriptAnchor,
  transcriptKey,
  usageBorder,
  usagePanel,
  usageRows,
} from "./view.ts";

function hasTerminalModifier(key: KeyEvent) {
  return key.ctrl || key.meta || key.hyper;
}

function hasModifier(key: KeyEvent) {
  return hasTerminalModifier(key) || key.super;
}

type LaunchOrigin = Pick<TuiState, "selected" | "focus" | "view" | "marked">;

type Action = () => unknown;
type Actions = Record<string, Action>;
const LEFT_BUTTON: number = MouseButton.LEFT;

/** What the TUI tells the terminal besides the renderer's frames. */
export interface Terminal {
  bell: () => void;
  title: (text: string) => void;
  /** OSC 7501, for terminals that answered its query */
  status: (status: ProgramStatus) => void;
  /** a session's native CLI in a pane beside pan's; null outside Rex */
  beside: ((id: string) => Promise<void>) | null;
  /** opens a web link in the browser */
  openLink: (url: string) => Promise<void>;
  /** the clipboard's image saved to a file; null without one */
  clipboardImage: () => Promise<string | null>;
}

function newMessage(item: Item, agentOutput: TuiState["agentOutput"]) {
  if (item.kind === "user" && item.plan) {
    return false;
  }
  return agentOutput !== "task-list" || isHumanMessageOrError(item);
}

function isTranscriptOutput(
  event: PanEvent,
  state: TuiState,
): event is Extract<PanEvent, { type: "item" | "delta" | "turn" }> {
  if (event.type === "item") {
    return newMessage(event.item, state.agentOutput);
  }
  if (state.agentOutput !== "task-list") {
    return event.type === "delta";
  }
  return (
    event.type === "turn" &&
    event.phase === "ended" &&
    hasAgentReply(state.timelines.get(event.sessionId)?.items ?? [])
  );
}

interface Widgets {
  root: BoxRenderable;
  top: BoxRenderable;
  list: TextRenderable;
  rename: InputRenderable;
  listBox: BoxRenderable;
  listHead: TextRenderable;
  listFoot: TextRenderable;
  usageBox: BoxRenderable;
  usage: TextRenderable;
  taskList: TaskList;
  settingsHead: TextRenderable;
  body: BoxRenderable;
  scroll: ScrollBoxRenderable;
  log: TextRenderable;
  timeline: TextRenderable;
  filesCol: BoxRenderable;
  filesBox: BoxRenderable;
  filesHead: TextRenderable;
  filesFoot: TextRenderable;
  files: TextRenderable;
  prompt: TextRenderable;
  search: ReturnType<typeof searchPane>;
  info: TextRenderable;
  composerRow: BoxRenderable;
  composerBox: BoxRenderable;
  glyph: TextRenderable;
  composer: TextareaRenderable;
  status: TextRenderable;
  /** the framed styles' parts; null in the classic one */
  frame: FrameWidgets | null;
  /** where the mascot goes: beside the composer, or inside a docked frame */
  slot: BoxRenderable;
  /** the slot's end the mascot takes */
  pan: PanLocation;
}

/** The lines above and under a framed style's border, the rule beside its mascot, the rows under its draft. */
interface FrameWidgets {
  spec: FrameSpec;
  header: TextRenderable;
  bottom: TextRenderable;
  rule: TextRenderable;
  input: BoxRenderable;
  extra: TextRenderable;
}

export type TuiEvent =
  | { type: "pan"; event: PanEvent }
  | { type: "interact" }
  | { type: "draft"; typed: boolean }
  | { type: "submit"; text: string; focus: Focus }
  | { type: "submitted" }
  | { type: "draw"; width: number; height: number; suspended: boolean; spinning: boolean }
  | { type: "spin"; count: number }
  | { type: "suspend"; active: boolean }
  | { type: "close" };

export type TuiListener = (event: TuiEvent) => void;

export interface SideSlot {
  width: number;
  rows: number;
}

/** A hit being opened: which pick it was, and the session selected when its session was listed or revealed. */
interface Opening {
  seq: number;
  from: string | null;
}

/** What a frame put on screen of a setup review. */
interface PaintedReview {
  review: TuiState["shownReview"];
  /** the output the frame showed */
  output: Output | null;
}

interface PendingMove {
  id: string;
  timer: ReturnType<typeof setTimeout>;
  placeholder: Timeline | null;
}

const NO_SLOT: SideSlot = { width: 0, rows: 0 };

const REDRAW_MS = 40;
const MOVE_REPEAT_MS = 45;
const MOVE_COALESCE_MS = 60;
/** the newest sessions the list holds */
const LISTED = 300;
/** typing settles before every transcript is searched */
const HITS_DELAY_MS = 150;
/** the transcript's left margin and scrollbar */
const LOG_CHROME = 2;
const USAGE_REFRESH_MS = 120_000;
const GIT_REFRESH_MS = 10_000;
const SIGN_IN_POLL_MS = 1000;
const SPIN_MS = 120;
const COMPOSER_GLYPH = "› ";
const BEL = "\u0007";
/** the composer's top border is the info line */
const TOP_BORDER = 1;

/** OpenTUI's CliRenderer is its RenderContext, but its declared types don't satisfy exactOptionalPropertyTypes. */
function contextOf(renderer: CliRenderer) {
  return wire<RenderContext>(renderer);
}

const PANEL = {
  border: true,
  borderStyle: "rounded",
  borderColor: TONE.faint.color,
  titleColor: TONE.subtle.color,
} as const;

/** The border and title of the box that has the keys, as the status line's mode chip. */
const FOCUS_TONE: Record<ListView | Exclude<Focus, "list">, Tone> = {
  sessions: TONE.accent,
  groups: TONE.cyan,
  archived: TONE.yellow,
  composer: TONE.green,
  new: TONE.cyan,
  orchestrate: TONE.orange,
};

/** A row of the list's own: its top and bottom borders carry text. */
function borderRow(ctx: RenderContext, id: string) {
  return new TextRenderable(ctx, { id, content: "", height: 1, flexShrink: 0, wrapMode: "none" });
}

function listPane(ctx: RenderContext) {
  const listCol = new BoxRenderable(ctx, { id: "list-col", flexGrow: 1, flexDirection: "column" });
  const listBox = new BoxRenderable(ctx, {
    ...PANEL,
    id: "list-box",
    border: ["left", "right"],
    flexGrow: 1,
  });
  const list = new TextRenderable(ctx, { id: "list", content: "", wrapMode: "none" });
  const listHead = borderRow(ctx, "list-head");
  const listFoot = borderRow(ctx, "list-foot");
  const rename = new InputRenderable(ctx, {
    id: "rename",
    position: "absolute",
    visible: false,
    textColor: TONE.cream.color,
    focusedBackgroundColor: TONE.surface.color,
    cursorColor: TONE.accent.color,
  });
  listBox.add(list);
  listBox.add(rename);
  listCol.add(listHead);
  listCol.add(listBox);
  listCol.add(listFoot);
  return { listCol, list, listBox, listHead, listFoot, rename };
}

function topPane(ctx: RenderContext) {
  const top = new BoxRenderable(ctx, { id: "top", flexDirection: "row", flexShrink: 0 });
  const { listCol, ...listParts } = listPane(ctx);
  const usageBox = new BoxRenderable(ctx, {
    ...PANEL,
    id: "usage-box",
    title: " usage ",
    width: layoutFor(ctx.width).usage.width || 1,
    flexShrink: 0,
  });
  const usage = new TextRenderable(ctx, { id: "usage", content: "" });
  usageBox.add(usage);
  top.add(listCol);
  top.add(usageBox);
  return { top, ...listParts, usageBox, usage };
}

function filesPane(ctx: RenderContext) {
  const filesCol = new BoxRenderable(ctx, {
    id: "files-col",
    flexDirection: "column",
    visible: false,
    flexShrink: 0,
  });
  const filesBox = new BoxRenderable(ctx, {
    ...PANEL,
    id: "files-box",
    border: ["left", "right"],
    flexGrow: 1,
  });
  const files = new TextRenderable(ctx, { id: "files", content: "", wrapMode: "none" });
  const filesHead = borderRow(ctx, "files-head");
  const filesFoot = borderRow(ctx, "files-foot");
  filesBox.add(files);
  filesCol.add(filesHead);
  filesCol.add(filesBox);
  filesCol.add(filesFoot);
  return { filesCol, filesBox, filesHead, filesFoot, files };
}

function logPane(ctx: RenderContext) {
  const scroll = new ScrollBoxRenderable(ctx, {
    id: "log-box",
    paddingLeft: 1,
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 0,
    minHeight: 0,
    stickyScroll: true,
    stickyStart: "bottom",
    verticalScrollbarOptions: {
      trackOptions: { foregroundColor: TONE.faint.color, backgroundColor: TONE.night.color },
    },
  });
  const log = new TextRenderable(ctx, { id: "log", content: "" });
  scroll.add(log);
  return { scroll, log };
}

function transcriptPane(ctx: RenderContext) {
  const body = new BoxRenderable(ctx, {
    id: "body",
    flexDirection: "row",
    flexGrow: 1,
    flexShrink: 1,
    minHeight: 0,
  });
  const { scroll, log } = logPane(ctx);
  const timeline = new TextRenderable(ctx, {
    id: "timeline",
    visible: false,
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 0,
    wrapMode: "none",
  });
  const files = filesPane(ctx);
  body.add(scroll);
  body.add(timeline);
  body.add(files.filesCol);
  const settingsHead = oneLine(ctx, "settings-head");
  settingsHead.visible = false;
  return { settingsHead, body, scroll, log, timeline, ...files };
}

/** Enter sends; alt+enter (shift+enter where the terminal tells it apart) starts a new line. */
const COMPOSER_KEYS: KeyBinding[] = [
  { name: "return", action: "submit" },
  { name: "kpenter", action: "submit" },
  { name: "linefeed", action: "submit" },
  { name: "return", meta: true, action: "newline" },
  { name: "return", shift: true, action: "newline" },
];

/** The prompt glyph and the editable textarea, on `tint` when given. */
function draftPane(ctx: RenderContext, tint: Tone | null) {
  const glyph = new TextRenderable(ctx, {
    id: "composer-glyph",
    content: COMPOSER_GLYPH,
    width: COMPOSER_GLYPH.length,
    flexShrink: 0,
    fg: TONE.faint.color,
    ...(tint ? { bg: tint.color } : {}),
  });
  const composer = new TextareaRenderable(ctx, {
    id: "composer",
    flexGrow: 1,
    wrapMode: "char",
    keyBindings: COMPOSER_KEYS,
    placeholderColor: TONE.subtle.color,
    cursorColor: TONE.cream.color,
    ...(tint ? { backgroundColor: tint.color, focusedBackgroundColor: tint.color } : {}),
  });
  return { glyph, composer };
}

/** Creates the composer border box, prompt glyph, and editable textarea. */
function composerBoxPane(ctx: RenderContext) {
  const box = new BoxRenderable(ctx, {
    ...PANEL,
    id: "composer-box",
    border: ["left", "right", "bottom"],
    bottomTitleAlignment: "right",
    height: COMPOSER_ROWS - TOP_BORDER,
    flexGrow: 1,
    flexShrink: 0,
    flexDirection: "row",
  });
  const { glyph, composer } = draftPane(ctx, null);
  box.add(glyph);
  box.add(composer);
  return { box, glyph, composer };
}

function oneLine(ctx: RenderContext, id: string) {
  return new TextRenderable(ctx, { id, content: "", height: 1, flexShrink: 0, wrapMode: "none" });
}

/** The column the info line and the box stack in, in the row the mascot can sit beside. */
function footPane(ctx: RenderContext) {
  const foot = new BoxRenderable(ctx, {
    id: "foot",
    alignSelf: "stretch",
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 0,
    flexDirection: "column",
  });
  const composerRow = new BoxRenderable(ctx, {
    id: "composer-row",
    marginTop: COMPOSER_GAP,
    flexDirection: "row",
    alignItems: "flex-end",
    flexShrink: 0,
  });
  composerRow.add(foot);
  return { foot, composerRow };
}

/** A textarea, not an input: no length cap, and pasted lines stay lines. It wraps by cell, as `draftRows` counts. */
function composerPane(ctx: RenderContext) {
  const { box, glyph, composer } = composerBoxPane(ctx);
  // the info line draws the box's top border, with the info in it
  const info = oneLine(ctx, "info");
  const { foot, composerRow } = footPane(ctx);
  foot.add(info);
  foot.add(box);
  return { composerRow, foot, box, glyph, composer, info, frame: null, slot: composerRow };
}

/** The draft's row, tinted with its padding in the tinted style, the rows under it at the column's foot. */
function draftColumn(ctx: RenderContext, spec: FrameSpec) {
  const tint = spec.tint ? TONE.surface : null;
  const column = new BoxRenderable(ctx, {
    id: "composer-content",
    flexGrow: 1,
    minWidth: 0,
    alignSelf: "stretch",
    flexDirection: "column",
    justifyContent: "space-between",
    paddingTop: spec.padTop,
  });
  const input = new BoxRenderable(ctx, {
    id: "composer-input",
    flexDirection: "row",
    flexShrink: 0,
    ...(tint ? { backgroundColor: tint.color, padding: 1 } : {}),
  });
  const { glyph, composer } = draftPane(ctx, tint);
  const extra = new TextRenderable(ctx, {
    id: "composer-extra",
    content: "",
    height: spec.extra.length,
    flexShrink: 0,
    wrapMode: "none",
  });
  input.add(glyph);
  input.add(composer);
  column.add(input);
  column.add(extra);
  return { column, input, glyph, composer, extra };
}

function addTo(parent: BoxRenderable, child: Renderable | null) {
  if (child) {
    parent.add(child);
  }
}

/** The box's sides around the (docked) mascot, the rule beside it and the draft's column. */
/** The mascot docks at the `pan` end, the rule between it and the draft's column. */
function frameBox(ctx: RenderContext, spec: FrameSpec, pan: PanLocation) {
  const box = new BoxRenderable(ctx, {
    ...PANEL,
    id: "composer-box",
    border: ["left", "right"],
    flexGrow: 1,
    flexShrink: 0,
    flexDirection: "row",
    alignItems: "flex-end",
  });
  const rule = new TextRenderable(ctx, {
    id: "composer-rule",
    content: "",
    width: 1,
    flexShrink: 0,
    alignSelf: "stretch",
    wrapMode: "none",
  });
  const draft = draftColumn(ctx, spec);
  const shown = spec.rule ? rule : null;
  const order = pan === "left" ? [shown, draft.column] : [draft.column, shown];
  for (const child of order) {
    addTo(box, child);
  }
  return { box, rule, draft };
}

/** A framed style: its lines drawn as text around its box. */
function framedPane(ctx: RenderContext, spec: FrameSpec, pan: PanLocation) {
  const { box, rule, draft } = frameBox(ctx, spec, pan);
  const header = oneLine(ctx, "header");
  const info = oneLine(ctx, "info");
  const bottom = oneLine(ctx, "bottom");
  const { foot, composerRow } = footPane(ctx);
  for (const child of [spec.header ? header : null, info, box, bottom]) {
    addTo(foot, child);
  }
  const frame = { spec, header, bottom, rule, input: draft.input, extra: draft.extra };
  const { glyph, composer } = draft;
  const slot = spec.docked ? box : composerRow;
  return { composerRow, foot, box, glyph, composer, info, frame, slot };
}

/** The one-row texts around the composer: the prompt bar grows with a prompt, the status line stays. */
function linePanes(ctx: RenderContext) {
  const line = { content: "", flexShrink: 0, wrapMode: "none" } as const;
  return {
    prompt: new TextRenderable(ctx, { ...line, id: "prompt", height: 0 }),
    status: new TextRenderable(ctx, { ...line, id: "status", height: STATUS_ROWS }),
  };
}

function layout(
  renderer: CliRenderer,
  spec: FrameSpec | null,
  pan: PanLocation,
  taskList: TaskList,
): Widgets {
  const ctx = contextOf(renderer);
  const root = new BoxRenderable(ctx, {
    id: "root",
    flexDirection: "column",
    // the composer and status line stay at the bottom when a hidden transcript leaves a row free
    justifyContent: "flex-end",
    width: "100%",
    height: "100%",
  });
  const top = topPane(ctx);
  const log = transcriptPane(ctx);
  const lines = linePanes(ctx);
  const search = searchPane(ctx);
  for (const child of [
    top.top,
    log.settingsHead,
    taskList.pane,
    log.body,
    lines.prompt,
    search.bar,
  ]) {
    root.add(child);
  }
  const input = composerArea(ctx, root, lines.status, spec, pan);
  renderer.root.add(root);
  return { root, taskList, ...top, ...log, ...lines, search, ...composerWidgets(input), pan };
}

/** The composer's row at the root's foot, the status line under it; a framed style's sits under its frame. */
function composerArea(
  ctx: RenderContext,
  root: BoxRenderable,
  status: TextRenderable,
  spec: FrameSpec | null,
  pan: PanLocation,
) {
  const input = spec ? framedPane(ctx, spec, pan) : composerPane(ctx);
  root.add(input.composerRow);
  if (!spec) {
    root.add(status);
  } else if (spec.status) {
    input.foot.add(status);
  }
  return input;
}

function composerWidgets(input: ReturnType<typeof composerPane | typeof framedPane>) {
  const { composerRow, box, glyph, composer, info, frame, slot } = input;
  return { composerRow, composerBox: box, glyph, composer, info, frame, slot };
}

interface MentionCycle {
  cursor: number;
  start: number;
  paths: string[];
  index: number;
}

/** The `!command` with attached paths quoted for the shell. */
function shellCommand(draft: SavedDraft) {
  const attachments = draft.attachments.map((a) => ({ ...a, path: shellQuoted(a.path) }));
  return prepareSend({ ...draft, attachments }).text.trim();
}

/** Where the run cut from `typed` started: past the common prefix never, nor past the text after the caret. */
function cutStart(typed: string, kept: string, caret: number) {
  let same = 0;
  while (same < kept.length && typed[same] === kept[same]) {
    same += 1;
  }
  return Math.min(same, kept.length - (typed.length - caret) + 1);
}

/** Native highlights omit the newline cells counted by cursor offsets. */
function highlightOffset(composer: TextareaRenderable, index: number) {
  const { editBuffer } = composer;
  const offset = editBuffer.stringIndexToCellOffset(index);
  const position = editBuffer.offsetToPosition(offset);
  if (!position) {
    throw new Error("Attachment outside composer buffer");
  }
  return offset - position.row;
}

function attachmentStyles(ctx: RenderContext) {
  const syntax = SyntaxStyle.create(ctx.nativeScene);
  const image = syntax.registerStyle("image", { fg: TONE.cyan.color });
  const file = syntax.registerStyle("file", { fg: TONE.yellow.color });
  return { syntax, image, file };
}

/** The pan terminal UI: one PanClient, rendered with OpenTUI. */
export class TuiApp {
  /** rows the list drew, which clicks map back to */
  private listRows = 0;
  private logPress: MouseEvent | null = null;
  private readonly client: PanClient;
  private readonly tags: ReturnType<typeof attachmentStyles>;
  private readonly files = new MentionFiles();
  private cycle: MentionCycle | null = null;
  /** the draft the composer was last given, or the one typing made of it */
  private written: SavedDraft = EMPTY_DRAFT;
  private draftTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly renderer: CliRenderer;
  private w: Widgets;
  /** the composer's style, the mascot's side and the list's refresh, which `/settings` changes */
  private local: LocalSettings;
  private readonly state: TuiState;
  private redrawTimer: ReturnType<typeof setTimeout> | null = null;
  private hitsTimer: ReturnType<typeof setTimeout> | undefined;
  /** the search hit whose message find is opened at */
  private found: Picked | null = null;
  /** hits picked so far, so a pending one knows when a newer one replaced it */
  private openings = 0;
  private lastMoveAt = 0;
  private pendingMove: PendingMove | null = null;
  /** counts animation frames while a session runs a turn */
  private tick: ReturnType<typeof setInterval> | null = null;
  private readonly listeners = new Set<TuiListener>();
  private swarm: SwarmPanel | null = null;
  private mascot: ReturnType<typeof mountMascot> | null = null;
  private closed: (() => void) | null = null;
  private unsubscribe: (() => void) | null = null;
  private readonly terminal: Terminal;
  /** the config file and the categories' store */
  private readonly host: Pick<
    TuiInit,
    "home" | "saveConfig" | "saveStore" | "refreshCategories" | "refreshDrafts"
  >;
  private listPoll: ReturnType<typeof setInterval> | null = null;
  private quitting: Promise<void> | null = null;
  private launching = false;
  /** a composer send waits for the host's reply; enter again does nothing */
  private submitting = false;
  /** a `/settings` change is on its way to the host and the config file */
  private settingBusy = false;
  /** MCP list reads started; only the latest one is shown */
  private mcpReads = 0;
  private mcpPolling = false;
  /** refreshes started, so one that a later one overtook drops its list */
  private refreshes = 0;
  /** lists read outside a refresh, so one under way drops its own */
  private listings = 0;
  /** an answer to a setup review is on its way */
  private answering = false;
  /** this connection is registered to review worktree setup */
  private reviewing = false;
  private launchGitSeq = 0;
  private sessionGitSeq = 0;
  private reloads = 0;
  private title = "";
  /** a native CLI or editor has the terminal */
  private suspended = false;
  /** the program status last reported */
  private status: ProgramStatus;
  /** what the transcript was last drawn from: a redraw that changes none of it (a keystroke) skips the markdown work */
  private drawn: unknown[] = [];
  private drawnFiles: unknown[] = [];
  private filesSize: FilesSize = { width: 1, height: 1 };
  private logWidth: number | null = null;
  private logSession: string | null = null;
  private remappingScroll = false;
  private remapSeq = 0;
  /** the output drawn last, to scroll when it opens or closes */
  private drawnOutput: Output | null = null;
  /** the frame on screen; null once a resize made it stale */
  private painted: PaintedReview | null = null;
  /** `/settings` was on screen at the last draw */
  private settingsShown = false;
  private pendingOutput: string | null = null;

  constructor(client: PanClient, renderer: CliRenderer, init: TuiInit, terminal: Terminal) {
    this.client = client;
    this.renderer = renderer;
    this.terminal = terminal;
    this.host = init;
    this.state = initialState(init);
    this.status = programStatus(this.state, "idle");
    const { composerStyle, panLocation, listRefreshMs, assistantBorder, agentOutput, midTurn } =
      init;
    this.local = {
      composerStyle,
      panLocation,
      listRefreshMs,
      assistantBorder,
      agentOutput,
      midTurn,
    };
    this.tags = attachmentStyles(contextOf(renderer));
    this.w = layout(
      renderer,
      frameOf(composerStyle),
      panLocation,
      new TaskList(contextOf(renderer), (id) => this.guard(this.reveal(id))),
    );
    this.wirePanes();
    this.wireComposer();
  }

  private wirePanes() {
    const { scroll, listBox, timeline, log, filesCol } = this.w;
    log.onMouseDown = (event) => {
      this.logPress = event.button === LEFT_BUTTON ? event : null;
    };
    log.onMouseDrag = () => {
      this.logPress = null;
    };
    log.onMouseUp = (event) => this.onLogClick(event);
    scroll.verticalScrollBar.onChange = () => this.onScrolled();
    listBox.onMouseDown = (event) => this.onListClick(event);
    timeline.onMouseScroll = ({ scroll: wheel }) => {
      if (wheel?.direction === "up" || wheel?.direction === "down") {
        this.state.timelinePanel?.scroll(wheel.direction === "up" ? -1 : 1);
        this.drawTimeline();
      }
    };
    filesCol.onMouseScroll = ({ scroll: wheel }) => {
      if (this.state.files && (wheel?.direction === "up" || wheel?.direction === "down")) {
        this.updateFiles(filesKey(this.state.files, wheel.direction, this.filesSize));
      }
    };
  }

  /** The composer's handlers; a click on it or a line of its frame writes there. */
  private wireComposer() {
    const { w } = this;
    w.composer.syntaxStyle = this.tags.syntax;
    w.composer.onContentChange = () => this.typedDraft(w.composer.plainText);
    w.composer.onCursorChange = () => this.updateMentions();
    w.composer.onSubmit = () => this.guard(this.submit());
    w.composer.onPaste = (event) => this.onPaste(event);
    for (const part of [w.composerBox, w.info, w.frame?.header, w.frame?.bottom]) {
      if (part) {
        part.onMouseDown = () => this.focusComposer();
      }
    }
  }

  private focusComposer() {
    this.emit({ type: "interact" });
    this.setFocus(this.state.focus === "list" ? "composer" : this.state.focus);
  }

  async run() {
    const closed = new Promise<void>((resolve) => {
      this.closed = resolve;
    });
    await this.reloadBindings();
    this.listen();
    this.setFocus("list");
    this.redraw();
    this.guard(this.refresh());
    const timers = this.poll();
    await closed;
    for (const timer of timers) {
      clearInterval(timer);
    }
    if (this.listPoll) {
      clearInterval(this.listPoll);
    }
  }

  private listen() {
    this.w.search.input.on(InputRenderableEvents.INPUT, () => this.editSearch());
    this.unsubscribe = this.client.subscribe((event) => this.onEvent(event));
    this.renderer.keyInput.on("keypress", (key: KeyEvent) =>
      this.guard(key.super && !hasTerminalModifier(key) ? this.onCmdKey(key) : this.onKey(key)),
    );
    this.watchFrames();
    this.renderer.on(CliRenderEvents.SELECTION, (selection: Selection) =>
      this.copySelection(selection),
    );
    this.mascot = mountMascot({
      renderer: this.renderer,
      row: this.w.slot,
      side: this.w.pan,
      state: this.state,
      subscribe: (listener) => this.subscribe(listener),
    });
  }

  /** A frame counts once the terminal has it, with what it was painted from. */
  private watchFrames() {
    let painting: PaintedReview | null = null;
    this.w.root.renderAfter = () => {
      painting = { review: this.state.shownReview, output: this.readableOutput() };
    };
    this.renderer.on(CliRenderEvents.FRAME, () => {
      this.painted = painting;
    });
    this.renderer.on(CliRenderEvents.RESIZE, () => {
      painting = null;
      this.painted = null;
      this.redraw();
      if (this.state.unseen) {
        this.w.scroll.afterLayout(() => this.onScrolled());
      }
    });
  }

  /** The output, while it shows with room to read it. */
  private readableOutput() {
    const { visible, viewport, verticalScrollBar: bar } = this.w.scroll;
    const columns = viewport.x + viewport.width - this.w.log.x;
    const readable = visible && bar.viewportSize > 0 && columns >= READABLE_CELLS;
    return readable ? this.drawnOutput : null;
  }

  private subscribe(listener: TuiListener) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: TuiEvent) {
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  /** Usage and the cwd's git state are read now, then again on their own clocks; the session list on its own too. */
  private poll() {
    this.guard(this.refreshUsage(false));
    this.guard(this.refreshGit());
    this.pollList(this.local.listRefreshMs);
    return [
      setInterval(() => this.polled(async () => this.refreshUsage(false)), USAGE_REFRESH_MS),
      setInterval(() => this.polled(async () => this.refreshGit()), GIT_REFRESH_MS),
      setInterval(() => this.polled(async () => this.pollSignIn()), SIGN_IN_POLL_MS),
    ];
  }

  /** The session list is re-read every `ms` from now on; 0 never. */
  private pollList(ms: number) {
    if (this.listPoll) {
      clearInterval(this.listPoll);
    }
    this.listPoll = ms > 0 ? setInterval(() => this.polled(async () => this.refresh()), ms) : null;
    this.local = { ...this.local, listRefreshMs: ms };
  }

  /** Polls skip while suspended, or while the host is lost or its state is reloading. */
  private polled(task: () => Promise<unknown>) {
    if (!this.suspended && hostReady(this.state)) {
      this.guard(task());
    }
  }

  /** The host reads the branches of the cwd and of the composer's folder. */
  private async refreshGit() {
    await Promise.all([this.refreshLaunchGit(), this.refreshSessionGit()]);
  }

  /** A result for a cwd `/cd` has left since is dropped. */
  private async refreshLaunchGit() {
    this.launchGitSeq += 1;
    const seq = this.launchGitSeq;
    const { cwd } = this.state;
    const git = await this.client.gitStatus(cwd);
    if (seq === this.launchGitSeq && cwd === this.state.cwd) {
      this.state.git = git;
      this.scheduleRedraw();
    }
  }

  /** The composer's folder's, when it is not the cwd; a result for a folder the composer has left is dropped. */
  private async refreshSessionGit() {
    this.sessionGitSeq += 1;
    const seq = this.sessionGitSeq;
    const cwd = composerCwd(this.state);
    if (cwd === this.state.cwd) {
      return;
    }
    const info = await this.client.gitStatus(cwd);
    if (seq === this.sessionGitSeq && cwd === composerCwd(this.state)) {
      this.state.sessionGit = { cwd, info };
      this.scheduleRedraw();
    }
  }

  /** A selection in another folder reads its branch, unless it is already known. */
  private syncSessionGit() {
    const cwd = composerCwd(this.state);
    const known = cwd === this.state.cwd || this.state.sessionGit?.cwd === cwd;
    if (!known && hostReady(this.state)) {
      this.guard(this.refreshSessionGit());
    }
  }

  /** Run async work from an event handler: failures become the notice, never an unhandled rejection. */
  private guard(task: Promise<unknown>) {
    void this.attempt(task);
  }

  private async attempt(task: Promise<unknown>) {
    try {
      await task;
    } catch (error) {
      this.state.notice = failureNotice(error);
      this.scheduleRedraw();
    }
  }

  private onEvent(event: PanEvent) {
    this.noteOutput(event);
    this.swarm?.observe(event);
    if (this.wantsBell(event)) {
      this.guard(this.ring());
    }
    applyEvent(this.state, event);
    this.emit({ type: "pan", event });
    if (event.type === "connection" && event.state === "open") {
      this.onReconnect(event.resync);
    }
    if (event.type === "turn" && event.phase === "ended") {
      this.guard(this.refreshGit());
    }
    this.reportStatus();
    this.scheduleRedraw();
  }

  /** Every change is reported, so a turn too short for a frame still shows as working, then done. */
  private reportStatus() {
    const status = programStatus(this.state, this.status.state);
    if (this.suspended || sameStatus(status, this.status)) {
      return;
    }
    this.status = status;
    this.terminal.status(status);
  }

  /**
   * The client replays missed events when it can (resync false); otherwise every transcript is fetched again, as are
   * those of sessions whose send got no reply. Actions wait until the reload is done.
   */
  private onReconnect(resync: boolean | undefined) {
    if (resync !== false) {
      this.state.timelines.clear();
    }
    for (const id of this.state.unconfirmed) {
      this.state.timelines.delete(id);
    }
    this.state.unconfirmed.clear();
    this.reviewing = false;
    this.state.syncing = true;
    this.guard(this.reload());
    if (isLaunch(this.state.focus)) {
      this.guard(this.loadCatalog());
    }
  }

  /** Reload the snapshots and the open transcript unless it is loaded. */
  private async reload() {
    this.reloads += 1;
    const run = this.reloads;
    let loaded = false;
    try {
      loaded = await this.reloadHost(run);
      if (run === this.reloads && loaded && this.state.connection === "open") {
        this.state.notice = "reconnected";
      }
    } catch (error) {
      if (run === this.reloads) {
        throw error;
      }
    } finally {
      this.endReload(run, loaded);
    }
  }

  /** The latest reload unblocks actions; a session picked while it fetched another transcript loads now. */
  private endReload(run: number, loaded: boolean) {
    if (run !== this.reloads) {
      return;
    }
    this.state.syncing = false;
    if (loaded && this.state.connection === "open") {
      this.syncSessionGit();
      this.guard(this.reloadTranscript());
      this.guard(this.loadProviders());
    }
    this.scheduleRedraw();
  }

  /** The transcript is asked for again only when it failed or the refresh changed the selection. */
  private async reloadHost(run: number) {
    await Promise.all([this.refresh(), this.refreshGit(), this.reloadTranscript()]);
    if (run !== this.reloads || this.state.connection !== "open") {
      return false;
    }
    return this.reloadTranscript();
  }

  private async reloadTranscript(): Promise<boolean> {
    const id = this.state.selected;
    if (isHostSession(id) && !this.state.timelines.get(id)?.loaded) {
      return this.loadTimeline(id);
    }
    return true;
  }

  /** Every read goes out at once and lands at once. When refreshes overlap, the latest one wins. */
  private async refresh() {
    this.refreshes += 1;
    const run = this.refreshes;
    const { listings } = this;
    const { reply, events } = await this.hear(async () => this.readSnapshot());
    if (run !== this.refreshes) {
      return;
    }
    const { sessions, ...meta } = reply;
    this.applyMeta(meta, events);
    if (listings === this.listings) {
      await this.applySessions(withChanged(sessions, events));
    }
  }

  private applyMeta({ host, ...snapshot }: HostSnapshot & { host: HostInfo }, events: PanEvent[]) {
    this.applyHostInfo(host);
    applySnapshot(this.state, snapshot, events);
    this.scheduleRedraw();
  }

  /** The reply, and the events that arrived while it was on its way. */
  private async hear<T>(read: () => Promise<T>) {
    const events: PanEvent[] = [];
    const stop = this.subscribe((heard) => heard.type === "pan" && events.push(heard.event));
    try {
      return { reply: await read(), events };
    } finally {
      stop();
    }
  }

  private async readSnapshot() {
    const [profiles, groups, prompts, amphetamine, host, sessions] = await Promise.all([
      this.client.profiles(),
      this.client.groups(),
      this.client.pending(),
      this.readAmphetamine(),
      this.client.hostInfo(),
      this.newest(this.state.selected),
    ]);
    return { profiles, groups, prompts, amphetamine, host, sessions };
  }

  private async applySessions(sessions: SessionInfo[]) {
    this.keepOrphanedDraft(sessions);
    setSessions(this.state, sessions);
    this.refreshShared();
    if (this.selectionGone(sessions)) {
      await this.select(visibleSessions(this.state)[0]?.id ?? null);
    }
    this.scheduleRedraw();
  }

  /** What the TUI's other windows and the desktop changed on this machine. */
  private refreshShared() {
    this.refreshCategories();
    this.refreshDrafts();
  }

  private refreshCategories() {
    const shared = this.host.refreshCategories?.();
    if (!shared) {
      return;
    }
    const { selected, categories } = this.state;
    Object.assign(this.state, categoryMaps(shared));
    if (selected && categories.get(selected) !== this.state.categories.get(selected)) {
      expandAncestors(this.state, selected);
    }
  }

  /** Other windows' changes to the drafts nobody edited here. */
  private refreshDrafts() {
    this.syncDraft();
    this.showDraft(() => {
      const { changed, replaced } =
        this.host.refreshDrafts?.(storeOf(this.state).drafts ?? {}) ?? {};
      for (const change of changed ?? []) {
        takeDraft(this.state, change);
      }
      for (const draft of replaced ?? []) {
        park(this.state, draft);
      }
      settleDraft(this.state);
    });
  }

  private settleComposer() {
    this.showDraft(() => settleDraft(this.state));
  }

  /**
   * The session whose text the composer holds, selected or marked, left the host's list or its archive bucket: the text
   * stays its draft and joins the history, so it never lands in the session selected next.
   */
  private keepOrphanedDraft(sessions: SessionInfo[]) {
    this.syncDraft();
    if (this.composedLeft(sessions) && this.w.composer.plainText.trim()) {
      this.showDraft(() => orphanDraft(this.state));
    }
  }

  private composedLeft(sessions: SessionInfo[]) {
    const old = this.state.sessions.find((s) => s.id === this.state.composing);
    const now = sessions.find((s) => s.id === old?.id);
    return old !== undefined && now?.archived !== old.archived;
  }

  /** The selected session left the host's list or the view; a selected category, the list. */
  private selectionGone(sessions: SessionInfo[]) {
    const id = this.state.selected;
    if (isPending(id)) {
      return false;
    }
    if (categoryOf(id) !== null) {
      return !this.listed(id ?? "");
    }
    const current = sessions.find((s) => s.id === id);
    return !current || current.archived !== (this.state.view === "archived");
  }

  /** A remote host's panchestrator defaults; the cwd stays the TUI's. */
  private applyHostInfo(host: HostInfo) {
    const supported = host.capabilities.includes("providerUpdates");
    if (supported !== this.state.providers.supported) {
      this.patchProviders({ supported });
      this.guard(this.loadProviders());
    }
    this.state.filesEnabled = host.capabilities.includes("files");
    applyExperimental(this.state, host.experimental);
    this.state.followupsEnabled = host.capabilities.includes("followups");
    if (host.capabilities.includes("bootstrap") && !this.reviewing) {
      this.guard(this.watchReviews());
    }
    if (this.state.remote) {
      this.state.panchestrator = host.panchestrator;
    }
  }

  /** The host sends worktree setup to review to the sockets registered for it. */
  private async watchReviews() {
    this.reviewing = true;
    try {
      await this.client.bootstrap({ action: "watch" });
    } catch (error) {
      this.reviewing = false;
      throw error;
    }
  }

  /** Host-changing actions wait while the host is lost or reloading; the notice says why. */
  private blocked() {
    if (hostReady(this.state)) {
      return false;
    }
    this.state.notice = blockedNotice(this.state);
    this.scheduleRedraw();
    return true;
  }

  private gated(action: Action): Action {
    return async () => (this.blocked() ? undefined : action());
  }

  /** `r`: a disconnected client dials again; a connected one refreshes. */
  private async retry() {
    if (this.state.connection === "disconnected") {
      this.client.reconnect?.();
      this.state.notice = `reconnecting to ${hostLabel(this.state)}…`;
      return;
    }
    if (!this.blocked()) {
      await Promise.all([this.refresh(), this.refreshUsage(true), this.refreshGit()]);
    }
  }

  /** What remote mode leaves out says so. */
  private unsupported(notice: string) {
    if (this.state.remote) {
      this.state.notice = notice;
    }
    return this.state.remote !== null;
  }

  private async readAmphetamine() {
    try {
      return await this.client.amphetamine();
    } catch {
      return this.state.amphetamine;
    }
  }

  private async refreshUsage(force: boolean) {
    this.state.usage = await this.client.usage(force);
    this.scheduleRedraw();
  }

  private switchTranscript(id: string | null) {
    if (id === this.state.selected) {
      return;
    }
    if (id && this.state.timelinePanel) {
      this.state.timelinePanel = new TimelinePanel();
    } else if (this.state.search || this.state.timelinePanel || this.state.files) {
      this.setFocus(this.state.focus);
    }
  }

  private applySelection(id: string | null) {
    this.refreshDrafts();
    this.cancelPendingMove();
    this.cancelRename();
    this.switchTranscript(id);
    this.showDraft(() => selectDraft(this.state, id));
    this.state.output = null;
    this.toBottom();
    if (id && !isPending(id)) {
      visit(this.state.trail, id);
    }
  }

  private async select(id: string | null) {
    this.applySelection(id);
    this.syncSessionGit();
    this.scheduleRedraw();
    if (id) {
      await this.show(id);
    }
  }

  private selectDeferred(id: string) {
    this.applySelection(id);
    const placeholder = this.deferLoading(id);
    const timer = setTimeout(() => this.flushPendingMove(), MOVE_COALESCE_MS);
    this.pendingMove = { id, timer, placeholder };
    this.scheduleRedraw();
  }

  private deferLoading(id: string) {
    if (categoryOf(id) !== null || this.state.timelines.has(id) || !hostReady(this.state)) {
      return null;
    }
    const placeholder = loadingTimeline();
    this.state.timelines.set(id, placeholder);
    return placeholder;
  }

  private cancelPendingMove() {
    const pending = this.pendingMove;
    if (!pending) {
      return;
    }
    clearTimeout(pending.timer);
    if (pending.placeholder && this.state.timelines.get(pending.id) === pending.placeholder) {
      this.state.timelines.delete(pending.id);
    }
    this.pendingMove = null;
  }

  private flushPendingMove() {
    const pending = this.pendingMove;
    if (!pending) {
      return;
    }
    this.cancelPendingMove();
    if (this.suspended || this.renderer.isDestroyed || this.state.selected !== pending.id) {
      return;
    }
    this.syncSessionGit();
    this.guard(this.show(pending.id));
    this.scheduleRedraw();
  }

  /** A session's transcript; a category's row shows its sessions, drawn from the list. */
  private async show(id: string) {
    if (isHostSession(id)) {
      await this.ensureTimeline(id);
    }
  }

  /** A selection the list stops showing: a session filed in a closed category opens it, else the top row is picked. */
  private async keepSelectionVisible() {
    const id = this.state.selected;
    if (id && !this.listed(id)) {
      expandAncestors(this.state, id);
    }
    if (!id || !this.listed(id)) {
      await this.select(visibleSessions(this.state)[0]?.id ?? null);
    }
  }

  private listed(id: string) {
    return visibleSessions(this.state).some((s) => s.id === id);
  }

  /** opt+0: "curating…" shows while the handyman works. */
  private async curateSelection() {
    const pending = curateTargets(this.client, this.state);
    this.scheduleRedraw();
    await this.apply(pending);
  }

  /** The categorized view on or off; the selection stays when it is still listed. */
  private async toggleCategorized() {
    this.state.categorized = !this.state.categorized;
    await this.keepSelectionVisible();
    this.state.notice = this.state.categorized ? "categorized view" : "all sessions";
    await this.host.saveStore(storeOf(this.state));
  }

  private async ensureTimeline(id: string) {
    const timeline = this.state.timelines.get(id);
    const session = this.state.sessions.find((s) => s.id === id);
    if (timeline?.loaded && (!hostReady(this.state) || session?.attached)) {
      setTimeline(this.state, id, timeline);
      return;
    }
    if (hostReady(this.state)) {
      await this.loadTimeline(id);
    }
  }

  /**
   * Fetch a transcript; events keep landing in the loading timeline meanwhile and are merged into the snapshot.
   * A response is dropped when a newer load (re-selection, resync) has replaced its loading timeline; a failed load
   * leaves no timeline, so the next selection or reconnect fetches it again.
   */
  private async loadTimeline(id: string): Promise<boolean> {
    const loading = loadingTimeline();
    setTimeline(this.state, id, loading);
    const fetched = await this.fetchDetail(id);
    if (this.state.timelines.get(id) !== loading) {
      return false;
    }
    this.applyFetched(id, loading, fetched);
    this.scheduleRedraw();
    return fetched.detail !== null;
  }

  private async fetchDetail(id: string) {
    try {
      return { detail: await this.client.detail(id), error: null };
    } catch (error) {
      return { detail: null, error: failureNotice(error) };
    }
  }

  private applyFetched(
    id: string,
    loading: Timeline,
    fetched: Awaited<ReturnType<TuiApp["fetchDetail"]>>,
  ) {
    if (!fetched.detail) {
      this.state.timelines.delete(id);
      this.state.notice = fetched.error;
      return;
    }
    this.storeOffer(id, fetched.detail);
    if (fetched.detail.followups) {
      loading.followups ??= fetched.detail.followups;
    }
    const live =
      fetched.detail.session.attached ||
      this.state.turns.has(id) ||
      this.state.sessions.some((s) => s.id === id && s.attached);
    if (!live && id !== this.state.selected) {
      this.state.timelines.delete(id);
      return;
    }
    setTimeline(this.state, id, withSnapshot(loading, fetched.detail.items));
  }

  private storeOffer(id: string, detail: Awaited<ReturnType<PanClient["detail"]>>) {
    if (detail.session.attached) {
      this.state.commands.set(id, detail.commands);
    }
    if (detail.models.length > 0 || detail.session.attached) {
      this.state.models.set(id, detail.models);
    }
  }

  private move(delta: number) {
    const sessions = visibleSessions(this.state);
    const index = sessions.findIndex((s) => s.id === this.state.selected);
    const next = sessions[Math.max(0, Math.min(sessions.length - 1, index + delta))];
    if (!next || next.id === this.state.selected) {
      return;
    }
    const now = Date.now();
    const rapid = this.pendingMove !== null || now - this.lastMoveAt < MOVE_REPEAT_MS;
    this.lastMoveAt = now;
    if (rapid) {
      this.selectDeferred(next.id);
    } else {
      this.guard(this.select(next.id));
    }
  }

  private retrace(delta: number) {
    const id = stepTrail(this.state, delta);
    if (id) {
      this.guard(this.select(id));
    }
  }

  private toggleMark() {
    const id = this.state.selected;
    if (!id || isPending(id)) {
      return;
    }
    const category = categoryOf(id);
    if (category !== null) {
      toggleCategoryMarks(this.state, category);
    } else if (this.state.marked.has(id)) {
      this.state.marked.delete(id);
    } else {
      this.state.marked.add(id);
    }
    this.move(1);
  }

  private async toggleChildren() {
    const id = this.state.selected;
    if (!id) {
      return;
    }
    const next = toggleChildren(this.state, id);
    if (next && next !== id) {
      await this.select(next);
    }
  }

  private toggleToolOutput() {
    const id = this.state.selected;
    if (!id) {
      return;
    }
    if (!this.state.expanded.delete(id)) {
      this.state.expanded.add(id);
    }
  }

  private markGroup() {
    const session = this.state.sessions.find((s) => s.id === this.state.selected);
    const group = this.state.groups.find((g) => g.id === session?.groupId);
    if (!group) {
      this.state.notice = "no group for this session";
      return;
    }
    this.state.marked = new Set(group.sessionIds);
    this.state.notice = `marked group (${group.sessionIds.length})`;
  }

  private switchView(view: ListView) {
    const switchedArchive = (this.state.view === "archived") !== (view === "archived");
    this.state.view = view;
    if (switchedArchive) {
      this.state.marked.clear();
    }
    return switchedArchive;
  }

  private setView(view: ListView) {
    if (this.switchView(view)) {
      this.guard(this.select(visibleSessions(this.state)[0]?.id ?? null));
    }
    if (view === "groups" && !this.state.groupCursor) {
      this.state.groupCursor = visibleGroups(this.state)[0]?.id ?? null;
    }
  }

  private markCursorGroup() {
    const group = cursorGroup(this.state);
    if (!group) {
      this.state.notice = "no groups yet";
      return;
    }
    const on = toggleGroupMarks(this.state, group);
    this.state.notice = on
      ? `marked group "${group.title}" (${group.sessionIds.length})`
      : "marks cleared";
  }

  /** Mark the group under the cursor, show its first session and focus the composer. */
  private async writeToGroup() {
    const group = cursorGroup(this.state);
    if (!group) {
      this.state.notice = "no groups yet";
      return;
    }
    this.state.marked = new Set(group.sessionIds);
    this.setFocus("composer");
    await this.select(group.sessionIds[0] ?? this.state.selected);
  }

  /** Select the next session waiting for an answer, leaving the groups view or filter if they hide it. */
  private async jumpWaiting() {
    const id = nextWaiting(this.state);
    if (!id) {
      this.state.notice = "no session is waiting for an answer";
      return;
    }
    this.parkOwnerlessDraft();
    await this.reveal(id);
  }

  /** A jump never takes along text written for no session: it goes to the history, where ↑ recalls it. */
  private parkOwnerlessDraft() {
    this.syncDraft();
    const { composing, marked } = this.state;
    const unsent = slotText(this.state);
    if (!unsent.text.trim() || composing !== NOBODY || marked.size > 0) {
      return;
    }
    this.showDraft(() => {
      park(this.state, unsent);
      editDraft(this.state, EMPTY_DRAFT);
    });
    this.state.notice = "unsent text kept in history (↑ recalls it)";
  }

  /** Selects `id` in the session list, expanding collapsed parents and dropping a filter only if needed. */
  private async reveal(id: string) {
    const archived = this.state.sessions.find((s) => s.id === id)?.archived ?? false;
    this.switchView(archived ? "archived" : "sessions");
    expandAncestors(this.state, id);
    if (!visibleSessions(this.state).some((s) => s.id === id)) {
      this.state.filter = "";
    }
    await this.select(id);
  }

  /**
   * Accepts enhanced draft, else allows the selected session's prompt, else dismisses a finished `!command`, else the
   * /ask answer.
   */
  private async okKey() {
    if (this.state.enhanced) {
      this.state.enhanced = null;
      return;
    }
    if (this.state.shownReview) {
      return this.answerReview("approve");
    }
    await this.okHeld();
  }

  private async okHeld() {
    if (this.dismissShell()) {
      return;
    }
    if (this.blocked()) {
      return;
    }
    const answer = this.shownAnswer();
    if (selectedPrompt(this.state) || !answer) {
      return this.quickAnswer("y");
    }
    await this.settle(answer, async (id) => this.client.discard(id));
  }

  /** Restores original draft when enhanced panel is open, else denies the selected session's prompt. */
  private async denyKey() {
    if (this.state.enhanced) {
      this.showDraft(() => undoEnhancement(this.state));
      return;
    }
    if (this.state.shownReview) {
      return this.answerReview("cancel");
    }
    if (!this.blocked()) {
      await this.quickAnswer("n");
    }
  }

  private shownReview() {
    return this.state.reviews.find(({ id }) => id === this.state.shownReview?.id);
  }

  /** The screen shows all of the setup, or it was opened there. */
  private reviewSeen(id: string) {
    const { shownReview, output } = this.state;
    if (!this.painted || this.painted.review !== shownReview) {
      return false;
    }
    return shownReview?.whole || (output?.review === id && this.painted.output === output);
  }

  private unseenNotice(id: string) {
    if (this.state.output?.review !== id) {
      return `${this.state.bindings.hint("prompt.continue", true)} shows the whole setup`;
    }
    return "the terminal is too small to show the setup";
  }

  /** A key meant for a review the host closed since the last draw does nothing. */
  private async answerReview(action: "approve" | "cancel") {
    const review = this.shownReview();
    if (!review || this.answering || this.blocked()) {
      return;
    }
    if (action === "approve" && !this.reviewSeen(review.id)) {
      this.state.notice = this.unseenNotice(review.id);
      return;
    }
    await this.sendAnswer(action, review.id);
  }

  /** The review stays until the host has the answer. */
  private async sendAnswer(action: "approve" | "cancel", id: string) {
    this.answering = true;
    try {
      await this.client.bootstrap({ action, id });
      applyEvent(this.state, { type: "bootstrap", id, project: null });
      this.scheduleRedraw();
    } finally {
      this.answering = false;
    }
  }

  /** Takes `answer` off the queue while `act` runs on its session; it comes back if `act` fails. */
  private async settle(answer: Answer, act: (id: string) => Promise<unknown>) {
    this.state.answers = this.state.answers.filter((a) => a !== answer);
    this.scheduleRedraw();
    try {
      await (answer.result.id ? act(answer.result.id) : undefined);
    } catch (error) {
      this.state.answers.unshift(answer);
      throw error;
    }
  }

  /** The /ask answer above the composer; a prompt of the selected session or a `!command` hides it. */
  private shownAnswer() {
    return selectedPrompt(this.state) || this.state.shell ? undefined : this.state.answers[0];
  }

  /** A finished `!command` shown above the composer goes; false when none is shown. */
  private dismissShell() {
    if (selectedPrompt(this.state) || !this.state.shell || this.state.shell.running) {
      return false;
    }
    this.state.shell = null;
    return true;
  }

  /** opt+o: a setup review or the shown `!command`'s output in the transcript's place, else the /ask answer's session joins the list. */
  private async expandOrKeep() {
    const review = this.shownReview();
    if (review) {
      this.state.output = { text: setupText(review.project), raw: true, review: review.id };
    } else {
      await this.expandHeld();
    }
  }

  private async expandHeld() {
    if (this.state.enhanced || selectedPrompt(this.state)) {
      return;
    }
    const { shell } = this.state;
    if (shell) {
      if (!shell.running && shellBody(shell).length > 0) {
        this.state.output = { text: shellText(shell), raw: true };
      }
      return;
    }
    if (!this.blocked()) {
      await this.keepAnswer();
    }
  }

  /** The shown /ask answer's session joins the list; returns its id. */
  private async keepAnswer() {
    const answer = this.shownAnswer();
    const id = answer?.result.id;
    if (!answer || !id) {
      return null;
    }
    await this.settle(answer, async () => this.client.keep(id));
    await this.refresh();
    return id;
  }

  private async openAnswer() {
    const id = await this.keepAnswer();
    if (id) {
      await this.reveal(id);
    }
  }

  /** Answers still shown when pan quits go like dismissed ones. */
  private async discardAnswers() {
    const ids = this.state.answers.flatMap((a) => (a.result.id ? [a.result.id] : []));
    this.state.answers = [];
    await Promise.allSettled(ids.map(async (id) => this.client.discard(id)));
  }

  private async quickAnswer(key: QuickKey) {
    await this.apply(answerPrompt(this.client, this.state, (options) => quickOption(options, key)));
  }

  private async onKey(key: KeyEvent) {
    this.syncDraft();
    this.emit({ type: "interact" });
    if (this.state.renaming) {
      return this.onRenameKey(key);
    }
    const pressed = stroke(key);
    const id = this.state.bindings.action(pressed, Boolean(this.state.timelinePanel));
    const overlay = this.overlayAction(key, pressed, id);
    if (overlay) {
      return overlay();
    }
    const action = this.launchAction(key) ?? this.boundAction(pressed, id);
    return action ? this.runKeyAction(key, action) : this.onPlainKey(key);
  }

  /** Of the cmd keys pan has only copy; a focused text field takes the rest. */
  private async onCmdKey(key: KeyEvent) {
    if (key.name === "c") {
      this.copySelected();
    }
    if (key.name === "c" || pickedMessage(this.state)) {
      key.preventDefault();
    }
  }

  private overlayAction(key: KeyEvent, pressed: string, id?: Command): Action | null {
    if (this.swarm) {
      return async () => this.swarmKey(key, pressed);
    }
    const { files, search, timelinePanel, settings, profilePick } = this.state;
    if (files) {
      return async () => this.onFilesKey(key, files, pressed, id);
    }
    if (search) {
      return () => this.onSearchKey(key, search, globalKey(pressed) && id === "prompt.history");
    }
    if (settings || profilePick !== null) {
      return pressed === "ctrl+c" ? async () => this.quit() : async () => this.onPlainKey(key);
    }
    return timelinePanel
      ? async () => this.timelineKey(key, pressed, id)
      : this.queueAction(key, pressed);
  }

  private queueAction(key: KeyEvent, pressed: string): Action | null {
    const { queuePanel, mentions } = this.state;
    if (queuePanel?.edit) {
      return pressed === "escape" && !mentions.length
        ? async () => this.runKeyAction(key, () => this.closeQueue())
        : null;
    }
    const picked = pickedMessage(this.state);
    return picked && !globalKey(pressed)
      ? async () => this.runKeyAction(key, async () => this.onQueueKey(pressed, picked))
      : null;
  }

  private async onQueueKey(pressed: string, { message, index }: PickedMessage) {
    const action = QUEUE_KEYS[pressed];
    if (action === "previous" || action === "next") {
      pickMessage(this.state, index + (action === "next" ? 1 : -1));
    } else if (action === "edit") {
      this.setFocus("composer");
      this.showDraft(() => editQueued(this.state, message, index));
    } else if (action === "close") {
      this.closeQueue();
    } else if (action && !this.blocked()) {
      pickMessage(this.state, index);
      await this.changeQueue(message, action);
    }
  }

  private async changeQueue(
    { id: messageId, text, images }: QueuedMessage,
    action: "up" | "down" | "steer" | "remove" | "resume",
  ) {
    const id = this.state.selected;
    if (!id) {
      return;
    }
    await this.client.updateQueue(action === "resume" ? { id, action } : { id, messageId, action });
    if (action === "remove") {
      remember(this.state, attachPaths({ text, attachments: [] }, images ?? []));
      this.state.notice = "removed (↑ recalls it)";
    }
  }

  private closeQueue() {
    this.showDraft(() => closeQueue(this.state));
    this.scheduleRedraw();
  }

  private toggleQueue() {
    if (this.state.queuePanel) {
      this.closeQueue();
    } else {
      openQueue(this.state);
    }
  }

  private async saveQueued(edit: QueuedMessage) {
    const { text, images } = prepareSend(this.state.draft);
    if (images?.length) {
      this.state.notice = "a queued message takes no new images";
      this.scheduleRedraw();
    } else if (!this.submitting && !this.blocked()) {
      this.submitting = true;
      try {
        await this.sendEdit({ ...edit, text });
      } finally {
        this.submitting = false;
      }
    }
  }

  private async sendEdit({ id: messageId, text }: QueuedMessage) {
    const { selected: id, queuePanel } = this.state;
    if (!id) {
      return;
    }
    await this.client.updateQueue({ id, messageId, action: "edit", text });
    if (this.state.queuePanel === queuePanel) {
      this.showDraft(() => endQueueEdit(this.state));
    }
    this.scheduleRedraw();
  }

  private async runKeyAction(key: KeyEvent, action: Action) {
    key.preventDefault();
    await action();
    this.scheduleRedraw();
  }

  private listFocused() {
    const { focus, settings, profilePick } = this.state;
    return focus === "list" && !settings && profilePick === null;
  }

  private boundAction(pressed: string, id: Command | undefined) {
    if (pressed === "ctrl+c") {
      return async () => this.quit();
    }
    const list = this.listFocused();
    if (!id || (!list && !globalKey(pressed))) {
      return undefined;
    }
    if (this.state.view === "groups" && list) {
      return this.groupActions[id] ?? this.actions[id];
    }
    return this.actions[id];
  }

  private async swarmKey(key: KeyEvent, pressed: string) {
    key.preventDefault();
    const picked = this.swarm?.key(pressed);
    if (picked !== null) {
      this.swarm = null;
      if (picked) {
        await this.reveal(picked);
      }
    }
    this.scheduleRedraw();
  }

  private async timelineKey(key: KeyEvent, pressed: string, id?: Command) {
    key.preventDefault();
    if (pressed === "escape" || pressed === "ctrl+c") {
      return this.toggleTimeline();
    }
    if (id) {
      await this.actions[id]();
      this.drawTimeline();
    }
  }

  private launchAction(key: KeyEvent) {
    if (!(key.meta || key.hyper) || !isLaunch(this.state.focus)) {
      return undefined;
    }
    const steps = this.state.focus === "new" ? this.profileSteps : this.launchSteps;
    return this.workerAction(key) ?? this.tuneAction(key) ?? steps[arrowName(key)];
  }

  private workerAction(key: KeyEvent) {
    const worker = key.meta && !key.ctrl && /^[1-9]$/u.test(key.name);
    return worker && this.state.focus === "orchestrate"
      ? () => this.toggleWorker(Number(key.name) - 1)
      : undefined;
  }

  /** ⌥⇧ and an arrow; a hyper key sent as all four modifiers steps the profile. */
  private tuneAction(key: KeyEvent) {
    const tunes = key.meta && key.shift && !key.ctrl && !key.hyper;
    return tunes ? this.tuneSteps[key.name] : undefined;
  }

  private toggleWorker(index: number) {
    if (this.state.profiles[index]) {
      this.state.notice = toggleAllowedProfile(this.state, index)
        ? ""
        : "at least one profile must stay allowed";
    }
  }

  /** The clipboard's image goes with the next message. */
  private async pasteImage() {
    if (this.unsupported("clipboard images are not supported in remote mode")) {
      return;
    }
    const owner = this.state.composing;
    const path = await this.terminal.clipboardImage();
    if (path) {
      this.attachTo(owner, [path]);
    } else {
      this.state.notice = "no image in the clipboard";
    }
  }

  /** A drop of files on this machine attaches them; any other paste, and every paste over SSH, is text. */
  private onPaste(event: PasteEvent) {
    this.syncDraft();
    this.emit({ type: "interact" });
    const paths = this.state.remote ? null : droppedFiles(decodePasteBytes(event.bytes));
    if (!paths) {
      return;
    }
    event.preventDefault();
    this.attachTo(this.state.composing, paths);
    this.scheduleRedraw();
  }

  private attachTo(owner: string, paths: string[]) {
    if (owner === this.state.composing) {
      this.setDraft(attachPaths(this.state.draft, paths));
    } else if (owner !== NOBODY) {
      this.showDraft(() => editSlot(this.state, owner, (draft) => attachPaths(draft, paths)));
      this.saveDraftsSoon();
    } else {
      this.state.notice = "image not attached: the selection changed";
    }
  }

  private async cyclePermissions() {
    const mode = nextPermissionMode(shownPermissions(this.state));
    if (this.state.focus === "new") {
      this.state.permissions = mode;
      return;
    }
    if (this.state.focus === "orchestrate") {
      this.state.orchestratePermissions = mode;
      return;
    }
    if (!this.blocked()) {
      await this.apply(setPermissions(this.client, this.state, mode));
    }
  }

  private readonly profileSteps: Actions = {
    left: () => stepLaunchProfile(this.state, -1),
    right: () => stepLaunchProfile(this.state, 1),
  };

  private readonly tuneSteps: Actions = {
    left: () => stepTuning(this.state, "model", -1),
    right: () => stepTuning(this.state, "model", 1),
    up: () => stepTuning(this.state, "effort", 1),
    down: () => stepTuning(this.state, "effort", -1),
  };

  private readonly launchSteps: Actions = {
    ...this.profileSteps,
    up: () => stepMaxAgents(this.state, 1),
    down: () => stepMaxAgents(this.state, -1),
  };

  private readonly navigation = {
    "session.back": () => this.retrace(-1),
    "session.next": () => this.move(1),
    "session.previous": () => this.move(-1),
    "session.forward": () => this.retrace(1),
  };

  private readonly promptActions = {
    "prompt.accept": async () => this.okKey(),
    "prompt.deny": async () => this.denyKey(),
    "prompt.history": () => this.openSearch("history"),
    "prompt.queue": () => this.toggleQueue(),
    "prompt.attach": async () => this.pasteImage(),
    "prompt.selectAll": () => this.w.composer.selectAll(),
    "prompt.copy": () => this.copySelected(),
    "prompt.enhance": this.gated(async () => this.enhanceDraft()),
    "prompt.continue": async () => this.expandOrKeep(),
    "prompt.open": this.gated(async () => this.openAnswer()),
    "prompt.chestrator": () => this.toggleOrchestrate(),
    "prompt.permissions": async () => this.cyclePermissions(),
    "prompt.command": () => this.startCommand(),
  };

  private async toggleArchive() {
    if (isLaunch(this.state.focus)) {
      return;
    }
    const ids = targets(this.state);
    if (ids.length === 0) {
      return;
    }
    const archived = this.state.view !== "archived";
    const before = visibleSessions(this.state);
    const prevSelected = this.state.selected;
    try {
      const affected = await this.client.archive({ ids, archived });
      await this.finishArchive(affected, archived, before, prevSelected);
    } catch (error) {
      this.state.notice = failureNotice(error);
    }
  }

  private async finishArchive(
    affected: string[],
    archived: boolean,
    before: SessionInfo[],
    prevSelected: string | null,
  ) {
    const hidden = new Set(affected);
    for (const id of hidden) {
      this.state.marked.delete(id);
    }
    this.state.sessions = this.state.sessions.map((s) =>
      hidden.has(s.id) ? { ...s, archived } : s,
    );
    if (prevSelected && hidden.has(prevSelected)) {
      await this.select(neighbourAfter(before, prevSelected, hidden));
    }
    await this.keepSelectionVisible();
    this.state.notice = `${archived ? "archived" : "unarchived"} ${affected.length}`;
  }

  private async enhanceDraft() {
    const original = this.w.composer.plainText;
    if (this.state.focus !== "composer" || !original.trim()) {
      return;
    }
    const target = this.state.selected;
    this.state.notice = "enhancing prompt…";
    await this.runEnhance(original, this.state.cwd, target);
  }

  private async runEnhance(original: string, cwd: string, target: string | null) {
    this.state.handymanBusy += 1;
    this.scheduleRedraw();
    try {
      const enhanced = await this.client.enhance({ draft: original, cwd });
      this.applyEnhanced(enhanced, original, target);
    } catch (error) {
      this.state.notice = error instanceof Error ? error.message : String(error);
    } finally {
      this.state.handymanBusy -= 1;
      this.scheduleRedraw();
    }
  }

  private applyEnhanced(enhanced: string, original: string, target: string | null) {
    if (!enhanced) {
      return;
    }
    if (this.state.selected !== target || this.w.composer.plainText !== original) {
      this.state.notice = "draft changed while enhancing";
      return;
    }
    const next = syncAttachments(this.state.draft, enhanced);
    this.showDraft(() => enhanceDraft(this.state, next));
    this.state.notice = "";
  }

  private toggleOrchestrate() {
    this.setFocus(this.state.focus === "orchestrate" ? "list" : "orchestrate");
  }

  /** The composer's selection, else the screen's. */
  private copySelected() {
    const draft = this.w.composer.hasSelection() ? this.w.composer.getSelectedText() : "";
    const selection = this.renderer.getSelection();
    const text = draft || (selection ? cleanSelectionText(selection, this.w.log) : "");
    if (text) {
      this.copy(text);
      this.renderer.clearSelection();
    }
  }

  /** A finished drag (over the transcript, say) copies what it selected. */
  private copySelection(selection: Selection) {
    const text = cleanSelectionText(selection, this.w.log);
    if (text) {
      this.copy(text);
    }
  }

  private copy(text: string) {
    const copied = this.renderer.copyToClipboardOSC52(text);
    this.state.notice = copied
      ? `copied ${text.length} chars`
      : "this terminal takes no clipboard writes";
    this.scheduleRedraw();
  }

  private async onPlainKey(key: KeyEvent) {
    if (this.state.settings) {
      return this.onSettingsKey(key, this.state.settings);
    }
    if (this.state.profilePick !== null) {
      const action = this.pickerAction(key);
      return action
        ? this.runKeyAction(key, action)
        : this.onProfileKey(key, this.state.profilePick);
    }
    if (key.name === "escape" && this.escape()) {
      key.preventDefault();
      return undefined;
    }
    if (this.state.focus !== "list") {
      return this.onComposerKey(key);
    }
    return this.leaveView(key);
  }

  private leaveView(key: KeyEvent) {
    if (key.name === "escape" && this.state.view !== "sessions") {
      this.setView("sessions");
      this.scheduleRedraw();
    }
  }

  /** The launch keys that stay on while profiles are picked. */
  private pickerAction(key: KeyEvent) {
    return this.state.bindings.action(stroke(key), false) === "prompt.permissions"
      ? this.promptActions["prompt.permissions"]
      : this.tuneAction(key);
  }

  private onProfileKey(key: KeyEvent, index: number) {
    key.preventDefault();
    const { profiles } = this.state;
    const name = keyName(key);
    if (["tab", "return", "kpenter", "linefeed", "escape"].includes(name)) {
      return this.setFocus(this.state.focus);
    }
    if (name === "left" || name === "h") {
      this.state.profilePick = (index + profiles.length - 1) % profiles.length;
    } else if (name === "right" || name === "l") {
      this.state.profilePick = (index + 1) % profiles.length;
    } else {
      this.pickProfile(name, index);
    }
    this.scheduleRedraw();
  }

  private pickProfile(name: string, index: number) {
    const { profiles, focus } = this.state;
    const profile = profiles[index];
    if (focus === "new" && profile && name === "space") {
      toggleNewProfile(this.state, profile);
    } else if (focus === "orchestrate" && name === "space") {
      this.toggleWorker(index);
    } else if (focus === "orchestrate" && name === "a") {
      this.state.orchestrateAllowedProfiles = profiles;
      this.state.notice = "";
    }
  }

  /**
   * Keys the composer doesn't get: tab completes a command name (an empty composer leaves), ← leaves an empty
   * composer, ↑ on the first line and ↓ on the last recall sent lines; elsewhere they move the cursor.
   */
  private onComposerKey(key: KeyEvent) {
    const { row } = this.w.composer.logicalCursor;
    const last = this.w.composer.lineCount - 1;
    const empty = this.w.composer.plainText === "";
    const actions: Actions = {
      tab: () => this.complete(),
      escape: () => (this.state.mentions.length ? this.dismissMentions() : this.setFocus("list")),
      ...(empty ? { left: () => this.setFocus("list") } : {}),
      ...(row === 0 ? { up: () => this.stepHistory(-1) } : {}),
      ...(row === last ? { down: () => this.stepHistory(1) } : {}),
    };
    const action = actions[key.name];
    if (action) {
      key.preventDefault();
      action();
    }
  }

  private pickProfiles() {
    if (!this.state.profiles.length || this.state.enhanced || selectedPrompt(this.state)) {
      return;
    }
    this.state.profilePick = 0;
    this.w.composer.blur();
    this.scheduleRedraw();
  }

  private complete() {
    const { focus } = this.state;
    const draft = this.w.composer.plainText;
    if (focus !== "orchestrate" && (this.cycle || mentionAt(draft, this.caret()))) {
      return this.guard(this.completeMention());
    }
    const completed = completeSlash(draft, composerOffer(this.state));
    if (completed !== null) {
      this.setDraft(completed);
    } else if (isLaunch(focus)) {
      this.pickProfiles();
    } else if (!draft) {
      this.setFocus("list");
    }
  }

  private stepHistory(delta: number) {
    this.showDraft(() => recallLine(this.state, this.state.history.at + delta));
  }

  private caret() {
    const { row, col } = this.w.composer.logicalCursor;
    const lines = this.w.composer.plainText.split("\n");
    const start = row ? lines.slice(0, row).join("\n").length + 1 : 0;
    return start + splitCells(lines[row] ?? "", col)[0].length;
  }

  private updateMentions() {
    if (this.state.focus !== "composer" && this.state.focus !== "new") {
      return;
    }
    const cursor = this.caret();
    if (this.cycle?.cursor === cursor) {
      return;
    }
    this.dismissMentions();
    if (this.state.filesEnabled && mentionAt(this.state.draft.text, cursor)) {
      this.guard(this.findMentions(cursor));
    }
  }

  private async findMentions(cursor: number) {
    const { draft } = this.state;
    const cwd = composerCwd(this.state);
    const paths = await this.files.load(this.client, cwd);
    if (
      this.renderer.isDestroyed ||
      draft !== this.state.draft ||
      cwd !== composerCwd(this.state) ||
      this.caret() !== cursor
    ) {
      return;
    }
    const mention = mentionAt(draft.text, cursor);
    this.state.mentions = mention ? fileMatches(paths, mention.prefix) : [];
    this.scheduleRedraw();
  }

  private dismissMentions() {
    this.cycle = null;
    this.state.mentions = [];
    this.state.mentionPick = null;
    this.scheduleRedraw();
  }

  private async completeMention() {
    if (this.cycle) {
      const { index, paths } = this.cycle;
      this.insertMention({ ...this.cycle, index: (index + 1) % paths.length });
      return;
    }
    const cursor = this.caret();
    const { draft } = this.state;
    const mention = mentionAt(draft.text, cursor);
    if (!mention || !this.state.filesEnabled) {
      return;
    }
    await this.findMentions(cursor);
    if (draft === this.state.draft && !this.renderer.isDestroyed && cursor === this.caret()) {
      this.insertMention({ cursor, start: mention.start, paths: this.state.mentions, index: 0 });
    }
  }

  /** Several matches stay listed, the inserted one picked, until typing, esc or sending ends the cycle. */
  private insertMention(cycle: MentionCycle) {
    const { cursor, start, paths, index } = cycle;
    const path = paths[index];
    if (!path) {
      return;
    }
    const next = applyMention(this.state.draft.text, { start, end: cursor }, path);
    this.setDraft(next.text);
    this.placeCaret(next.text, next.cursor);
    this.cycle = { ...cycle, cursor: next.cursor };
    if (paths.length > 1) {
      this.state.mentions = paths;
      this.state.mentionPick = index;
    }
  }

  private placeCaret(text: string, offset: number) {
    const lines = text.slice(0, offset).split("\n");
    this.w.composer.setCursor(lines.length - 1, cells(lines.at(-1) ?? ""));
  }

  /** An edit made for the user. */
  private setDraft(value: string | SavedDraft) {
    const draft = typeof value === "string" ? syncAttachments(this.state.draft, value) : value;
    this.cycle = null;
    if (draft !== this.state.draft) {
      this.changeDraft(() => editDraft(this.state, draft), false);
    }
    this.renderDraft();
  }

  /** Runs a change of whose text the composer shows. */
  private showDraft(change: () => unknown) {
    if (this.changeDraft(change, false)) {
      this.renderDraft();
    }
  }

  private renderDraft() {
    this.writeDraft(this.state.draft);
    this.w.composer.gotoBufferEnd();
    this.updateMentions();
  }

  private writeDraft(draft: SavedDraft) {
    this.written = draft;
    this.w.composer.setText(draft.text);
    this.highlightAttachments(draft);
  }

  private highlightAttachments(draft: SavedDraft) {
    const { composer } = this.w;
    composer.clearAllHighlights();
    for (const range of attachmentRanges(draft)) {
      composer.addHighlightByCharRange({
        start: highlightOffset(composer, range.start),
        end: highlightOffset(composer, range.end),
        styleId: this.tags[range.kind],
      });
    }
  }

  private syncDraft() {
    this.typedDraft(this.w.composer.plainText);
    this.settleComposer();
  }

  private typedDraft(text: string) {
    if (text === this.written.text) {
      return;
    }
    const next = syncAttachments(this.state.draft, text);
    this.written = next;
    this.changeDraft(() => editDraft(this.state, next), true);
    if (next.text !== text) {
      const caret = this.caret();
      this.renderDraft();
      this.placeCaret(next.text, cutStart(text, next.text, caret));
    } else {
      this.highlightAttachments(next);
    }
    this.updateMentions();
  }

  /** Whether the composer has to show another text after `change`, or after a command that changed it. */
  private changeDraft(change: () => unknown, typed: boolean) {
    const { draft, composing } = this.state;
    change();
    const stale = this.written !== this.state.draft;
    if (!stale && draft === this.state.draft && composing === this.state.composing) {
      return false;
    }
    this.cycle = null;
    this.saveDraftsSoon();
    this.emit({ type: "draft", typed });
    this.scheduleRedraw();
    return stale;
  }

  private saveDraftsSoon() {
    clearTimeout(this.draftTimer);
    this.draftTimer = setTimeout(() => {
      this.draftTimer = undefined;
      this.guard(this.saveDrafts());
    }, 250);
  }

  /** A save may have replaced a draft another window wrote at the same time: the refresh brings that back. */
  private async saveDrafts() {
    await this.host.saveStore(storeOf(this.state));
    if (!this.renderer.isDestroyed) {
      this.refreshDrafts();
    }
  }

  /** Closing expanded shell output consumes esc. Closing help also lets the focused pane handle it. */
  private escape() {
    const { output, shell, focus, enhanced } = this.state;
    if (output) {
      this.closeOutput();
      return output.raw === true;
    }
    if (!shell || isLaunch(focus) || enhanced || selectedPrompt(this.state)) {
      return false;
    }
    if (shell.running) {
      this.guard(this.client.cancelShell(shell.id));
    } else {
      this.state.shell = null;
      this.scheduleRedraw();
    }
    return true;
  }

  private closeOutput() {
    if (this.state.output !== null) {
      this.state.output = null;
      this.scheduleRedraw();
    }
  }

  /** New worktree setup to approve, or a new prompt the user may not be looking at. */
  private wantsBell(event: PanEvent) {
    if (event.type === "bootstrap") {
      return event.project !== null && !this.state.reviews.some(({ id }) => id === event.id);
    }
    return event.type === "prompt" && this.unseenPrompt(event.prompt);
  }

  /** Another session's, or the composer isn't in use. */
  private unseenPrompt(prompt: PendingPrompt) {
    const known = this.state.prompts.some((p) => samePrompt(p, prompt.sessionId, prompt.id));
    const seen =
      prompt.sessionId === this.state.selected &&
      this.state.focus === "composer" &&
      !this.state.search &&
      !this.state.timelinePanel &&
      !this.state.files;
    return !known && !seen;
  }

  /** Between frames, so the bell never lands inside the renderer's output. */
  private async ring() {
    await this.renderer.idle();
    if (!this.renderer.isDestroyed) {
      this.terminal.bell();
    }
  }

  private readonly sessionActions = {
    "session.rename": () => this.startRename(),
    "session.mark": () => this.toggleMark(),
    "session.markGroup": () => this.markGroup(),
    "session.clearMarks": () => {
      this.state.marked.clear();
      this.refreshDrafts();
    },
    "session.toggleChildren": async () => this.toggleChildren(),
    "session.archive": this.gated(async () => this.toggleArchive()),
    "session.curate": this.gated(async () => this.curateSelection()),
    "session.waiting": async () => this.jumpWaiting(),
    "session.stop": this.gated(async () =>
      this.withSelected(async (id) => this.client.interrupt(id)),
    ),
    "session.release": this.gated(async () =>
      this.withSelected(async (id) => this.client.release(id)),
    ),
    "session.terminal": async () => this.openNative(),
    "session.rex": async () => this.openBeside(),
    "session.refresh": async () => this.retry(),
    "session.search": async () => this.searchTranscripts(),
  };

  private readonly timelineActions = {
    "timeline.previous": () => this.state.timelinePanel?.move(-1),
    "timeline.next": () => this.state.timelinePanel?.move(1),
    "timeline.first": () => this.state.timelinePanel?.move(-Infinity),
    "timeline.last": () => this.state.timelinePanel?.move(Infinity),
    "timeline.pageUp": () => this.state.timelinePanel?.page(-1),
    "timeline.pageDown": () => this.state.timelinePanel?.page(1),
    "timeline.toggle": () => this.state.timelinePanel?.toggle(),
    "timeline.copy": () => {
      const text = this.state.timelinePanel?.selectedText();
      if (text) {
        this.copy(text);
      }
    },
    "timeline.tools": () => this.state.timelinePanel?.toggleTools(),
    "timeline.close": () => this.toggleTimeline(),
  };

  private readonly actions: Record<Command, Action> = {
    ...this.navigation,
    ...this.promptActions,
    ...this.sessionActions,
    ...this.timelineActions,
    "session.write": () => this.setFocus("composer"),
    "view.focusPrompt": () => this.setFocus("composer"),
    "view.filter": () => this.startFilter(),
    "view.groups": () => this.setView(this.state.view === "groups" ? "sessions" : "groups"),
    "view.categories": async () => this.state.view === "sessions" && this.toggleCategorized(),
    "view.archived": () => this.setView(this.state.view === "archived" ? "sessions" : "archived"),
    "view.usage": () => {
      this.state.usageView = NEXT_USAGE_VIEW[this.state.usageView];
    },
    "view.files": () => this.showFiles(),
    "thread.find": () => this.openSearch("find"),
    "thread.timeline": () => this.toggleTimeline(),
    "thread.expand": () => this.toggleToolOutput(),
    "thread.copy": async () => this.apply(runComposer(this.client, this.state, "/copy")),
    "thread.pageDown": () => this.w.scroll.scrollBy(this.renderer.height / 2),
    "thread.pageUp": () => this.w.scroll.scrollBy(-this.renderer.height / 2),
    "thread.first": () => this.w.scroll.scrollTo(0),
    "thread.latest": () => this.toBottom(),
    "settings.open": this.gated(async () =>
      this.apply(runComposer(this.client, this.state, "/settings")),
    ),
    "settings.keybindings": async () => this.editBindings(),
    "help.open": async () =>
      this.state.output === null
        ? this.apply(runComposer(this.client, this.state, "/help"))
        : this.closeOutput(),
    "app.quit": async () => this.quit(),
  };

  private readonly groupActions: Partial<Record<Command, Action>> = {
    "session.next": () => moveGroupCursor(this.state, 1),
    "session.previous": () => moveGroupCursor(this.state, -1),
    "session.mark": () => this.markCursorGroup(),
    "session.write": async () => this.writeToGroup(),
  };

  private startRename() {
    const { selected, view, settings, focus } = this.state;
    if (!selected || isPending(selected) || view === "groups" || settings || isLaunch(focus)) {
      return;
    }
    const category = categoryOf(selected);
    if (category === null && this.blocked()) {
      return;
    }
    this.editName(selected, category);
  }

  private editName(selected: string, category: string | null) {
    this.setFocus("list");
    this.state.renaming = selected;
    const input = this.w.rename;
    const session = this.state.sessions.find((row) => row.id === selected);
    input.value = category ?? session?.name ?? "";
    this.redraw();
    if (input.visible) {
      input.focus();
      input.selectAll();
    }
  }

  private cancelRename() {
    if (this.state.renaming) {
      this.state.renaming = null;
      this.w.rename.blur();
      this.w.rename.visible = false;
      this.scheduleRedraw();
    }
  }

  private async onRenameKey(key: KeyEvent) {
    const save = ["return", "kpenter", "linefeed"].includes(key.name);
    if (save || key.name === "escape" || (key.ctrl && key.name === "c")) {
      key.preventDefault();
      const name = this.w.rename.value.trim();
      this.cancelRename();
      if (save && (categoryOf(this.state.selected) !== null || !this.blocked())) {
        await this.apply(renameCmd(this.client, this.state, name));
      }
    }
  }

  private showFiles() {
    if (this.state.settings || this.blocked()) {
      return;
    }
    this.closeOutput();
    this.state.timelinePanel = null;
    this.w.composer.blur();
    const session = composerSession(this.state)?.id ?? "";
    this.updateFiles(openFiles(composerCwd(this.state), session));
  }

  private updateFiles(panel: FilesPanel | null) {
    if (!panel) {
      return this.setFocus(this.state.focus);
    }
    if (panel === this.state.files) {
      return;
    }
    this.state.notice = "";
    this.state.files = panel;
    this.scheduleRedraw();
    if (panel.loading) {
      this.guard(this.loadFiles(panel));
    }
  }

  private async loadFiles(panel: FilesPanel) {
    const loaded = await readFiles(this.client, panel);
    if (this.state.files !== panel) {
      return;
    }
    if (typeof loaded === "string") {
      this.state.notice = loaded;
      return this.setFocus(this.state.focus);
    }
    this.updateFiles(loaded);
  }

  private async onFilesKey(key: KeyEvent, panel: FilesPanel, pressed: string, id?: Command) {
    key.preventDefault();
    if (pressed === "ctrl+c" || id === "view.files") {
      return this.setFocus(this.state.focus);
    }
    if (hasModifier(key)) {
      return;
    }
    const name = keyName(key);
    if (name === "o" && !panel.loading && checkedOut(panel)) {
      return this.editSelection(panel);
    }
    this.updateFiles(filesKey(panel, name, this.filesSize));
  }

  private async editSelection(panel: FilesPanel) {
    if (!this.unsupported("editor is not supported in remote mode")) {
      const entry = editorEntry(panel);
      const target = path.join(panel.cwd, entry.path);
      this.state.notice = entry.directory
        ? await this.openEditor(target)
        : await this.openEditorFile(target);
    }
    this.scheduleRedraw();
  }

  private toggleTimeline() {
    if (this.state.timelinePanel) {
      return this.setFocus(this.state.focus);
    }
    if (this.state.settings || !this.hasTranscript()) {
      return;
    }
    this.closeOutput();
    this.w.composer.blur();
    this.state.timelinePanel = new TimelinePanel();
    this.redraw();
  }

  private hasTranscript() {
    return Boolean(this.state.selected) && categoryOf(this.state.selected) === null;
  }

  private async searchTranscripts() {
    const host = await this.client.hostInfo();
    if (host.capabilities.includes("transcriptSearch")) {
      this.openSearch("search");
    } else {
      this.state.notice = "this host cannot search transcripts";
      this.scheduleRedraw();
    }
  }

  private openSearch(mode: SearchMode | TranscriptSearch["mode"], query = "") {
    if (this.state.settings || (mode === "find" && !this.hasTranscript())) {
      return;
    }
    this.closeOutput();
    this.redraw();
    this.w.composer.blur();
    const { bar, label, input } = this.w.search;
    bar.visible = true;
    label.content = ` ${mode} › `;
    input.value = query;
    this.state.search =
      mode === "search"
        ? new TranscriptSearch()
        : new Search(mode, this.w.log.content, this.transcriptLoaded());
    this.updateSearch();
    input.focus();
  }

  /** Typing lets go of the message a search hit opened find at. */
  private editSearch() {
    this.found = null;
    this.updateSearch();
  }

  private historyLines() {
    return this.state.history.lines.map(({ text }) => text);
  }

  private updateSearch() {
    const { search } = this.state;
    if (search?.mode === "search") {
      clearTimeout(this.hitsTimer);
      this.hitsTimer = setTimeout(() => this.guard(this.loadHits(search)), HITS_DELAY_MS);
    } else if (search) {
      search.update(this.w.search.input.value, this.historyLines());
    }
    if (search) {
      this.showMatch(search);
    }
  }

  private async loadHits(search: TranscriptSearch) {
    const settled = await search.load(this.client, this.w.search.input.value);
    if (settled && this.state.search === search) {
      this.showMatch(search);
    }
  }

  /** The newest sessions, and `keep` with them however old it is. */
  private async newest(keep: string | null) {
    return this.client.sessions({ limit: LISTED, ...(keep && !isPending(keep) ? { keep } : {}) });
  }

  /** Lists a session older than the listed ones; a refresh under way asked without it, so its list is dropped. */
  private async listSession(id: string) {
    if (this.state.sessions.some((s) => s.id === id)) {
      return;
    }
    const { reply, events } = await this.hear(async () => this.newest(id));
    this.listings += 1;
    setSessions(this.state, withChanged(reply, events));
  }

  /**
   * The hit's session, its transcript in find at the message the hit came from; dropped when the user picks
   * another session or hit meanwhile, or the transcript doesn't load.
   */
  private async openHit(picked: Picked) {
    this.setFocus(this.state.focus);
    this.openings += 1;
    if (await this.revealHit(picked.hit.sessionId, this.openings)) {
      this.findAt(picked);
    }
  }

  /** Whether the hit's session is shown, loaded, with no other session or hit picked meanwhile. */
  private async revealHit(id: string, seq: number) {
    const from = this.state.selected;
    await this.listSession(id);
    if (!this.stillOpening({ seq, from })) {
      return false;
    }
    await this.reveal(id);
    return this.stillOpening({ seq, from: id }) && this.transcriptLoaded();
  }

  private findAt(picked: Picked) {
    const { hit } = picked;
    this.openSearch("find", hit.excerpt.slice(hit.start, hit.end));
    const { search } = this.state;
    if (search?.mode === "find") {
      this.found = picked;
      this.seekFound(search);
      this.showMatch(search);
    }
  }

  private stillOpening({ seq, from }: Opening) {
    return seq === this.openings && this.state.selected === from;
  }

  /** Find stays at the hit's message, however the transcript is redrawn, until the user steps or types. */
  private seekFound(search: Search) {
    const { found } = this;
    const span =
      found && this.transcriptLoaded()
        ? hitSpan(this.state, this.renderer.width - LOG_CHROME, found.hit, found.nth)
        : null;
    if (span) {
      search.seek(span);
    }
  }

  private showMatch(search: Search | TranscriptSearch) {
    if (search.mode === "find") {
      search.draw(this.w.log, this.w.scroll);
    } else {
      this.scheduleRedraw();
    }
    this.w.search.count.content = search.counter;
  }

  private onSearchKey(key: KeyEvent, search: Search | TranscriptSearch, older: boolean) {
    const actions: Actions = {
      escape: () => this.setFocus(this.state.focus),
      up: () => search.step(-1),
      down: () => search.step(1),
      return: () => this.acceptSearch(search, key.shift),
      kpenter: () => this.acceptSearch(search, key.shift),
      linefeed: () => this.acceptSearch(search, key.shift),
      ...(key.ctrl ? { c: () => this.setFocus(this.state.focus) } : {}),
    };
    const action = older ? () => search.step(-1) : actions[key.name];
    if (action) {
      key.preventDefault();
      this.found = null;
      action();
      if (this.state.search) {
        this.showMatch(search);
      }
    }
  }

  private acceptSearch(search: Search | TranscriptSearch, reverse: boolean) {
    if (search.mode === "find") {
      search.step(reverse ? 1 : -1);
      return;
    }
    if (search.mode === "search") {
      if (search.picked) {
        this.guard(this.openHit(search.picked));
      }
      return;
    }
    const index = search.historyIndex;
    if (index !== undefined) {
      this.setFocus(this.state.focus === "list" ? "composer" : this.state.focus);
      this.state.enhanced = null;
      this.showDraft(() => recallLine(this.state, index));
    }
  }

  private closeSearch() {
    const { search } = this.state;
    if (search) {
      clearTimeout(this.hitsTimer);
      this.found = null;
      if (search.mode === "search") {
        search.close();
      } else {
        search.close(this.w.log, this.w.scroll);
      }
      this.state.search = null;
      this.w.search.input.blur();
      this.w.search.bar.visible = false;
    }
  }

  private startFilter() {
    this.setFocus("composer");
    this.setDraft(this.state.filter ? `/filter ${this.state.filter} ` : "/filter ");
  }

  /** `/` on the list starts a command in the composer. */
  private startCommand() {
    this.setDraft("/");
    this.setFocus("composer");
  }

  private async withSelected(fn: (id: string) => Promise<unknown>) {
    const id = this.state.selected;
    if (isHostSession(id)) {
      await fn(id);
    }
  }

  private async openNative() {
    const id = this.state.selected;
    if (this.unsupported("native CLI launch is not supported in remote mode")) {
      return;
    }
    if (!isHostSession(id)) {
      return;
    }
    await this.suspendFor(await this.client.terminal(id));
    this.state.timelines.delete(id);
    await this.select(id);
  }

  private async openEditor(cwd: string) {
    const argv = editorArgv(cwd, process.env);
    try {
      const code = await this.suspendFor({ argv, cwd, env: {}, clearPrefixes: [] });
      return code === 0 ? "" : `editor exited with code ${code}`;
    } catch (error) {
      return `could not start editor: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  private async openBeside() {
    const id = this.state.selected;
    if (this.unsupported("Rex panes are not supported in remote mode")) {
      return;
    }
    if (!isHostSession(id)) {
      return;
    }
    if (!this.terminal.beside) {
      throw new Error("O opens a Rex pane; this terminal is not Rex");
    }
    await this.terminal.beside(id);
  }

  /** Restore pan's title after the child exits, even if the child set its own. */
  private async suspendFor(command: TerminalCommand) {
    this.suspended = true;
    this.cancelPendingMove();
    this.stopTick();
    this.clearRedraw();
    this.emit({ type: "suspend", active: true });
    try {
      await this.renderer.suspend();
      const proc = Bun.spawn(command.argv, {
        cwd: command.cwd,
        env: terminalEnv(command, process.env),
        stdio: ["inherit", "inherit", "inherit"],
      });
      return await proc.exited;
    } finally {
      await this.resumeAfterSuspend();
    }
  }

  private async resumeAfterSuspend() {
    try {
      await this.renderer.resume();
    } finally {
      this.suspended = false;
      this.title = "";
      this.reportStatus();
      this.syncTick();
      this.emit({ type: "suspend", active: false });
      this.redraw();
    }
    this.refreshAfterSuspend();
  }

  private refreshAfterSuspend() {
    if (this.renderer.isDestroyed || !hostReady(this.state)) {
      return;
    }
    this.guard(this.refresh());
    this.guard(this.refreshGit());
    this.guard(this.refreshUsage(false));
  }

  private async submit() {
    this.syncDraft();
    const edit = this.state.queuePanel?.edit;
    return edit ? this.saveQueued(edit) : this.submitDraft();
  }

  private async submitDraft() {
    const text = this.w.composer.plainText.trim();
    if (!text) {
      return;
    }
    if (isLaunch(this.state.focus)) {
      await this.submitLaunch(text);
      return;
    }
    if (text.startsWith("!")) {
      this.startShell(shellCommand(this.state.draft));
      return;
    }
    await this.submitComposer(text);
  }

  private async submitLaunch(text: string) {
    const tuning = launchTuning(text);
    if (tuning) {
      this.applyTuning(tuning);
    } else if (this.state.focus === "orchestrate") {
      await this.submitOrchestrate(text);
    } else {
      await this.submitComposer(text);
    }
  }

  private applyTuning({ name, value }: LaunchTuning) {
    tuneLaunch(this.state, name, value);
    this.state.notice = "";
    this.setDraft("");
    this.scheduleRedraw();
  }

  /** `!command` runs on the host in the composer's folder; the composer stays free while it runs. */
  private startShell(draft: string) {
    const command = draft.slice(1).trim();
    if (this.shellRefused(command)) {
      return;
    }
    remember(this.state, { text: draft, attachments: [] });
    this.setDraft("");
    this.state.notice = "";
    this.state.enhanced = null;
    this.closeOutput();
    const run = newShell(command, composerCwd(this.state));
    this.state.shell = run;
    this.syncTick();
    this.guard(this.runShell(run, draft));
  }

  /** An empty command, one still running or a host that can't take it: the draft stays, the notice says why. */
  private shellRefused(command: string) {
    if (!command || this.state.shell?.running) {
      this.state.notice = command ? "shell already running (esc cancels)" : "usage: !<command>";
      this.scheduleRedraw();
      return true;
    }
    return this.blocked();
  }

  private async runShell(run: ShellRun, draft: string) {
    const owner = this.state.selected;
    try {
      const { id, command, cwd } = run;
      finishShell(this.state, id, await this.client.shell({ id, command, cwd }));
      this.guard(this.refreshGit());
    } catch (error) {
      this.shellFailed(run, draft, owner, error);
    } finally {
      this.syncTick();
      this.scheduleRedraw();
    }
  }

  /** A lost command gives its draft back only to the same empty composer. */
  private shellFailed(run: ShellRun, draft: string, owner: string | null, error: unknown) {
    if (this.state.shell !== run) {
      return;
    }
    run.running = false;
    run.error = failureNotice(error);
    this.state.notice = run.error;
    const lost = error instanceof NotSentError || error instanceof DeliveryUnknownError;
    if (
      lost &&
      !isLaunch(this.state.focus) &&
      this.state.selected === owner &&
      composerCwd(this.state) === run.cwd &&
      this.w.composer.plainText === ""
    ) {
      this.setDraft(draft);
    }
  }

  /** Local commands run while the host is lost. */
  private async submitComposer(text: string) {
    if (this.submitting || (!isLocalCommand(this.state, text) && this.blocked())) {
      return;
    }
    this.submitting = true;
    this.emit({ type: "submit", text, focus: this.state.focus });
    try {
      await this.sendComposer(text);
    } finally {
      this.submitting = false;
      this.emit({ type: "submitted" });
    }
  }

  private async sendComposer(text: string) {
    const out = startSend(this.state);
    if (this.state.focus === "new") {
      const prompt = prepareSend(out.sent).text.trim();
      return this.startSessions(launchRequest(this.state, this.state.newAgents, prompt), out);
    }
    const result = await this.runDraft(text, out);
    if (!result) {
      return;
    }
    if (result.launch) {
      return this.startSessions(result.launch, out);
    }
    this.clearSent(out);
    await this.useResult(result);
    this.afterSubmit(text);
  }

  private async runDraft(text: string, out: Outgoing) {
    const ids = targets(this.state);
    try {
      const pending = runComposer(this.client, this.state, text);
      this.scheduleRedraw();
      return await pending;
    } catch (error) {
      failSend(this.state, out);
      this.sendFailed(error, ids);
      this.state.notice += out.parked ? " · ↑ recalls it" : "";
      return null;
    }
  }

  private async startSessions(request: StartRequest, out: Outgoing) {
    const { selected, focus, view, marked } = this.state;
    let result: StartResult;
    try {
      result = await this.launch(request, out);
    } catch (error) {
      this.restoreLaunch({ selected, focus, view, marked }, out);
      this.sendFailed(error, []);
      return;
    }
    this.showDraft(() => finishSend(this.state, out));
    await this.showStarted(result);
  }

  private async launch(request: StartRequest, out: Outgoing) {
    try {
      await this.previewLaunch(request, out);
      const result = await this.client.start(request);
      if (!result.sessions.length) {
        throw new Error(startNotice(result));
      }
      return result;
    } finally {
      clearStarting(this.state);
      this.syncTick();
      this.scheduleRedraw();
    }
  }

  private async previewLaunch(request: StartRequest, out: Outgoing) {
    const id = showStarting(this.state, request);
    this.showDraft(() => takeSend(this.state, out));
    this.state.marked = new Set();
    await this.reveal(id);
    this.setFocus("composer");
    this.syncTick();
    this.scheduleRedraw();
  }

  private restoreLaunch(previous: LaunchOrigin, out: Outgoing) {
    if (!isPending(this.state.selected)) {
      failSend(this.state, out);
      park(this.state, out.sent);
      return;
    }
    this.switchView(previous.view);
    this.state.marked = previous.marked;
    this.guard(this.select(previous.selected));
    this.setFocus(previous.focus);
    this.showDraft(() => restoreSend(this.state, out));
  }

  private async showStarted(result: StartResult) {
    const { sessions } = result;
    this.listings += 1;
    for (const session of sessions) {
      applyEvent(this.state, { type: "session", session });
    }
    this.state.notice = startNotice(result);
    if (sessions.length > 1) {
      this.state.marked = new Set(sessions.map((s) => s.id));
    }
    if (isPending(this.state.selected) && sessions[0]) {
      await this.reveal(sessions[0].id);
    }
  }

  /** Before the result changes the selection, so the cleared draft is the one sent. */
  private clearSent(out: Outgoing) {
    this.showDraft(() => finishSend(this.state, out));
    this.saveDraftsSoon();
    this.closeOutput();
  }

  /** The draft stays; a send that may have arrived is never repeated, its transcripts are fetched on reconnect. */
  private sendFailed(error: unknown, ids: string[]) {
    if (error instanceof DeliveryUnknownError) {
      for (const id of ids) {
        this.state.unconfirmed.add(id);
      }
    }
    this.state.notice = failureNotice(error, DRAFT_FAILURE);
    this.scheduleRedraw();
  }

  private afterSubmit(text: string) {
    if (text.startsWith("/filter")) {
      this.setFocus("list");
    }
    if (text.startsWith("/cd")) {
      this.guard(this.refreshGit());
    }
  }

  private async submitOrchestrate(text: string) {
    if (this.launching || this.blocked()) {
      return;
    }
    this.launching = true;
    this.closeOutput();
    this.state.notice = "starting panchestrator…";
    this.scheduleRedraw();
    await this.runOrchestrate(text);
    this.launching = false;
    this.scheduleRedraw();
  }

  private async runOrchestrate(text: string) {
    this.emit({ type: "submit", text, focus: "orchestrate" });
    const out = startSend(this.state);
    try {
      const session = await this.launchOrchestrate();
      await this.afterOrchestrate(session, out);
    } catch (error) {
      failSend(this.state, out);
      this.state.notice = failureNotice(error, DRAFT_FAILURE);
    } finally {
      this.emit({ type: "submitted" });
    }
  }

  private async launchOrchestrate() {
    const { text, images } = prepareSend(this.state.draft);
    const { profile, model, effort } = launchCoordinator(this.state);
    return this.client.orchestrate({
      agentOutput: this.state.agentOutput,
      cwd: this.state.cwd,
      text,
      profile,
      model: model ?? null,
      effort: effort ?? null,
      ...(this.state.profiles.length ? { allowedProfiles: launchAllowedProfiles(this.state) } : {}),
      permissions: shownPermissions(this.state),
      maxAgents: launchMaxAgents(this.state),
      ...(images.length && { images }),
    });
  }

  private recordOrchestrateLaunch(session: SessionInfo) {
    this.state.profilePick = null;
    this.state.orchestrateAllowedProfiles = null;
    this.state.orchestrateAgent = null;
    this.state.orchestrateMaxAgents = null;
    this.state.orchestratePermissions = null;
    this.state.marked.clear();
    this.state.expandedParents.add(session.id);
    applyEvent(this.state, { type: "session", session });
    this.state.notice = `panchestrator started (${session.profile})`;
  }

  private async afterOrchestrate(session: SessionInfo, out: Outgoing) {
    const stayed = this.state.focus === "orchestrate";
    this.showDraft(() => finishSend(this.state, out));
    this.recordOrchestrateLaunch(session);
    if (!stayed) {
      return;
    }
    await this.reveal(session.id);
    this.state.focus = "composer";
    this.settleComposer();
    if (!this.state.search && !this.state.timelinePanel && !this.state.files) {
      this.w.composer.focus();
    }
  }

  private async reloadBindings() {
    const bindings = await loadBindings(keyFile(this.host.home));
    this.state.bindings = bindings;
    if (bindings.issues.length) {
      this.state.notice = `keybindings.json · ${bindings.issues[0]}`;
    }
  }

  private async editBindings() {
    const file = keyFile(this.host.home);
    await seedKeyFile(file);
    const error = await this.openEditorFile(file);
    this.state.notice = error || "keybindings reloaded";
    if (!error) {
      await this.reloadBindings();
    }
  }

  private async applyResult(result: CommandResult) {
    this.state.notice = result.editorDir
      ? await this.openEditor(result.editorDir)
      : (result.notice ?? "");
    if (result.newAgents) {
      this.state.newAgents = result.newAgents;
      this.setFocus("new");
    }
    this.showPanel(result);
    if (result.reveal) {
      await this.reveal(result.reveal);
    } else if (result.select) {
      expandAncestors(this.state, result.select);
      await this.select(result.select);
    }
    await this.persistResult(result);
  }

  private async persistResult(result: CommandResult) {
    if (result.agentOutput !== undefined) {
      this.setAgentOutput(result.agentOutput);
      await this.host.saveConfig({ agentOutput: result.agentOutput });
    }
    if (result.defaultFilter !== undefined) {
      await this.host.saveConfig({ filter: result.defaultFilter });
    }
    if (result.store) {
      await this.keepSelectionVisible();
      await this.host.saveStore(storeOf(this.state));
    }
  }

  private showOutput(output: Output) {
    if (output.arena && !this.state.experimental.arena) {
      return;
    }
    this.setFocus(this.state.focus);
    this.state.output = output;
    const { arena } = output;
    if (arena) {
      this.guard(
        watchArena(
          this.client,
          arena,
          () => !this.quitting && this.state.output?.arena === arena,
          () => this.scheduleRedraw(),
        ),
      );
    }
  }

  private showPanel(result: CommandResult) {
    if (result.output !== undefined) {
      this.showOutput(result.output);
    }
    if (result.queue) {
      openQueue(this.state);
    }
    this.showTools(result);
  }

  private showTools(result: CommandResult) {
    if (result.swarm) {
      this.setFocus("list");
      this.swarm = new SwarmPanel(result.swarm);
    }
    if (result.files) {
      this.showFiles();
    }
    if (result.search) {
      this.guard(this.searchTranscripts());
    }
    if (result.timeline) {
      this.toggleTimeline();
    }
    if (result.settings) {
      this.openSettings(result.settings);
    }
  }

  /** The panel takes the list's keys; the TUI's own values join the host's, a remote host's shown read-only. */
  private openSettings({ tab, values, models, mcpServers }: SettingsOpen) {
    const { remote, profileProviders } = this.state;
    const profiles = [...profileProviders.keys()];
    this.state.output = null;
    this.state.settings = {
      tab,
      values: { ...this.local, ...values },
      row: 0,
      profiles,
      models,
      mcpServers,
      mcpRow: 0,
      host: remote?.alias ?? null,
    };
    this.setFocus("list");
  }

  /** While `/settings` is open it takes every plain key: ↑↓ jk pick, ←→ change, tab switch, esc q close. */
  private async onSettingsKey(key: KeyEvent, panel: SettingsPanel) {
    key.preventDefault();
    const pressed = keyName(key);
    if (hasModifier(key)) {
      return;
    }
    const shared: Actions = {
      tab: async () => {
        this.state.settings = switchedTab(panel);
        await this.loadProviders();
      },
      up: () => this.pickSetting(panel, -1),
      k: () => this.pickSetting(panel, -1),
      down: () => this.pickSetting(panel, 1),
      j: () => this.pickSetting(panel, 1),
      escape: () => this.pickSetting(null, 0),
      q: () => this.pickSetting(null, 0),
    };
    const action = shared[pressed] ?? this.tabSettingAction(panel, pressed);
    await action?.();
    this.scheduleRedraw();
  }

  private patchProviders(changes: Partial<ProvidersPanel>) {
    this.state.providers = { ...this.state.providers, ...changes };
    this.scheduleRedraw();
  }

  private async loadProviders() {
    const { supported, busy } = this.state.providers;
    const shown = this.state.settings?.tab === "providers" && hostReady(this.state);
    if (!shown || !supported || busy) {
      return;
    }
    this.patchProviders({ busy: "loading providers…" });
    try {
      this.patchProviders({ statuses: await this.client.providerStatus(), loadError: "" });
    } catch (error) {
      this.patchProviders({ loadError: `provider status failed · ${errorText(error)}` });
    }
    this.patchProviders({ busy: "" });
  }

  private async refreshProviders() {
    if (this.state.connection === "disconnected") {
      return this.retry();
    }
    const { supported, busy } = this.state.providers;
    if (this.blocked() || busy) {
      return;
    }
    this.patchProviders({ result: null });
    await (supported === null ? this.reloadCapabilities() : this.loadProviders());
  }

  private async reloadCapabilities() {
    this.applyHostInfo(await this.client.hostInfo());
  }

  private async updateProvider() {
    const { statuses, row, busy } = this.state.providers;
    const picked = statuses[row];
    if (!picked?.installed || busy || this.blocked()) {
      return;
    }
    this.patchProviders({ busy: `updating ${picked.provider}…`, result: null });
    this.patchProviders({ ...(await this.runUpdate(picked)), busy: "" });
  }

  private async runUpdate({ provider, version }: ProviderStatus): Promise<Partial<ProvidersPanel>> {
    try {
      const next = await this.client.updateProvider(provider);
      const { statuses } = this.state.providers;
      return {
        statuses: statuses.map((status) => (status.provider === provider ? next : status)),
        result: { text: `${provider} · ${versionChange(version, next.version)}`, failed: false },
      };
    } catch (error) {
      const text = `${provider} update failed · ${errorText(error)}`;
      return { result: { text, failed: true } };
    }
  }

  private tabSettingAction(panel: SettingsPanel, pressed: string) {
    if (panel.tab === "providers") {
      const page = this.renderer.height / 2;
      const providerActions: Actions = {
        u: async () => this.updateProvider(),
        return: async () => this.updateProvider(),
        r: async () => this.refreshProviders(),
        pageup: () => this.w.scroll.scrollBy(-page),
        pagedown: () => this.w.scroll.scrollBy(page),
        home: () => this.w.scroll.scrollTo(0),
        end: () => this.toBottom(),
      };
      return providerActions[pressed];
    }
    if (panel.tab === "mcp") {
      return this.mcpActions(panel)[pressed];
    }
    const generalActions: Actions = {
      left: async () => this.changeSetting(panel, -1),
      h: async () => this.changeSetting(panel, -1),
      right: async () => this.changeSetting(panel, 1),
      l: async () => this.changeSetting(panel, 1),
      return: async () => this.changeSetting(panel, 1),
      space: async () => this.changeSetting(panel, 1),
    };
    return generalActions[pressed];
  }

  private mcpActions(panel: SettingsPanel): Actions {
    return {
      a: async () => this.addMcpServer(panel, API_KEY_STARTER),
      o: async () => this.addMcpServer(panel, OAUTH_STARTER),
      e: async () => this.editMcpServer(panel),
      return: async () => this.editMcpServer(panel),
      l: async () => this.changeSignIn(panel, "login"),
      x: async () => this.changeSignIn(panel, "logout"),
      d: async () => this.dropMcpServer(panel),
      backspace: async () => this.dropMcpServer(panel),
      r: async () => this.refreshMcpServers(),
    };
  }

  private mcpBlocked(panel: SettingsPanel) {
    if (panel.host) {
      this.state.notice = `MCP servers are read-only on ${panel.host}`;
      return true;
    }
    return this.settingBusy || this.blocked();
  }

  /** Reads the list with `read`; one that a later read overtook is dropped. */
  private async loadMcpServers(read: () => Promise<McpServerStatus[]>) {
    this.mcpReads += 1;
    const seq = this.mcpReads;
    const mcpServers = await read();
    const { settings } = this.state;
    const stale = seq !== this.mcpReads || !settings;
    if (stale || Bun.deepEquals(settings.mcpServers, mcpServers)) {
      return;
    }
    const mcpRow = Math.min(settings.mcpRow ?? 0, Math.max(0, mcpServers.length - 1));
    this.state.settings = { ...settings, mcpServers, mcpRow };
    this.scheduleRedraw();
  }

  private async refreshMcpServers() {
    if (!this.blocked()) {
      await this.loadMcpServers(async () => this.client.mcpServers());
    }
  }

  /** The browser finishes a sign-in, so its server is re-read until it does. */
  private async pollSignIn() {
    const { settings } = this.state;
    const pending = settings?.mcpServers?.some(({ oauth }) => oauth?.state === "pending");
    if (settings?.tab !== "mcp" || !pending || this.settingBusy || this.mcpPolling) {
      return;
    }
    this.mcpPolling = true;
    try {
      await this.loadMcpServers(async () => this.client.mcpServers());
    } finally {
      this.mcpPolling = false;
    }
  }

  private async changeSignIn(panel: SettingsPanel, action: McpOAuthRequest["action"]) {
    const picked = selectedMcpServer(panel);
    if (this.mcpBlocked(panel) || !picked) {
      return;
    }
    const refusal = signInRefusal(picked, action);
    if (refusal) {
      this.state.notice = refusal;
      return;
    }
    const url = await this.requestSignIn({ server: picked.name, action });
    if (action === "login") {
      await this.openSignIn(picked.name, url);
    }
  }

  private async requestSignIn(request: McpOAuthRequest) {
    this.settingBusy = true;
    try {
      const { url = "" } = await this.client.mcpOAuth(request);
      await this.loadMcpServers(async () => this.client.mcpServers());
      return url;
    } finally {
      this.settingBusy = false;
    }
  }

  /** A sign-in nobody can finish is cancelled. */
  private async openSignIn(server: string, url: string) {
    try {
      if (!isWebLink(url)) {
        throw new Error("the host returned no web link");
      }
      await this.terminal.openLink(url);
    } catch (error) {
      await this.requestSignIn({ server, action: "logout" });
      throw new Error(`could not open the browser · ${errorText(error)}`, { cause: error });
    }
  }

  private async applyMcpPatch(patch: McpServersPatch) {
    this.settingBusy = true;
    try {
      await this.loadMcpServers(async () => {
        const next = await this.client.mcpServers(patch);
        await this.host.saveConfig({ mcpServers: patch });
        return next;
      });
    } finally {
      this.settingBusy = false;
    }
  }

  private async dropMcpServer(panel: SettingsPanel) {
    const picked = selectedMcpServer(panel);
    if (!picked || this.mcpBlocked(panel)) {
      return;
    }
    if (picked.builtin && !picked.custom) {
      this.state.notice = `${picked.name} is already at its default`;
      return;
    }
    await this.applyMcpPatch({ [picked.name]: null });
  }

  private async addMcpServer(panel: SettingsPanel, starter: Record<string, McpRelayConfig>) {
    if (this.mcpBlocked(panel)) {
      return;
    }
    const added = await this.editMcpTempFile(jsonText(starter));
    if (added !== null) {
      await this.applyMcpPatch(parseMcpEdit(added, null));
    }
  }

  private async editMcpServer(panel: SettingsPanel) {
    const picked = selectedMcpServer(panel);
    if (!picked || this.mcpBlocked(panel)) {
      return;
    }
    const edited = await this.editMcpTempFile(mcpEditTemplate(picked));
    if (edited !== null) {
      await this.applyMcpPatch(parseMcpEdit(edited, picked.name));
    }
  }

  private async editMcpTempFile(seed: string) {
    const dir = await mkdtemp(path.join(tmpdir(), "pan-mcp-"));
    const file = path.join(dir, "mcp-server.json");
    try {
      await Bun.write(file, seed);
      const notice = await this.openEditorFile(file);
      const text = await Bun.file(file).text();
      if (notice || text === seed) {
        this.state.notice = notice;
        return null;
      }
      return text;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  private async openEditorFile(file: string) {
    const argv = editorArgv(file, process.env);
    try {
      const code = await this.suspendFor({
        argv,
        cwd: path.dirname(file),
        env: {},
        clearPrefixes: [],
      });
      return code === 0 ? "" : `editor exited with code ${code}`;
    } catch (error) {
      return `could not start editor: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  /** The cursor `delta` rows on; a null panel closes it. */
  private pickSetting(panel: SettingsPanel | null, delta: number) {
    if (panel?.tab === "providers") {
      const { statuses, row } = this.state.providers;
      const count = Math.max(1, statuses.length);
      this.patchProviders({ row: (row + delta + count) % count });
      return;
    }
    this.state.settings = panel && movedPanel(panel, delta);
  }

  /**
   * The host takes a change to its rows for this run, the TUI one to its own; the config file keeps both. A remote
   * host's rows are read-only: only the TUI's changes reach the laptop's config.
   */
  private async changeSetting(panel: SettingsPanel, delta: number) {
    const patch = steppedSetting(panel, delta);
    if (this.settingBusy || this.settingBlocked(panel) || Object.keys(patch).length === 0) {
      return;
    }
    const values = { ...panel.values, ...patch };
    this.state.settings = { ...panel, values };
    this.settingBusy = true;
    try {
      await this.applySetting(panel, patch, values);
    } catch (error) {
      this.state.settings &&= { ...this.state.settings, values: panel.values };
      throw error;
    } finally {
      this.settingBusy = false;
    }
  }

  /** One change at a time: the host and the config file never see two overlap. */
  private async applySetting(panel: SettingsPanel, patch: Partial<Settings>, values: Settings) {
    if (onHostRow(panel)) {
      await this.client.settings(patch);
      this.useHostSettings(patch, values);
    } else {
      this.useLocalSettings(patch, values);
    }
    await this.host.saveConfig(patch);
  }

  /** A host row changes only on a reachable host, never on a remote one. */
  private settingBlocked(panel: SettingsPanel) {
    if (!onHostRow(panel)) {
      return false;
    }
    if (panel.host) {
      this.state.notice = `host setting is read-only on ${panel.host}`;
      return true;
    }
    return this.blocked();
  }

  /** New sessions and panchestrators the TUI starts take the host's changed defaults. */
  private useHostSettings(patch: Partial<HostSettings>, values: HostSettings) {
    this.state.permissions = patch.permissions ?? this.state.permissions;
    this.state.panchestrator = panchestratorWith(this.state.panchestrator, values);
  }

  private setAgentOutput(agentOutput: TuiState["agentOutput"]) {
    const wasList = this.state.agentOutput === "task-list";
    this.state.agentOutput = agentOutput;
    this.local = { ...this.local, agentOutput };
    if (wasList !== (agentOutput === "task-list")) {
      this.toBottom();
    }
  }

  private useLocalSettings(patch: Partial<Settings>, values: Settings) {
    if (patch.listRefreshMs !== undefined) {
      this.pollList(patch.listRefreshMs);
    } else if (patch.agentOutput !== undefined) {
      this.setAgentOutput(patch.agentOutput);
    } else if (patch.midTurn !== undefined) {
      this.state.midTurn = patch.midTurn;
      this.local = { ...this.local, midTurn: patch.midTurn };
    } else if (patch.assistantBorder !== undefined) {
      this.state.assistantBorder = patch.assistantBorder;
      this.local = { ...this.local, assistantBorder: patch.assistantBorder };
    } else {
      this.relayout(values);
    }
  }

  /** A new composer area in the old one's place, the draft and the mascot carried over. */
  private relayout({ composerStyle, panLocation }: Settings) {
    const { w } = this;
    w.status.parent?.remove(w.status);
    w.root.remove(w.composerRow);
    const ctx = contextOf(this.renderer);
    const input = composerArea(ctx, w.root, w.status, frameOf(composerStyle), panLocation);
    this.mascot?.dock(input.slot, panLocation);
    w.composerRow.destroyRecursively();
    this.w = { ...w, ...composerWidgets(input), pan: panLocation };
    this.local = { ...this.local, composerStyle, panLocation };
    this.wireComposer();
    this.writeDraft(this.state.draft);
  }

  private async apply(pending: Promise<CommandResult>) {
    let result: CommandResult;
    try {
      result = await pending;
    } catch (error) {
      this.state.notice = failureNotice(error);
      this.scheduleRedraw();
      return;
    }
    await this.useResult(result);
  }

  private async useResult(result: CommandResult) {
    try {
      if (result.keybindings) {
        await this.editBindings();
      } else if (result.clipboard) {
        this.copy(result.clipboard);
      } else {
        await this.applyResult(result);
      }
    } catch (error) {
      this.state.notice = failureNotice(error);
    }
    this.scheduleRedraw();
  }

  private closePanels() {
    this.swarm = null;
    this.cancelRename();
    this.closeSearch();
    this.state.timelinePanel = null;
    this.state.files = null;
    this.state.profilePick = null;
    this.closeQueue();
  }

  private setFocus(focus: Focus) {
    this.closePanels();
    this.switchDraftFocus(focus);
    if (focus !== "list") {
      this.w.composer.focus();
      this.updateMentions();
    } else {
      this.w.composer.blur();
    }
    this.scheduleRedraw();
  }

  private switchDraftFocus(focus: Focus) {
    const prev = this.state.focus;
    this.state.focus = focus;
    if (prev !== focus && (isLaunch(prev) || isLaunch(focus))) {
      this.settleComposer();
      if (isLaunch(prev)) {
        this.syncSessionGit();
      }
      if (isLaunch(focus)) {
        this.guard(this.loadCatalog());
      }
    }
  }

  private async loadCatalog() {
    const catalog = await catalogOf(this.client);
    this.state.catalog = { ...this.state.catalog, ...catalog };
    this.scheduleRedraw();
  }

  private scheduleRedraw() {
    if (this.suspended || this.renderer.isDestroyed) {
      return;
    }
    this.redrawTimer ??= setTimeout(() => {
      this.redrawTimer = null;
      this.redraw();
    }, REDRAW_MS);
  }

  private clearRedraw() {
    if (this.redrawTimer) {
      clearTimeout(this.redrawTimer);
      this.redrawTimer = null;
    }
  }

  /**
   * The top pane `top` rows tall incl. borders, hidden without room for a row: the usage panel beside the list, above
   * it below 100 columns, or none; then the list.
   */
  private placeTop(layout: Layout, top: number, rows: number) {
    const { place, width } = layout.usage;
    this.w.top.height = top;
    this.w.top.visible = top > BORDER;
    this.w.usageBox.visible = place === "beside" || place === "above";
    this.w.top.flexDirection = place === "above" ? "column-reverse" : "row";
    this.w.usageBox.width = Math.max(1, width);
    this.w.usageBox.height = place === "above" ? usageAbove(layout, rows) : "auto";
    this.drawList(layout, top - usageAbove(layout, rows));
  }

  private drawFooter(layout: Layout, foot: FootGeometry, lines: number, side: SideSlot) {
    this.state.latencyMs = this.client.latencyMs();
    this.drawComposer(foot, lines, side);
    this.drawChrome(layout, foot);
    if (this.swarm) {
      this.w.status.content = this.swarm.hints(layout.width);
    }
    this.syncTick();
    this.emit({
      type: "draw",
      width: layout.width,
      height: this.renderer.height,
      suspended: this.suspended,
      spinning: this.tick !== null,
    });
  }

  private renderLayout(width: number, height: number) {
    const side = this.mascot?.slot(width, height) ?? NO_SLOT;
    const foot = footGeometry(this.w.frame?.spec ?? null, width, height, side);
    const wide = layoutFor(width, this.state.usageView);
    const { pane, rows } = this.drawUsage(wide);
    const bar = this.drawBar(wide, pane, foot);
    const draft = draftRows(this.w.composer.plainText, foot.text);
    const { top, log, lines } = paneFit(height, pane, bar, foot.shape, draft);
    const layout = fitUsage(wide, top, rows);
    this.placeTop(layout, top, rows);
    this.drawBody(layout.width, log);
    this.drawFooter(layout, foot, lines, side);
  }

  private redraw() {
    if (!this.suspended && !this.renderer.isDestroyed) {
      this.settleComposer();
      listPass(this.state, () => this.renderLayout(this.renderer.width, this.renderer.height));
    }
  }

  private drawListChrome(layout: Layout, active: Tone | null) {
    paintFrame(this.w.listBox, active);
    this.w.listHead.content = listHeadBorder(this.state, layout.list + BORDER, active);
    const reports = layout.usage.place === "border" ? this.state.usage : [];
    this.w.listFoot.content = usageBorder(
      reports,
      layout.list + BORDER,
      active ?? TONE.faint,
      this.state.profileProviders,
    );
  }

  private focusTones() {
    const { state } = this;
    const tone = FOCUS_TONE[state.focus === "list" ? state.view : state.focus];
    if (state.files !== null) {
      return { list: null, composer: null, files: TONE.accent };
    }
    const composing = state.focus !== "list";
    return { list: composing ? null : tone, composer: composing ? tone : null, files: null };
  }

  /** Around the panes: the focus colors, the info line in the composer's top border, the status line, the terminal title. */
  private drawChrome(layout: Layout, foot: FootGeometry) {
    const { w, state } = this;
    const tones = this.focusTones();
    const frame = tones.composer ?? TONE.faint;
    this.drawListChrome(layout, tones.list);
    paintFrame(w.filesBox, tones.files);
    paintFrame(w.composerBox, tones.composer);
    if (w.frame) {
      drawFrameTexts(w, w.frame, frameTexts(w.frame.spec, state, foot, frame));
    } else {
      drawClassicTexts(w, state, layout, foot, frame);
    }
    w.glyph.content = state.focus === "orchestrate" ? "◈ " : COMPOSER_GLYPH;
    w.glyph.fg = frame.color;
    this.drawTitle();
  }

  /**
   * Returns the usage panel's rows, and the top pane's height for the list's rows beside the panel's when they are
   * more, or under the panel above it.
   */
  private drawUsage(layout: Layout) {
    const { state } = this;
    const { place, width } = layout.usage;
    const usage =
      place === "above"
        ? usageRows(state.usage, width, state.profileProviders)
        : usagePanel(state.usage, width, state.profileProviders);
    this.w.usage.content = usage;
    const list = state.view === "groups" ? visibleGroups(state) : visibleSessions(state);
    const rows = rowsOf(usage);
    const content = place === "beside" ? Math.max(list.length, rows) : list.length;
    const pane = paneHeight(this.renderer.height, Math.max(1, content)) + usageAbove(layout, rows);
    return { pane, rows };
  }

  /** Sent lines preview one match above the bar; a search of every transcript lists its hits there. */
  private drawSearchBar(search: TuiState["search"], width: number, room: number) {
    if (!search || search.mode === "find") {
      this.w.prompt.height = 0;
      return search ? 1 : 0;
    }
    const rows = search.mode === "search" ? search.rows(room - 1) : 1;
    this.w.prompt.height = rows;
    this.w.prompt.content =
      search.mode === "search"
        ? search.preview(width, rows)
        : search.preview(this.historyLines(), width);
    return rows + 1;
  }

  /** The prompt bar under a top pane `pane` tall, and the composer's placeholder; returns the bar's rows. */
  private drawBar(layout: Layout, pane: number, foot: FootGeometry) {
    const { timelinePanel, files, search } = this.state;
    const room = { width: layout.width, ...barRows(this.renderer.height, pane, foot.shape) };
    if (timelinePanel || files || search) {
      this.state.shownReview = null;
      return this.drawSearchBar(timelinePanel || files ? null : search, layout.width, room.rows);
    }
    const bar = promptBar(this.state, room);
    if (!Bun.deepEquals(this.state.shownReview, bar.review)) {
      this.state.shownReview = bar.review;
    }
    this.w.prompt.content = bar.content;
    this.w.prompt.height = bar.lines;
    this.drawPlaceholder(foot);
    return bar.lines;
  }

  /** The cursor hides while the queue panel has the keys. */
  private drawPlaceholder(foot: FootGeometry) {
    this.w.composer.placeholder = composerPlaceholder(this.state, foot.text);
    this.w.composer.showCursor = !pickedMessage(this.state);
  }

  /** A multi-line draft grows the composer into rows the transcript can spare; a tall terminal spaces it out. */
  private drawComposer(foot: FootGeometry, lines: number, side: SideSlot) {
    const { height } = this.renderer;
    if (this.w.frame) {
      sizeFrame(this.w, this.w.frame, foot, frameRows(this.w.frame.spec, lines, side));
      return;
    }
    const pad = spacing(height);
    this.w.composerBox.paddingTop = pad;
    this.w.composerBox.height = BORDER - TOP_BORDER + pad + lines;
  }

  /** Panels and transcript search also depend on the height of the pane. */
  private inspectingTranscript() {
    const { timelinePanel, search, settings } = this.state;
    return timelinePanel !== null || search?.mode === "find" || settings !== null;
  }

  private transcriptLoaded() {
    return this.state.timelines.get(this.state.selected ?? "")?.loaded === true;
  }

  private drawBody(width: number, rows: number) {
    const { files } = this.state;
    const filesGeo = files ? filesLayout(width) : null;
    const beside = filesGeo?.place === "beside" ? filesGeo.width : 0;
    this.w.body.visible = rows > 0;
    this.drawFiles(files, filesGeo?.width ?? 0, rows);
    if (filesGeo?.place === "full") {
      return this.hideTranscript();
    }
    this.drawTranscript(Math.max(1, width - beside - LOG_CHROME), rows);
  }

  private hideTranscript() {
    this.drawn = [];
    this.w.taskList.pane.visible = false;
    this.w.scroll.visible = false;
    this.w.timeline.visible = false;
    this.w.settingsHead.visible = false;
  }

  private drawFiles(files: FilesPanel | null, width: number, rows: number) {
    const visible = files !== null && rows > 0;
    this.w.filesCol.visible = visible;
    if (!visible) {
      this.drawnFiles = [];
      return;
    }
    const boxWidth = Math.max(1, width);
    this.w.filesCol.width = boxWidth;
    this.w.filesHead.visible = rows > 1;
    this.w.filesFoot.visible = rows > BORDER;
    this.paintFiles(files, boxWidth, rows);
  }

  private paintFiles(files: FilesPanel, boxWidth: number, rows: number) {
    const size: FilesSize = {
      width: Math.max(1, boxWidth - BORDER),
      height: Math.max(1, rows - BORDER),
    };
    this.filesSize = size;
    const key = [files, boxWidth, rows];
    if (sameKey(key, this.drawnFiles)) {
      return;
    }
    this.drawnFiles = key;
    this.w.filesHead.content = filesHeadBorder(files, boxWidth, TONE.accent);
    this.w.files.content = filesText(files, size);
    this.w.filesFoot.content = filesFootBorder(files, boxWidth, TONE.accent);
  }

  private drawTranscript(width: number, rows: number) {
    if (!this.state.experimental.swarmMap) {
      this.swarm = null;
    }
    if (this.swarm) {
      this.hideTranscript();
      this.w.timeline.visible = rows > 0;
      this.w.timeline.content = this.swarm.draw(this.state, width, rows);
      return;
    }
    this.drawHistory(width, rows);
  }

  private drawHistory(width: number, rows: number) {
    const { timelinePanel } = this.state;
    this.w.scroll.visible = rows > 0 && !timelinePanel;
    this.w.timeline.visible = rows > 0 && timelinePanel !== null;
    const key = transcriptKey(this.state, width);
    key.push(this.inspectingTranscript() || this.state.agentOutput === "task-list" ? rows : 0);
    if (sameKey(key, this.drawn)) {
      return;
    }
    this.drawn = key;
    this.showTranscript(width, rows);
  }

  private showTaskList() {
    const { agentOutput, timelinePanel, search } = this.state;
    return (
      agentOutput === "task-list" &&
      !timelinePanel &&
      search?.mode !== "find" &&
      this.transcriptVisible()
    );
  }

  private showTranscript(width: number, rows: number) {
    const { timelinePanel, settings } = this.state;
    const { taskList } = this.w;
    if (this.showTaskList()) {
      taskList.draw(this.state, width, rows);
    } else {
      taskList.pane.visible = false;
    }
    this.w.settingsHead.visible = settings !== null && rows > 1;
    if (settings) {
      this.w.settingsHead.content = settingsTabs(settings.tab, this.renderer.width);
    }
    if (timelinePanel) {
      return this.drawTimeline(width, rows);
    }
    this.drawLog(width);
  }

  private transcriptVisible() {
    const { selected: id, output, settings, timelines } = this.state;
    return (
      id !== null &&
      categoryOf(id) === null &&
      output === null &&
      settings === null &&
      timelines.get(id)?.loaded === true
    );
  }

  private rewrappedFrom(width: number) {
    const prev = this.logWidth;
    const prevSession = this.logSession;
    const showing = this.transcriptVisible();
    this.logWidth = showing ? width : null;
    this.logSession = showing ? this.state.selected : null;
    return showing && prevSession === this.state.selected && prev !== null && prev !== width
      ? prev
      : null;
  }

  private scrollForWidth(width: number) {
    const prev = this.rewrappedFrom(width);
    if (prev === null) {
      return null;
    }
    if (this.atBottom()) {
      return () => this.toBottom();
    }
    const top = this.w.scroll.scrollTop;
    const anchor =
      top > 0
        ? transcriptAnchor(
            this.state,
            { width: prev, lineStartCols: this.w.log.lineInfo.lineStartCols },
            top,
          )
        : null;
    if (!anchor) {
      return null;
    }
    return () => {
      const target = remapTranscriptAnchor(this.state, anchor, {
        width,
        lineStartCols: this.w.log.lineInfo.lineStartCols,
      });
      if (target !== null) {
        this.w.scroll.scrollTo(target);
      }
    };
  }

  private applyLogContent(content: StyledText, width: number, restore: (() => void) | null) {
    if (restore) {
      this.remapSeq += 1;
      this.remappingScroll = true;
    }
    const seq = this.remapSeq;
    this.w.log.content = content;
    if (restore || this.state.unseen) {
      const id = this.state.selected;
      this.w.scroll.afterLayout(() => {
        if (restore && seq !== this.remapSeq) {
          return;
        }
        if (restore) {
          this.remappingScroll = false;
        }
        if (this.state.selected === id && this.logWidth === width) {
          restore?.();
          this.onScrolled();
        }
      });
    }
    this.scrollForOutput();
    this.followSetting();
  }

  private drawLog(width: number) {
    if (this.state.search?.mode === "find") {
      this.rewrappedFrom(width);
      this.state.search.refresh(transcript(this.state, width), this.transcriptLoaded());
      this.seekFound(this.state.search);
      this.showMatch(this.state.search);
    } else {
      const restore = this.scrollForWidth(width);
      this.applyLogContent(transcript(this.state, width), width, restore);
    }
    if (this.pendingOutput) {
      this.checkOutput(this.pendingOutput);
      this.pendingOutput = null;
    }
  }

  /** The picked `/settings` row stays in view; closing the panel goes back to the transcript's end. */
  private followSetting() {
    const shown = this.state.settings !== null;
    if (!shown && this.settingsShown) {
      this.toBottom();
    }
    this.settingsShown = shown;
    if (shown) {
      this.w.scroll.afterLayout(() => this.scrollToSetting());
    }
  }

  /** Up to the picked row, the title too when both fit; down until it shows. */
  private scrollToSetting() {
    const panel = this.state.settings;
    const { scrollPosition: top, viewportSize: height } = this.w.scroll.verticalScrollBar;
    if (!panel || height <= 0) {
      return;
    }
    const line = pickedLine(panel, this.state.providers);
    if (line < top) {
      this.w.scroll.scrollTo(line < height ? 0 : line);
    } else if (line >= top + height) {
      this.w.scroll.scrollTo(line - height + 1);
    }
  }

  private checkOutput(id: string) {
    this.w.scroll.afterLayout(() => {
      if (this.state.selected === id && !this.atBottom()) {
        this.state.unseen = true;
        this.scheduleRedraw();
      }
    });
  }

  private drawTimeline(width?: number, height?: number) {
    const { timelinePanel, selected, timelines } = this.state;
    const pane = this.w.timeline;
    if (!timelinePanel || !selected) {
      return;
    }
    const timeline = timelines.get(selected);
    if (!timeline?.loaded) {
      pane.content = timeline ? " Timeline  loading…" : " Timeline  unavailable";
      return;
    }
    if (width !== undefined && height !== undefined) {
      timelinePanel.update(timeline.items, width, height);
    }
    pane.content = timelinePanel.render();
  }

  /** Help opens at its top; the transcript goes back to its latest output when it closes. */
  private scrollForOutput() {
    const { output } = this.state;
    if (output === this.drawnOutput) {
      return;
    }
    this.drawnOutput = output;
    if (output) {
      this.w.scroll.afterLayout(() => {
        if (this.state.output === output) {
          this.w.scroll.scrollTo(0);
        }
      });
    } else {
      this.toBottom();
    }
  }

  private drawTitle() {
    const title = terminalTitle(this.state);
    if (title !== this.title && !this.suspended) {
      this.title = title;
      this.terminal.title(title);
    }
  }

  /** The list box, `height` rows incl. its head and foot. */
  private drawList(layout: Layout, height: number) {
    const { w, state } = this;
    const rows = height - BORDER;
    this.listRows = rows;
    if (state.renaming && !placeRename(w.rename, state, layout, rows)) {
      this.cancelRename();
    }
    w.list.content =
      state.view === "groups" ? groupList(state, layout, rows) : sessionList(state, layout, rows);
  }

  /** Frames tick while a turn or a `!command` runs: the spinners turn and the info line's elapsed time counts. */
  private animating() {
    return (
      !this.suspended &&
      (this.swarm?.active ||
        this.state.turns.size > 0 ||
        this.state.starting.length > 0 ||
        this.state.sessions.some(isRunning) ||
        this.state.shell?.running === true)
    );
  }

  private syncTick() {
    const live = this.animating();
    if (live && !this.tick) {
      this.tick = setInterval(() => this.onTick(), SPIN_MS);
    }
    if (!live) {
      this.stopTick();
    }
  }

  private onTick() {
    if (this.suspended) {
      return;
    }
    this.state.spin += 1;
    this.emit({ type: "spin", count: this.state.spin });
    this.scheduleRedraw();
  }

  private stopTick() {
    if (this.tick) {
      clearInterval(this.tick);
      this.tick = null;
    }
  }

  private onLogClick(event: MouseEvent) {
    const press = this.logPress;
    this.logPress = null;
    if (event.button !== LEFT_BUTTON || press?.x !== event.x || press.y !== event.y) {
      return;
    }
    if (this.renderer.getSelection()?.getSelectedText()) {
      return;
    }
    const id = sessionAt(this.w.log, event);
    if (id) {
      this.emit({ type: "interact" });
      this.guard(this.reveal(id));
    }
  }

  /** A click on a list row selects it (the group under it in the groups view) and gives the list the keys. */
  private onListClick(event: MouseEvent) {
    const id = listRowId(this.state, this.listRows, event.y - this.w.listBox.y);
    this.setFocus("list");
    if (id) {
      this.emit({ type: "interact" });
    }
    if (id && this.state.view === "groups") {
      this.state.groupCursor = id;
    } else if (id) {
      this.guard(this.select(id));
    }
  }

  private atBottom() {
    const bar = this.w.scroll.verticalScrollBar;
    return bar.scrollPosition >= bar.scrollSize - bar.viewportSize - 1;
  }

  /** Find can hold the old bottom in place. Check for new rows after the next layout. */
  private noteOutput(event: PanEvent) {
    if (!isTranscriptOutput(event, this.state) || event.sessionId !== this.state.selected) {
      return;
    }
    if (this.inspectingTranscript()) {
      this.pendingOutput = event.sessionId;
    } else if (event.type === "item" && event.item.kind === "user") {
      this.toBottom();
    } else if (!this.atBottom()) {
      this.state.unseen = true;
    }
  }

  private onScrolled() {
    const live =
      this.w.scroll.visible && this.transcriptVisible() && this.state.search?.mode !== "find";
    if (live && !this.remappingScroll && this.state.unseen && this.atBottom()) {
      this.state.unseen = false;
      this.scheduleRedraw();
    }
  }

  private toBottom() {
    this.w.scroll.scrollTo(Infinity);
    this.state.unseen = false;
  }

  /** A second quit waits for the first. */
  private async quit() {
    this.quitting ??= this.close();
    await this.quitting;
  }

  private async flushDrafts() {
    if (this.draftTimer) {
      clearTimeout(this.draftTimer);
      await this.host.saveStore(storeOf(this.state));
    }
  }

  private async close() {
    if (this.state.shell?.running) {
      await Promise.allSettled([this.client.cancelShell(this.state.shell.id)]);
    }
    await this.attempt(this.flushDrafts());
    await this.discardAnswers();
    this.unsubscribe?.();
    this.stopTick();
    this.cancelPendingMove();
    this.clearRedraw();
    this.emit({ type: "close" });
    this.destroyRenderer();
    this.closed?.();
  }

  private destroyRenderer() {
    if (!this.renderer.isDestroyed) {
      this.renderer.destroy();
    }
    this.tags.syntax.destroy();
  }
}

function isRunning(session: SessionInfo) {
  return session.attached && session.state === "running";
}

/** cells the composer's bottom border keeps clear of the notice: a corner and a dash each side */
const NOTICE_CHROME = 4;

/** The last notice in the composer's bottom border, a space each side; none when empty. */
function noticeTitle(notice: string, width: number) {
  return notice ? ` ${clipCells(notice, Math.max(0, width - NOTICE_CHROME - 2))} ` : undefined;
}

function sizeFrame(
  w: Widgets,
  frame: FrameWidgets,
  foot: FootGeometry,
  rows: ReturnType<typeof frameRows>,
) {
  w.composerBox.height = rows.inner;
  w.composerBox.paddingLeft = w.pan === "left" ? foot.inset : 0;
  w.composerBox.paddingRight = w.pan === "right" ? foot.inset : 0;
  frame.input.height = rows.input;
  frame.rule.visible = foot.rule > 0;
  frame.rule.content = ruleText(frame.spec, rows.inner, w.pan);
}

function drawClassicTexts(
  w: Widgets,
  state: TuiState,
  layout: Layout,
  foot: FootGeometry,
  frame: Tone,
) {
  w.composerBox.titleColor = TONE.yellow.color;
  w.composerBox.bottomTitle = noticeTitle(state.notice, foot.width);
  w.info.content = infoBorder(state, layout, frame, undefined, foot.width);
  w.status.content = statusLine(state, layout);
}

function drawFrameTexts(w: Widgets, frame: FrameWidgets, texts: ReturnType<typeof frameTexts>) {
  frame.header.content = texts.header;
  w.info.content = texts.top;
  frame.bottom.content = texts.bottom;
  frame.extra.content = texts.extra;
  w.status.content = texts.status;
}

function paintFrame(box: BoxRenderable, tone: Tone | null) {
  box.borderColor = (tone ?? TONE.faint).color;
  box.titleColor = (tone ?? TONE.subtle).color;
}

function rowsOf(text: StyledText) {
  return text.chunks
    .map((c) => c.text)
    .join("")
    .replace(/\n$/u, "")
    .split("\n").length;
}

function ringStdout() {
  process.stdout.write(BEL);
}

function besideIn(block: string | null, pan: string[]) {
  return block ? async (id: string) => openBesideInRex(block, pan, id) : null;
}

/** The renderer resets the title when it is destroyed. `pan` runs pan's CLI, for panes of its own. */
export async function runTui(client: PanClient, init: TuiInit, pan: string[]) {
  const renderer = await createCliRenderer({ exitOnCtrlC: false, autoFocus: false });
  const terminal: Terminal = {
    bell: ringStdout,
    title: (text) => renderer.setTerminalTitle(text),
    status: (status) => {
      if (renderer.capabilities?.program_status) {
        renderer.setProgramStatus(status);
      }
    },
    beside: besideIn(rexBlock(process.env), pan),
    openLink,
    clipboardImage,
  };
  await new TuiApp(client, renderer, init, terminal).run();
}
