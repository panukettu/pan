import {
  MAX_LINK_URL_BYTES,
  RGBA,
  type TextChunk,
  bg,
  bold,
  fg,
  italic,
  link,
  underline,
} from "@opentui/core";

import { isHex } from "../shared/format.ts";
import type { Hex, NamedStyle, Segment, Style } from "../types.ts";
import { cells, clipCells, splitCells } from "./cells.ts";

type Paint = (input: TextChunk | string) => TextChunk;

function tone(hex: Hex) {
  const color = RGBA.fromHex(hex);
  return { color, fg: fg(color), bg: bg(color) };
}

/** The TUI's palette (Tokyo Night, for a dark terminal): every color the TUI paints comes from here. */
export const TONE = {
  /** text on a filled background */
  night: tone("#1a1b26"),
  /** tinted blocks: a user message */
  surface: tone("#24283b"),
  /** subtle row tint for running or waiting sessions */
  active: tone("#22263a"),
  /** the selected row */
  select: tone("#2e3452"),
  /** borders, rules, a meter's empty cells */
  faint: tone("#3b4261"),
  /** secondary text */
  subtle: tone("#737aa2"),
  cream: tone("#fff5d6"),
  /** focus, keys, headings */
  accent: tone("#bb9af7"),
  blue: tone("#7aa2f7"),
  cyan: tone("#7dcfff"),
  green: tone("#9ece6a"),
  yellow: tone("#e0af68"),
  orange: tone("#ff9e64"),
  red: tone("#f7768e"),
};

export type Tone = (typeof TONE)[keyof typeof TONE];

export function chunk(text: string): TextChunk {
  return { __isChunk: true, text };
}

/** The shared named styles in the palette's colors. */
const NAMED: Record<NamedStyle, Paint> = {
  bold,
  italic,
  underline,
  dim: TONE.subtle.fg,
  red: TONE.red.fg,
  green: TONE.green.fg,
  yellow: TONE.yellow.fg,
  magenta: TONE.accent.fg,
  cyan: TONE.cyan.fg,
};

const HEX_PAINT = new Map<Hex, Paint>();

function hexPaint(hex: Hex): Paint {
  let paint = HEX_PAINT.get(hex);
  if (!paint) {
    paint = fg(RGBA.fromHex(hex));
    HEX_PAINT.set(hex, paint);
  }
  return paint;
}

function styled(input: TextChunk, style: Style) {
  return isHex(style) ? hexPaint(style)(input) : NAMED[style](input);
}

/** Shared styles on a chunk; later colors win, as in ANSI. */
export function painted(text: string, ...styles: Style[]) {
  let out = chunk(text);
  for (const style of styles) {
    out = styled(out, style);
  }
  return out;
}

export function expandOversizeLinks(segments: Segment[]): Segment[] {
  return segments.flatMap((segment) => {
    if (!segment.url || Buffer.byteLength(segment.url) <= MAX_LINK_URL_BYTES) {
      return [segment];
    }
    const label: Segment = { text: segment.text, styles: segment.styles };
    return segment.url === segment.text
      ? [label]
      : [label, { text: ` (${segment.url})`, styles: [] }];
  });
}

export function segmentChunk(segment: Segment) {
  const out = painted(segment.text, ...segment.styles);
  if (!segment.url || Buffer.byteLength(segment.url) > MAX_LINK_URL_BYTES) {
    return out;
  }
  return link(segment.url)(out);
}

/** `bg` behind every chunk that has no background of its own. */
export function over(chunks: TextChunk[], backdrop: Tone) {
  return chunks.map((c): TextChunk => ({ ...c, bg: c.bg ?? backdrop.color }));
}

/** A usage level's tone: red from 80% used, yellow from 50%, else `calm`. */
export function levelTone(percent: number, calm: Tone = TONE.green) {
  if (percent >= 80) {
    return TONE.red;
  }
  return percent >= 50 ? TONE.yellow : calm;
}

/** `text` on a track that fills left to right with `percent`, in the level's color. */
export function pill(text: string, percent: number): TextChunk[] {
  const filled = Math.round((Math.max(0, Math.min(100, percent)) / 100) * cells(text));
  const [head, tail] = splitCells(text, filled);
  const level = levelTone(percent, TONE.accent);
  return [level.bg(TONE.night.fg(head)), TONE.faint.bg(TONE.cream.fg(tail))];
}

const METER_FULL = "━";
const METER_EMPTY = "─";

/** A thin meter `width` cells wide: the used part in the level's color. */
export function meter(percent: number, width: number): TextChunk[] {
  const filled = Math.max(0, Math.min(width, Math.round((percent / 100) * width)));
  return [
    levelTone(percent).fg(METER_FULL.repeat(filled)),
    TONE.faint.fg(METER_EMPTY.repeat(width - filled)),
  ];
}

/** The chunks cut to `width` cells. */
export function clipRow(row: TextChunk[], width: number): TextChunk[] {
  let room = width;
  return row.map((c) => {
    const text = cells(c.text) <= room ? c.text : clipCells(c.text, room);
    room -= cells(text);
    return { ...c, text };
  });
}
