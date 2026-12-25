import { wrapCells } from "../native/cells.ts";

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
export type FilesPlace = "beside" | "full";

export interface FilesLayout {
  place: FilesPlace;
  width: number;
}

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
const FILES_BESIDE_FROM = 72;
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

export function filesLayout(width: number): FilesLayout {
  if (width >= FULL_FROM) {
    return { place: "beside", width: USAGE_FULL };
  }
  if (width >= FILES_BESIDE_FROM) {
    return { place: "beside", width: USAGE_SHORT };
  }
  return { place: "full", width };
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

/**
 * The rows under the prompt bar for a draft: `fixed` rows around its text area, which keeps at least `input` rows;
 * the mascot keeps them at `floor` or more; `status` rows go under all of it.
 */
export interface FootShape {
  fixed: number;
  input: number;
  floor: number;
  status: number;
}

/**
 * Classic: the info line, the box's bottom border and the spacing. Beside a mascot the spacer above goes, and a
 * one-row draft gets a spacer under it instead.
 */
export function classicShape(rows: number, sideRows: number): FootShape {
  const pad = spacing(rows);
  const fixed = COMPOSER_ROWS - 1 + (sideRows > 0 ? pad : 2 * pad);
  const floor = sideRows > 0 ? Math.max(sideRows, COMPOSER_ROWS + 2 * pad) : 0;
  return { fixed, input: 1, floor, status: STATUS_ROWS };
}

/** The footer's rows with a draft `lines` rows long. */
function foot(shape: FootShape, lines = 1) {
  return Math.max(shape.fixed + Math.max(lines, shape.input), shape.floor) + shape.status;
}

/** Rows under the top pane besides the prompt bar. */
function below(shape: FootShape) {
  return LOG_MIN + foot(shape);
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
export function barRows(rows: number, pane: number, shape: FootShape) {
  return {
    rows: Math.max(0, rows - below(shape) - PANE_FLOOR),
    spare: Math.max(0, rows - below(shape) - pane),
    most: Math.max(0, rows - foot(shape)),
  };
}

/**
 * The top pane's and the transcript's heights above a prompt bar `bar` rows tall: the pane gets `pane` while the
 * transcript keeps LOG_MIN rows. With less room the transcript gives way down to one row, then goes while the list
 * keeps a row. The list box under its borders' rows can't be drawn: the caller hides it.
 */
export function paneFit(rows: number, pane: number, bar: number, shape: FootShape, draft: number) {
  const free = rows - foot(shape) - bar;
  const top = free < PANE_FLOOR ? 0 : Math.max(PANE_FLOOR, Math.min(pane, free - LOG_MIN));
  const lines = composerLines(rows, top + bar, draft, shape);
  const log = Math.max(0, rows - foot(shape, lines) - bar - top);
  return { top, log, lines };
}

/** Rows `text` takes in a composer `inner` cells wide that wraps by cell, counted up to COMPOSER_LINES. */
export function draftRows(text: string, inner: number) {
  let rows = 0;
  for (const line of text.split("\n")) {
    rows += wrapCells(line, Math.max(1, inner)).length;
    if (rows >= COMPOSER_LINES) {
      return COMPOSER_LINES;
    }
  }
  return rows;
}

/**
 * The composer's text rows for a draft `lines` rows long: one, more while the transcript keeps LOG_MIN rows; rows the
 * mascot already holds open cost none.
 */
function composerLines(rows: number, above: number, lines: number, shape: FootShape) {
  const spare = Math.max(0, rows - above - foot(shape) - LOG_MIN);
  let shown = 1;
  while (shown < Math.min(lines, COMPOSER_LINES) && foot(shape, shown + 1) - foot(shape) <= spare) {
    shown += 1;
  }
  return shown;
}
