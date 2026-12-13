import { StyledText, type TextChunk, bold } from "@opentui/core";

import {
  COMPOSER_STYLES,
  PAN_LOCATIONS,
  WORKTREE_CLEANUPS,
  WORKTREE_MODES,
} from "../shared/modes.ts";
import type { HostInfo, PanchestratorConfig, Settings } from "../types.ts";
import { TONE, chunk } from "./theme.ts";

/** One `/settings` row: a config key, the values it cycles through, and what it sets. */
interface SettingRow<K extends keyof Settings> {
  key: K;
  choices: readonly Settings[K][];
  about: string;
}

type AnyRow = { [K in keyof Settings]: SettingRow<K> }[keyof Settings];

/** A remote host's defaults: shown under its alias, never changed or saved from the TUI. */
export interface HostRows {
  alias: string;
  info: HostInfo;
}

/** The `/settings` panel: the values it shows, the row its cursor is on, a remote host's read-only rows. */
export interface SettingsPanel {
  values: Settings;
  row: number;
  host: HostRows | null;
}

/** The laptop's layout preferences; the config file keeps them. */
const LAYOUT_ROWS: AnyRow[] = [
  { key: "composerStyle", choices: COMPOSER_STYLES, about: "the composer's layout" },
  {
    key: "panLocation",
    choices: PAN_LOCATIONS,
    about: "the side of the composer the mascot is on",
  },
];

const ROWS: AnyRow[] = [
  ...LAYOUT_ROWS,
  {
    key: "worktree",
    choices: WORKTREE_MODES,
    about: "new sessions run in the folder (none) or each in a worktree",
  },
  {
    key: "worktreeCleanup",
    choices: WORKTREE_CLEANUPS,
    about: "release keeps a session's worktree, or deletes it when clean",
  },
];

/** A row shown, not changed: a remote host's default. */
interface FixedRow {
  key: string;
  value: string;
  about: string;
}

const NL = "\n";
const CURSOR = "› ";
const INDENT = "  ";
const KEY_CELLS = Math.max(...ROWS.map((r) => r.key.length)) + INDENT.length;
const VALUE_CELLS = Math.max(...ROWS.flatMap((r) => r.choices.map((c) => c.length))) + 6;
const TITLE = "settings · ↑↓ pick · ←→ change · esc closes · each change is saved to config.json";
const REMOTE_TITLE =
  "settings · ↑↓ pick · ←→ change · esc closes · layout is saved to this laptop's config.json";

function panchestratorText({ profile, model, maxAgents, worktree }: PanchestratorConfig) {
  return `${model ? `${profile}/${model}` : profile} · max ${maxAgents} · ${worktree}`;
}

function fixedRows({ info }: HostRows): FixedRow[] {
  return [
    { key: "worktree", value: info.worktree, about: "new sessions' folder or worktree" },
    { key: "worktreeCleanup", value: info.worktreeCleanup, about: "what release does" },
    { key: "permissions", value: info.permissions, about: "the mode new sessions start in" },
    {
      key: "panchestrator",
      value: panchestratorText(info.panchestrator),
      about: "what opt+p launches",
    },
  ];
}

/** Rows the panel changes: only the layout ones on a remote host. */
function editable(panel: SettingsPanel) {
  return panel.host ? LAYOUT_ROWS : ROWS;
}

function rowCount(panel: SettingsPanel) {
  return editable(panel).length + (panel.host ? fixedRows(panel.host).length : 0);
}

/** The cursor is on one of a remote host's rows. */
export function onHostRow(panel: SettingsPanel) {
  return panel.row >= editable(panel).length;
}

/** The panel with its cursor `delta` rows on, around. */
export function movedPanel(panel: SettingsPanel, delta: number): SettingsPanel {
  const count = rowCount(panel);
  return { ...panel, row: (panel.row + delta + count) % count };
}

function stepped<K extends keyof Settings>(row: SettingRow<K>, values: Settings, delta: number) {
  const { length } = row.choices;
  const at = row.choices.indexOf(values[row.key]);
  const next = row.choices[(at + delta + length) % length];
  const patch: Partial<Settings> = {};
  if (next !== undefined) {
    patch[row.key] = next;
  }
  return patch;
}

/** The change that steps the cursor row's value `delta` choices on, around. */
export function steppedSetting(panel: SettingsPanel, delta: number): Partial<Settings> {
  const row = editable(panel)[panel.row];
  return row ? stepped(row, panel.values, delta) : {};
}

function rowChunks(row: AnyRow, values: Settings, picked: boolean): TextChunk[] {
  const value = values[row.key];
  const shown = picked ? `‹ ${value} ›` : `  ${value}`;
  const key = `${picked ? CURSOR : INDENT}${row.key}`.padEnd(KEY_CELLS + INDENT.length);
  return [
    picked ? bold(TONE.accent.fg(key)) : TONE.cream.fg(key),
    picked ? bold(TONE.accent.fg(shown.padEnd(VALUE_CELLS))) : chunk(shown.padEnd(VALUE_CELLS)),
    TONE.subtle.fg(row.about),
    chunk(NL),
  ];
}

function fixedChunks(row: FixedRow, alias: string, picked: boolean): TextChunk[] {
  const key = `${picked ? CURSOR : INDENT}${row.key}`.padEnd(KEY_CELLS + INDENT.length);
  return [
    picked ? bold(TONE.subtle.fg(key)) : TONE.subtle.fg(key),
    TONE.cream.fg(`  ${row.value}`.padEnd(VALUE_CELLS)),
    TONE.yellow.fg(`read-only on ${alias}`),
    TONE.subtle.fg(` · ${row.about}`),
    chunk(NL),
  ];
}

function hostChunks(panel: SettingsPanel): TextChunk[] {
  const { host } = panel;
  if (!host) {
    return [];
  }
  const first = editable(panel).length;
  const rows = fixedRows(host).flatMap((r, i) =>
    fixedChunks(r, host.alias, first + i === panel.row),
  );
  const head = `${host.alias} · the host's defaults, read-only here`;
  return [chunk(NL), TONE.subtle.fg(head), chunk(NL), ...rows];
}

/** The panel as the transcript shows it: a title line, then a row per setting, then a remote host's rows. */
export function settingsText(panel: SettingsPanel) {
  const { values, row } = panel;
  const rows = editable(panel).flatMap((r, i) => rowChunks(r, values, i === row));
  const title = bold(TONE.cream.fg(panel.host ? REMOTE_TITLE : TITLE));
  return new StyledText([title, chunk(NL + NL), ...rows, ...hostChunks(panel)]);
}
