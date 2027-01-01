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

import { cells, clipCells, splitCells } from "../native/cells.ts";
import { isHex } from "../shared/format.ts";
import type { Hex, NamedStyle, Segment, SessionBackgrounds, Style } from "../types.ts";

type Paint = (input: TextChunk | string) => TextChunk;

function tone(hex: Hex) {
  const color = RGBA.fromHex(hex);
  return { color, fg: fg(color), bg: bg(color) };
}

/** The TUI's palette (Tokyo Night, for a dark terminal): every color the TUI paints comes from here. */
export const TONE = {
  /** user message background and text on bright fills */
  night: tone("#1a1b26"),
  /** tinted panels and drafts */
  surface: tone("#24283b"),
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

function categoryPair(ink: Hex, backdrop: Hex) {
  return { accent: tone(ink), backdrop: tone(backdrop) };
}

const CATEGORY = {
  slate: categoryPair("#c2d5ee", "#253245"),
  none: { accent: TONE.cream, backdrop: null },
  purple: categoryPair("#d7afff", "#392255"),
  blue: categoryPair("#80bcff", "#132f59"),
  cyan: categoryPair("#4dedee", "#063c46"),
  green: categoryPair("#87f5a7", "#123e2d"),
  yellow: categoryPair("#ffe36b", "#463811"),
  orange: categoryPair("#ffb274", "#50290f"),
  red: categoryPair("#ff91a7", "#501c34"),
};

export type CategoryColor = keyof typeof CATEGORY;

export const CATEGORY_COLORS = Object.keys(CATEGORY).filter(isCategoryColor);
const ACCENTS = CATEGORY_COLORS.filter((name) => name !== "none").map(
  (name) => CATEGORY[name].accent,
);
const CATEGORY_TIME = tone("#acb5cb");

export function categoryPalette(
  name: string,
  override: CategoryColor | undefined,
  rows: ReturnType<typeof sessionTones>,
  focused: boolean,
) {
  const pair = override
    ? CATEGORY[override]
    : { accent: autoAccent(name), backdrop: rows.category };
  const backdrop = focused ? rows.selected : pair.backdrop;
  if (backdrop && isLight(backdrop.color)) {
    return { backdrop, accent: TONE.night, time: TONE.night };
  }
  return { backdrop, accent: pair.accent, time: CATEGORY_TIME };
}

function autoAccent(name: string) {
  return ACCENTS[Bun.hash.crc32(name) % ACCENTS.length] ?? TONE.accent;
}

function isLight({ r, g, b }: RGBA) {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.48;
}

function background(color: Hex | "none") {
  return color === "none" ? null : tone(color);
}

export function sessionTones(colors: SessionBackgrounds) {
  return {
    category: background(colors.category),
    active: background(colors.active),
    inactive: background(colors.inactive),
    selected: background(colors.selected),
  };
}

export function isCategoryColor(value: unknown): value is CategoryColor {
  return typeof value === "string" && Object.hasOwn(CATEGORY, value);
}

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
export function over(chunks: TextChunk[], backdrop: Tone | null) {
  if (!backdrop) {
    return chunks;
  }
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
