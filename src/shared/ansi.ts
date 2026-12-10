import type { ColorMode, Hex, NamedStyle, Segment, Style } from "../types.ts";
import { isHex } from "./format.ts";

const SGR: Record<NamedStyle, string> = {
  bold: "1",
  dim: "2",
  italic: "3",
  underline: "4",
  red: "31",
  green: "32",
  yellow: "33",
  magenta: "35",
  cyan: "36",
};

/** The xterm palette: a 6×6×6 color cube from index 16 with these channel levels, then 24 grays from 8 to 238. */
const CUBE = [0, 95, 135, 175, 215, 255];
const CUBE_START = 16;
const GRAY_START = 232;
const GRAY_COUNT = 24;
const GRAY_BASE = 8;
const GRAY_STEP = 10;

type Rgb = [number, number, number];

interface Swatch {
  index: number;
  rgb: Rgb;
}

export type Paint = (text: string, ...styles: Style[]) => string;

function channel(hex: Hex, at: number) {
  return Number.parseInt(hex.slice(at, at + 2), 16);
}

function rgb(hex: Hex): Rgb {
  return [channel(hex, 1), channel(hex, 3), channel(hex, 5)];
}

/** The index of the cube level nearest to a channel value. */
function level(value: number) {
  const offsets = CUBE.map((l) => Math.abs(l - value));
  return offsets.indexOf(Math.min(...offsets));
}

function cubeSwatch([r, g, b]: Rgb): Swatch {
  const at: Rgb = [level(r), level(g), level(b)];
  return {
    index: CUBE_START + 36 * at[0] + 6 * at[1] + at[2],
    rgb: [CUBE[at[0]] ?? 0, CUBE[at[1]] ?? 0, CUBE[at[2]] ?? 0],
  };
}

function graySwatch([r, g, b]: Rgb): Swatch {
  const step = Math.round(((r + g + b) / 3 - GRAY_BASE) / GRAY_STEP);
  const at = Math.min(GRAY_COUNT - 1, Math.max(0, step));
  const value = GRAY_BASE + GRAY_STEP * at;
  return { index: GRAY_START + at, rgb: [value, value, value] };
}

function distance(color: Rgb, swatch: Swatch) {
  return Math.hypot(...color.map((v, i) => v - (swatch.rgb[i] ?? 0)));
}

/** The nearest xterm-256 color: from the cube or the gray ramp. */
function xterm256(color: Rgb) {
  const cube = cubeSwatch(color);
  const gray = graySwatch(color);
  return distance(color, cube) <= distance(color, gray) ? cube.index : gray.index;
}

function hexSgr(hex: Hex, mode: ColorMode) {
  const color = rgb(hex);
  return mode === "truecolor" ? `38;2;${color.join(";")}` : `38;5;${xterm256(color)}`;
}

function colored(text: string, styles: Style[], mode: ColorMode) {
  if (!text || styles.length === 0) {
    return text;
  }
  const codes = styles.map((s) => (isHex(s) ? hexSgr(s, mode) : SGR[s]));
  return `\u001B[${codes.join(";")}m${text}\u001B[0m`;
}

const PAINTERS: Record<ColorMode, Paint> = {
  none: (text) => text,
  "256": (text, ...styles) => colored(text, styles, "256"),
  truecolor: (text, ...styles) => colored(text, styles, "truecolor"),
};

export function painter(mode: ColorMode): Paint {
  return PAINTERS[mode];
}

function paintSegment(segment: Segment, paint: Paint) {
  const styled = paint(segment.text, ...segment.styles);
  if (!segment.url) {
    return styled;
  }
  if (paint === PAINTERS.none) {
    return segment.url === segment.text ? styled : `${styled} (${segment.url})`;
  }
  return `\u001B]8;;${segment.url}\u001B\\${styled}\u001B]8;;\u001B\\`;
}

/** Segments as one ANSI-styled string. */
export function paintSegments(segments: Segment[], paint: Paint) {
  return segments.map((s) => paintSegment(s, paint)).join("");
}

/** An output stream: `isTTY` is unset when it isn't a terminal. */
interface Tty {
  isTTY?: boolean;
}

type Env = Record<string, string | undefined>;

const TRUECOLOR = new Set(["truecolor", "24bit"]);

/** FORCE_COLOR decides when set (empty is on, `0` / `false` off); otherwise a terminal, unless NO_COLOR or TERM=dumb. */
function colorOn(stream: Tty, env: Env) {
  const force = env["FORCE_COLOR"];
  if (force !== undefined) {
    return force !== "0" && force !== "false";
  }
  return stream.isTTY === true && !env["NO_COLOR"] && env["TERM"] !== "dumb";
}

/** 24-bit color only where COLORTERM announces it; other terminals get the nearest xterm-256 colors. */
export function colorMode(stream: Tty, env: Env): ColorMode {
  if (!colorOn(stream, env)) {
    return "none";
  }
  return TRUECOLOR.has(env["COLORTERM"] ?? "") ? "truecolor" : "256";
}
