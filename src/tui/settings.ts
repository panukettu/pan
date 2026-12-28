import { StyledText, type TextChunk, bold } from "@opentui/core";

import { cells, clipCells } from "../native/cells.ts";
import { AGENT_OUTPUTS, COMPOSER_STYLES, DELIVERIES, PAN_LOCATIONS } from "../shared/modes.ts";
import {
  counts,
  EXPERIMENTAL_ROWS,
  settingLabel,
  HOST_ROWS,
  LIST_REFRESHES,
  dependentSettings,
} from "../shared/settings.ts";
import type { McpServerStatus, ModelCatalogMap, Settings } from "../types.ts";
import { mcpSettingsText } from "./settings-mcp.ts";
import type { ProvidersPanel } from "./settings-providers.ts";
import { TONE, chunk } from "./theme.ts";

const TABS = [
  { id: "general", label: "General" },
  { id: "mcp", label: "MCP" },
  { id: "providers", label: "Providers" },
  { id: "experimental", label: "Experimental" },
] as const;
export type SettingsTab = (typeof TABS)[number]["id"];

/** The `/settings` panel: the values it shows, the row its cursor is on, the profiles a profile row cycles through. */
export interface SettingsPanel {
  tab: SettingsTab;
  values: Settings;
  row: number;
  profiles: string[];
  /** the models each profile last offered: the model and effort rows cycle through them */
  models: ModelCatalogMap;
  /** configured MCP servers from the host */
  mcpServers?: McpServerStatus[];
  mcpRow?: number;
  /** a remote host's alias: its defaults and MCP servers are read-only */
  host: string | null;
}

/** One `/settings` row: a config key, the values it cycles through, and what it sets. */
interface SettingRow<K extends keyof Settings> {
  key: K;
  label?: string;
  choices: (panel: SettingsPanel) => readonly Settings[K][];
  about: string;
}

type AnyRow = { [K in keyof Settings]: SettingRow<K> }[keyof Settings];

/** The laptop's own: the TUI applies them, this machine's config file keeps them. */
const LOCAL_ROWS: AnyRow[] = [
  { key: "composerStyle", choices: () => COMPOSER_STYLES, about: "the composer's layout" },
  {
    key: "panLocation",
    choices: () => PAN_LOCATIONS,
    about: "the side of the composer the mascot is on",
  },
  {
    key: "listRefreshMs",
    choices: ({ values }) => counts(LIST_REFRESHES, values.listRefreshMs),
    about: "how often the session list is re-read",
  },
  {
    key: "assistantBorder",
    choices: () => [true, false],
    about: "a bar in the provider's color left of each reply",
  },
  {
    key: "agentOutput",
    label: "agent output mode",
    choices: () => AGENT_OUTPUTS,
    about: "normal replies, concise replies or a work list",
  },
  {
    key: "midTurn",
    label: "message during a turn",
    choices: () => DELIVERIES,
    about: "enter queues it for the next turn or steers the current one",
  },
];

const ROWS: AnyRow[] = [...LOCAL_ROWS, ...HOST_ROWS];
const EXPERIMENTAL: AnyRow[] = EXPERIMENTAL_ROWS.map((row) => ({
  ...row,
  choices: () => [false, true] as const,
}));

function rowsFor(panel: SettingsPanel) {
  return panel.tab === "experimental" ? EXPERIMENTAL : ROWS;
}

const NL = "\n";
const CURSOR = "› ";
const INDENT = "  ";
const KEY_CELLS = Math.max(...ROWS.map((r) => r.key.length)) + INDENT.length;
const HEADING = "Settings  ";
const TAB_MARGIN = " ";
const TAB_CELLS = TABS.reduce((sum, { label }) => sum + cells(label) + 2, cells(TAB_MARGIN));

export function settingsTabs(active: SettingsTab, width: number) {
  const row = [chunk(TAB_MARGIN)];
  if (width >= TAB_CELLS + cells(HEADING)) {
    row.push(bold(TONE.cream.fg(HEADING)));
  }
  for (const { id, label } of TABS) {
    if (id === active) {
      row.push(bold(TONE.accent.fg(`[${label}]`)));
    } else if (width >= TAB_CELLS) {
      row.push(TONE.subtle.fg(` ${label} `));
    }
  }
  return new StyledText(row);
}

/** The cursor is on one of the host's rows. */
export function onHostRow(panel: SettingsPanel) {
  return panel.tab === "experimental" || panel.row >= LOCAL_ROWS.length;
}

export function switchedTab(panel: SettingsPanel): SettingsPanel {
  const index = TABS.findIndex(({ id }) => id === panel.tab);
  const tab = (TABS[index + 1] ?? TABS[0]).id;
  return { ...panel, tab, row: tab === "experimental" || tab === "general" ? 0 : panel.row };
}

export function selectedMcpServer(panel: SettingsPanel): McpServerStatus | null {
  return (panel.mcpServers ?? [])[panel.mcpRow ?? 0] ?? null;
}

/** The panel with its cursor `delta` rows on, around. */
export function movedPanel(panel: SettingsPanel, delta: number): SettingsPanel {
  if (panel.tab === "mcp") {
    const count = panel.mcpServers?.length ?? 0;
    const row = count > 0 ? ((panel.mcpRow ?? 0) + delta + count) % count : 0;
    return { ...panel, mcpRow: row };
  }
  const count = rowsFor(panel).length;
  return { ...panel, row: (panel.row + delta + count) % count };
}

function stepped<K extends keyof Settings>(
  row: SettingRow<K>,
  panel: SettingsPanel,
  delta: number,
) {
  const choices = row.choices(panel);
  const { length } = choices;
  const at = choices.indexOf(panel.values[row.key]);
  const next = choices[(at + delta + length) % length];
  const patch: Partial<Settings> = {};
  if (next !== undefined && next !== panel.values[row.key]) {
    patch[row.key] = next;
  }
  return patch;
}

/** The change to the selected value and any settings it leaves invalid. */
export function steppedSetting(panel: SettingsPanel, delta: number): Partial<Settings> {
  const row = rowsFor(panel)[panel.row];
  if (row?.key === "panchestrator.maxAgents") {
    const current = panel.values[row.key];
    const next = Math.max(1, current + delta);
    return next === current ? {} : { [row.key]: next };
  }
  const patch = row ? stepped(row, panel, delta) : {};
  return { ...patch, ...dependentSettings(panel, patch) };
}

/** Cells for the widest value any row shows, picked. */
function valueCells(panel: SettingsPanel) {
  const widths = rowsFor(panel).flatMap((r) =>
    [...r.choices(panel), panel.values[r.key]].map((value) => cells(settingLabel(r.key, value))),
  );
  return Math.max(...widths) + 6;
}

/** `text` padded with spaces to `width` cells. */
function padCells(text: string, width: number) {
  return text + " ".repeat(Math.max(0, width - cells(text)));
}

type Paint = (text: string) => TextChunk;

/** A stretch of a row; one with fewer cells left than `min` is left out, and so is the rest of the row. */
interface Part {
  text: string;
  paint: Paint;
  min?: number;
}

/** A note shorter than this would say nothing. */
const NOTE_MIN = 6;

/** `parts` as one line of at most `width` cells. */
function lineOf(parts: Part[], width: number): TextChunk[] {
  const line: TextChunk[] = [];
  let room = width;
  for (const { text, paint, min = 1 } of parts) {
    if (room < min) {
      break;
    }
    const shown = clipCells(text, room);
    line.push(paint(shown));
    room -= cells(shown);
  }
  return [...line, chunk(NL)];
}

const strong =
  (paint: Paint): Paint =>
  (text) =>
    bold(paint(text));

interface RowView {
  row: AnyRow;
  panel: SettingsPanel;
  picked: boolean;
  /** the transcript's width: the row is cut to it, so it is one line */
  width: number;
}

function keyCell({ row, picked }: RowView) {
  return `${picked ? CURSOR : INDENT}${row.label ?? row.key}`.padEnd(KEY_CELLS + INDENT.length);
}

function rowChunks(view: RowView): TextChunk[] {
  const { row, panel, picked } = view;
  const value = settingLabel(row.key, panel.values[row.key]);
  const shown = padCells(picked ? `‹ ${value} ›` : `  ${value}`, valueCells(panel));
  const accent = strong(TONE.accent.fg);
  return lineOf(
    [
      { text: keyCell(view), paint: picked ? accent : TONE.cream.fg },
      { text: shown, paint: picked ? accent : chunk },
      { text: row.about, paint: TONE.subtle.fg, min: NOTE_MIN },
    ],
    view.width,
  );
}

function fixedChunks(view: RowView, alias: string): TextChunk[] {
  const { row, panel, picked } = view;
  const value = padCells(`  ${settingLabel(row.key, panel.values[row.key])}`, valueCells(panel));
  return lineOf(
    [
      { text: keyCell(view), paint: picked ? strong(TONE.subtle.fg) : TONE.subtle.fg },
      { text: value, paint: TONE.cream.fg },
      { text: `read-only on ${alias}`, paint: TONE.yellow.fg, min: NOTE_MIN },
      { text: ` · ${row.about}`, paint: TONE.subtle.fg, min: NOTE_MIN },
    ],
    view.width,
  );
}

function rowView(panel: SettingsPanel, width: number, row: AnyRow, at: number): RowView {
  return { row, panel, picked: at === panel.row, width };
}

function hostChunks(panel: SettingsPanel, width: number, offset: number): TextChunk[] {
  const rows = rowsFor(panel).slice(offset);
  const views = rows.map((r, i) => rowView(panel, width, r, offset + i));
  const { host } = panel;
  if (!host) {
    return views.flatMap((view) => rowChunks(view));
  }
  const head = `${host} · the host's defaults, read-only here`;
  const fixed = views.flatMap((view) => fixedChunks(view, host));
  return [chunk(NL), ...lineOf([{ text: head, paint: TONE.subtle.fg }], width), ...fixed];
}

const TITLE_LINES = 1;

/** Lines a remote host's rows start below the TUI's: a blank one and the host's heading. */
const REMOTE_HEAD_LINES = 2;

/**
 * The panel as the transcript shows it, `width` cells wide: a title line, then a row per setting, a remote host's
 * read-only.
 */
export function settingsText(panel: SettingsPanel, width: number) {
  if (panel.tab === "mcp") {
    return mcpSettingsText(panel.mcpServers ?? [], panel.mcpRow ?? 0, panel.host, width);
  }
  const local = panel.tab === "experimental" ? [] : LOCAL_ROWS;
  const rows = local.flatMap((r, i) => rowChunks(rowView(panel, width, r, i)));
  const saved = panel.host ? "local changes saved to config.json" : "saved to config.json";
  const title = { text: `↑↓ pick · ←→ change · ${saved}`, paint: TONE.cream.fg };
  return new StyledText([
    ...lineOf([title], width),
    ...rows,
    ...hostChunks(panel, width, local.length),
  ]);
}

/** The line the picked row is drawn on. */
export function pickedLine(panel: SettingsPanel, providers: ProvidersPanel) {
  const { tab, row, mcpRow, host } = panel;
  if (tab === "providers") {
    return TITLE_LINES + providers.row;
  }
  if (tab === "mcp") {
    return TITLE_LINES + (mcpRow ?? 0);
  }
  const below = host && onHostRow(panel) ? REMOTE_HEAD_LINES : 0;
  return TITLE_LINES + row + below;
}
