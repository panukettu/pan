import { RGBA, StyledText, type TextChunk, bg, bold, fg } from "@opentui/core";

import { PROVIDER_COLOR, contextPercent } from "../shared/format.ts";
import type { ComposerStyle, SessionInfo } from "../types.ts";
import type { SideSlot } from "./app.ts";
import type { Row } from "./bars.ts";
import { clipCells } from "./cells.ts";
import { BORDER, type FootShape, classicShape } from "./layout.ts";
import {
  BOTTOM,
  type Corners,
  DOT,
  GAP,
  PERM_TONE,
  type Segment,
  TOP,
  alertSegments,
  borderLine,
  hintSegments,
  led,
  modelLabel,
  plainLine,
  profileSegment,
  stateSegments,
  targetSegment,
  targetSession,
  titleWidth,
  whereSegments,
} from "./lines.ts";
import { shownPermissions, type TuiState } from "./state.ts";
import { TONE, type Tone, chunk, levelTone, pill } from "./theme.ts";

/** What a line around the composer shows. */
type LineKind =
  /** the target's profile and name; its state at the right */
  | "session"
  /** profile, model and permission chips, then the target's name; its state at the right */
  | "chips"
  /** the same with tinted chips */
  | "soft"
  /** the target's name; its state at the right */
  | "title"
  /** alerts, the notice and the key hints at the right */
  | "keys"
  /** where new sessions start; alerts, the notice and the key hints at the right */
  | "where-keys"
  /** the model and permission mode; where new sessions start at the right */
  | "model-where"
  /** the model, permission mode and where new sessions start */
  | "meta"
  /** the chips; where new sessions start at the right */
  | "toolbar"
  | "plain";

/** a rule across the text column, joining the rule beside the mascot */
const DIVIDER = "divider";

export interface FrameSpec {
  /** the mascot sits inside the frame, left of the draft */
  docked: boolean;
  /** a rule between the mascot and the draft */
  rule: boolean;
  /** the draft on a tinted block */
  tint: boolean;
  /** a line above the frame */
  header: LineKind | null;
  top: LineKind;
  bottom: LineKind;
  /** rows inside the frame, under the draft */
  extra: (LineKind | typeof DIVIDER)[];
  /** a line under the frame */
  status: LineKind | null;
  /** rows the draft's area keeps at least */
  input: number;
  /** empty rows above the draft */
  padTop: number;
}

const DOCKED = { docked: true, rule: false, tint: false, header: null, status: null } as const;
const BESIDE = { docked: false, rule: false, tint: false, header: null, status: null } as const;

/** Every style but classic, which keeps its own widgets. */
export const FRAMES: Record<Exclude<ComposerStyle, "classic">, FrameSpec> = {
  docked: {
    ...DOCKED,
    rule: true,
    top: "session",
    bottom: "keys",
    extra: [DIVIDER, "meta"],
    input: 1,
    padTop: 0,
  },
  "docked-chips": {
    ...DOCKED,
    rule: true,
    top: "chips",
    bottom: "where-keys",
    extra: [],
    input: 1,
    padTop: 0,
  },
  "docked-tinted": {
    ...DOCKED,
    tint: true,
    top: "session",
    bottom: "keys",
    extra: ["meta"],
    input: 1,
    padTop: 0,
  },
  "docked-borders": {
    ...DOCKED,
    top: "session",
    bottom: "model-where",
    extra: [],
    status: "keys",
    input: 1,
    padTop: 1,
  },
  "chips-border": {
    ...BESIDE,
    top: "chips",
    bottom: "plain",
    extra: [],
    status: "where-keys",
    input: 2,
    padTop: 0,
  },
  "chips-toolbar": {
    ...BESIDE,
    header: "title",
    top: "plain",
    bottom: "keys",
    extra: ["toolbar"],
    input: 2,
    padTop: 0,
  },
  "chips-soft": {
    ...BESIDE,
    header: "soft",
    top: "plain",
    bottom: "where-keys",
    extra: [],
    input: 2,
    padTop: 0,
  },
};

export function frameOf(style: ComposerStyle): FrameSpec | null {
  return style === "classic" ? null : FRAMES[style];
}

type Look = "solid" | "soft";

/** On a narrow line the model's chip goes; the permission mode stays, it shows nowhere else. */
const MODEL_RANK = 1;

function chipChunk(text: string, color: RGBA, look: Look): TextChunk {
  const padded = ` ${text} `;
  if (look === "soft") {
    return bg(TONE.select.color)(fg(color)(padded));
  }
  return bg(color)(TONE.night.fg(bold(padded)));
}

/** A model chip before its context use is known: cream on the solid pill's track, or a soft chip in cream. */
function unfilledChip(label: string, look: Look) {
  return look === "solid"
    ? TONE.faint.bg(TONE.cream.fg(` ${label} `))
    : chipChunk(label, TONE.cream.color, look);
}

/** `model@effort 46%`, filled with the context use; solid like the status line's pill, soft in the level's color. */
function modelChip(session: SessionInfo, look: Look): TextChunk[] {
  const label = modelLabel(session);
  const percent = contextPercent(session.context);
  if (percent === null) {
    return label ? [unfilledChip(label, look)] : [];
  }
  const text = ` ${label || "context"} ${Math.round(percent)}% `;
  return look === "solid"
    ? pill(text, percent)
    : [chipChunk(text.trim(), levelTone(percent, TONE.accent).color, look)];
}

/** The selected session's profile and model, then the permission mode new messages go with. */
function chipSegments(state: TuiState, look: Look): Segment[] {
  const session = state.focus === "orchestrate" ? undefined : targetSession(state);
  const mode = shownPermissions(state);
  const color = session ? RGBA.fromHex(PROVIDER_COLOR[session.provider]) : null;
  return [
    { chunks: session && color ? [chipChunk(session.profile, color, look)] : [], rank: 0 },
    { chunks: session ? modelChip(session, look) : [], rank: MODEL_RANK, glue: " " },
    { chunks: [chipChunk(mode, PERM_TONE[mode].color, look)], rank: 0, glue: " " },
  ];
}

function rightOf(segments: Segment[]): Segment[] {
  return segments.map((s) => ({ ...s, right: true }));
}

/** Alerts, then the last notice, then the key hints: all at the line's right end. */
function keySegments(state: TuiState, width: number): Segment[] {
  const notice = clipCells(state.notice, Math.floor(width / 2));
  return [
    ...rightOf(alertSegments(state)),
    { chunks: [TONE.yellow.fg(notice)], rank: 0, right: true },
    ...hintSegments(state),
  ];
}

function modelSegments(state: TuiState): Segment[] {
  const mode = shownPermissions(state);
  const session = state.focus === "orchestrate" ? undefined : targetSession(state);
  return [
    { chunks: session ? modelChip(session, "solid") : [], rank: MODEL_RANK },
    { chunks: [PERM_TONE[mode].fg(mode)], rank: 0, glue: GAP },
  ];
}

/** What a line's segments come from: the state, the line's cells for the target's name, the time for its state. */
interface LineInput {
  state: TuiState;
  width: number;
  now: number;
}

function headed(look: Look, { state, width, now }: LineInput): Segment[] {
  return [
    ...chipSegments(state, look),
    { ...targetSegment(state, width), glue: GAP },
    ...stateSegments(state, now),
  ];
}

const LINES: Record<LineKind, (input: LineInput) => Segment[]> = {
  session: ({ state, width, now }) => [
    profileSegment(state),
    { ...targetSegment(state, width), glue: DOT },
    ...stateSegments(state, now),
  ],
  chips: (input) => headed("solid", input),
  soft: (input) => headed("soft", input),
  title: ({ state, width, now }) => [targetSegment(state, width), ...stateSegments(state, now)],
  keys: ({ state, width }) => keySegments(state, width),
  "where-keys": ({ state, width }) => [...whereSegments(state), ...keySegments(state, width)],
  "model-where": ({ state }) => [...modelSegments(state), ...rightOf(whereSegments(state))],
  meta: ({ state }) => [...modelSegments(state), ...led(whereSegments(state), DOT)],
  toolbar: ({ state }) => [...chipSegments(state, "solid"), ...rightOf(whereSegments(state))],
  plain: () => [],
};

function segmentsOf(kind: LineKind, state: TuiState, width: number, now: number) {
  return LINES[kind]({ state, width, now });
}

/** A line `width` cells wide, a space each side. */
function padded(kind: LineKind, state: TuiState, width: number, now: number): Row {
  const inner = Math.max(0, width - 2);
  return [chunk(" "), ...plainLine(segmentsOf(kind, state, inner, now), inner), chunk(" ")];
}

/** Cells across the composer's parts for a frame `width` wide with the mascot's `side` slot. */
export interface FootGeometry {
  shape: FootShape;
  /** the frame and the lines above and under it */
  width: number;
  /** cells left of the draft's column inside the frame: the mascot's padding */
  inset: number;
  /** the rule beside the mascot */
  rule: number;
  /** the draft's column: its glyph, its text and the tint's padding */
  content: number;
  /** the draft's text */
  text: number;
}

/** the classic composer's borders and glyph */
const CLASSIC_CHROME = BORDER + 2;
const GLYPH = 2;
/** the tinted block's padding each side, in cells and rows */
const TINT_PAD = 1;

function frameShape(spec: FrameSpec, side: SideSlot): FootShape {
  const header = spec.header ? 1 : 0;
  const status = spec.status ? 1 : 0;
  const tint = spec.tint ? 2 * TINT_PAD : 0;
  const fixed = header + BORDER + status + spec.padTop + tint + spec.extra.length;
  const floor = spec.docked && side.rows > 0 ? side.rows + BORDER + header + status : side.rows;
  return { fixed, input: spec.input, floor, status: 0 };
}

export function footGeometry(
  spec: FrameSpec | null,
  width: number,
  rows: number,
  side: SideSlot,
): FootGeometry {
  if (!spec) {
    const own = width - side.width;
    const shape = classicShape(rows, side.rows);
    const text = Math.max(0, own - CLASSIC_CHROME);
    return { shape, width: own, inset: 0, rule: 0, content: own, text };
  }
  return framedGeometry(spec, width, side);
}

function framedGeometry(spec: FrameSpec, width: number, side: SideSlot): FootGeometry {
  const own = spec.docked ? width : width - side.width;
  const mascot = spec.docked && side.width > 0;
  const inset = mascot ? 1 : 0;
  const rule = mascot && spec.rule ? 1 : 0;
  const content = Math.max(0, own - BORDER - inset - (spec.docked ? side.width : 0) - rule);
  const text = Math.max(0, content - GLYPH - (spec.tint ? 2 * TINT_PAD : 0));
  return { shape: frameShape(spec, side), width: own, inset, rule, content, text };
}

/** Rows inside the frame and of the draft's area for a draft `lines` rows long beside a mascot `side` tall. */
export function frameRows(spec: FrameSpec, lines: number, side: SideSlot) {
  const input = Math.max(lines, spec.input);
  const tint = spec.tint ? 2 * TINT_PAD : 0;
  const content = spec.padTop + tint + input + spec.extra.length;
  const inner = spec.docked ? Math.max(content, side.rows) : content;
  return { inner, input: input + tint };
}

/** A border `input.width` wide in `frame`, the segments fitted to the room between its corners. */
function borderText(kind: LineKind, corners: Corners, input: LineInput, frame: Tone) {
  const { state, width, now } = input;
  return borderLine(
    segmentsOf(kind, state, titleWidth(width, corners), now),
    width,
    frame,
    corners,
  );
}

function lineText(kind: LineKind | null, state: TuiState, width: number, now: number) {
  return new StyledText(kind ? padded(kind, state, width, now) : []);
}

/** The texts around and inside the frame, `frame` its border's tone. */
export function frameTexts(
  spec: FrameSpec,
  state: TuiState,
  geometry: FootGeometry,
  frame: Tone,
  now = Date.now(),
) {
  const { width, content } = geometry;
  const extra = spec.extra.map((kind) =>
    kind === DIVIDER ? [TONE.faint.fg("─".repeat(content))] : padded(kind, state, content, now),
  );
  const input = { state, width, now };
  return {
    header: lineText(spec.header, state, width, now),
    top: borderText(spec.top, TOP, input, frame),
    bottom: borderText(spec.bottom, BOTTOM, input, frame),
    status: lineText(spec.status, state, width, now),
    extra: new StyledText(extra.flatMap((row, i) => (i > 0 ? [chunk("\n"), ...row] : row))),
  };
}

/** The rule beside the mascot, `rows` tall: it joins the divider's row. */
export function ruleText(spec: FrameSpec, rows: number) {
  const divider = spec.extra.indexOf(DIVIDER);
  const at = divider === -1 ? -1 : rows - spec.extra.length + divider;
  const text = Array.from({ length: rows }, (_, i) => (i === at ? "├" : "│")).join("\n");
  return new StyledText([TONE.faint.fg(text)]);
}
