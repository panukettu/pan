import { wrapCells } from "./cells.ts";

/** Column widths for one session row, each including its trailing space; 0 hides the column. */
export interface Columns {
  meta: number;
  profile: number;
  /** the short id `pan` commands take */
  id: number;
  /** the latest message */
  title: number;
  /** the working directory */
  cwd: number;
  /** the model, filled by its context use */
  model: number;
  /** blank cells before the model */
  spare: number;
}

import type { UsageView } from "./state.ts";

/**
 * Where usage goes: the panel beside the list, or above it across the terminal with a row per source; a summary in
 * the list's bottom border (also without the rows for the panel); or nowhere.
 */
export type UsagePlace = "beside" | "above" | "border" | "off";

export interface Layout {
  /** terminal width the layout was made for */
  width: number;
  /** the panel's width incl. border; 0 without the panel */
  usage: { place: UsagePlace; width: number };
  /** cells inside the list box */
  list: number;
  columns: Columns;
}

const USAGE_FULL = 42;
const USAGE_SHORT = 36;
const FULL_FROM = 130;
const SHORT_FROM = 100;
/** a box's two borders */
export const BORDER = 2;
/** mark, state, space */
const LEAD = 3;

function usageFor(width: number): Layout["usage"] {
  if (width >= FULL_FROM) {
    return { place: "beside", width: USAGE_FULL };
  }
  return width >= SHORT_FROM ? { place: "beside", width: USAGE_SHORT } : { place: "above", width };
}

const TITLE = 33;
const ID = 9;
const CWD = 25;
const MODEL = 16;

/**
 * Row columns for a list `inner` cells wide: the message keeps 33 cells, then what fits beside it, in order: the
 * folder, the short id, the model (only with the folder); the age goes on the narrowest.
 */
export function columnsFor(inner: number): Columns {
  const meta = inner >= 44 ? 5 : 0;
  const profile = inner >= 36 ? 10 : 7;
  const room = inner - LEAD - meta - profile;
  const title = Math.max(1, Math.min(TITLE, room));
  const cwd = room - title >= CWD ? CWD : 0;
  const id = room - title - cwd >= ID ? ID : 0;
  const model = cwd > 0 && room - title - cwd - id >= MODEL ? MODEL : 0;
  const spare = Math.max(0, room - title - cwd - id - model);
  return { meta, profile, id, title, cwd, model, spare };
}

export function layoutFor(width: number, view: UsageView = "panel"): Layout {
  const usage: Layout["usage"] = view === "panel" ? usageFor(width) : { place: view, width: 0 };
  const beside = usage.place === "beside" ? usage.width : 0;
  const list = Math.max(1, width - beside - BORDER);
  return { width, usage, list, columns: columnsFor(list) };
}

/** Rows the usage panel takes above the list: its `rows` and borders, none elsewhere. */
export function usageAbove(layout: Layout, rows: number) {
  return layout.usage.place === "above" ? rows + BORDER : 0;
}

/** The layout for a top pane `top` rows tall: a panel above the list that would leave it no row goes to its border. */
export function fitUsage(layout: Layout, top: number, rows: number): Layout {
  if (top - BORDER - usageAbove(layout, rows) >= 1) {
    return layout;
  }
  return { ...layout, usage: { place: "border", width: 0 } };
}

const PANE_MIN = 5;
const PANE_SHARE = 0.42;
/** the composer box with one text row */
export const COMPOSER_ROWS = 3;
/** text rows a multi-line draft may grow the composer to */
const COMPOSER_LINES = 4;
export const STATUS_ROWS = 1;
/** transcript rows kept */
const LOG_MIN = 3;
/** terminals at least this tall get an empty row above the composer and one under its top border */
const SPACED_FROM = 20;

/** Rows of each of the composer's two spacer rows on a terminal `rows` tall: 1, or 0 on a short one. */
export function spacing(rows: number) {
  return rows >= SPACED_FROM ? 1 : 0;
}

/** The composer with one text row and its spacing (or a taller side slot), and the status line. */
function foot(rows: number, sideRows = 0) {
  return Math.max(COMPOSER_ROWS + 2 * spacing(rows), sideRows) + STATUS_ROWS;
}

/** Rows under the top pane besides the prompt bar. */
function below(rows: number, sideRows = 0) {
  return LOG_MIN + foot(rows, sideRows);
}
/** the top pane gives way to the prompt bar down to one list row */
const PANE_FLOOR = BORDER + 1;

/** The top pane's height incl. borders for `content` rows: at least PANE_MIN, at most PANE_SHARE of the terminal. */
export function paneHeight(rows: number, content: number) {
  return Math.max(PANE_MIN, Math.min(Math.floor(rows * PANE_SHARE), content + BORDER));
}

/**
 * Rows for the prompt bar on a terminal `rows` tall: `spare` leaves the top pane its `pane` rows, `rows` shrinks it
 * down to one list row, `most` is every row above the composer, for the prompt's header and options.
 */
export function barRows(rows: number, pane: number, sideRows = 0) {
  return {
    rows: Math.max(0, rows - below(rows, sideRows) - PANE_FLOOR),
    spare: Math.max(0, rows - below(rows, sideRows) - pane),
    most: Math.max(0, rows - foot(rows, sideRows)),
  };
}

/**
 * The top pane's and the transcript's heights above a prompt bar `bar` rows tall: the pane gets `pane` while the
 * transcript keeps LOG_MIN rows. With less room the transcript gives way down to one row, then goes while the list
 * keeps a row. The list box under its borders' rows can't be drawn: the caller hides it.
 */
export function paneFit(rows: number, pane: number, bar: number, sideRows = 0) {
  const free = Math.max(0, rows - foot(rows, sideRows) - bar);
  if (free >= PANE_FLOOR + LOG_MIN) {
    const top = Math.min(pane, free - LOG_MIN);
    return { top, log: free - top };
  }
  if (free > PANE_FLOOR) {
    return { top: PANE_FLOOR, log: free - PANE_FLOOR };
  }
  return free >= PANE_FLOOR ? { top: free, log: 0 } : { top: 0, log: free };
}

/** Rows `text` takes in a composer `inner` cells wide that wraps by cell. */
export function draftRows(text: string, inner: number) {
  return text
    .split("\n")
    .reduce((sum, line) => sum + wrapCells(line, Math.max(1, inner)).length, 0);
}

/** The composer's text rows for a draft `lines` rows long: one, more while the transcript keeps LOG_MIN rows. */
export function composerLines(rows: number, above: number, lines: number, sideRows = 0) {
  const reserved = Math.max(0, sideRows - COMPOSER_ROWS - spacing(rows));
  const spare = rows - above - foot(rows, sideRows) - LOG_MIN + reserved;
  return Math.max(1, Math.min(lines, COMPOSER_LINES, 1 + spare));
}
