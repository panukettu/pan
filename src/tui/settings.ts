import { StyledText, type TextChunk, bold } from "@opentui/core";

import {
  COMPOSER_STYLES,
  PAN_LOCATIONS,
  WORKTREE_CLEANUPS,
  WORKTREE_MODES,
} from "../shared/modes.ts";
import type { Settings } from "../types.ts";
import { TONE, chunk } from "./theme.ts";

/** One `/settings` row: a config key, the values it cycles through, and what it sets. */
interface SettingRow<K extends keyof Settings> {
  key: K;
  choices: readonly Settings[K][];
  about: string;
}

type AnyRow = { [K in keyof Settings]: SettingRow<K> }[keyof Settings];

/** The `/settings` panel: the values it shows and the row its cursor is on. */
export interface SettingsPanel {
  values: Settings;
  row: number;
}

const ROWS: AnyRow[] = [
  { key: "composerStyle", choices: COMPOSER_STYLES, about: "the composer's layout" },
  {
    key: "panLocation",
    choices: PAN_LOCATIONS,
    about: "the side of the composer the mascot is on",
  },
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

const NL = "\n";
const CURSOR = "› ";
const INDENT = "  ";
const KEY_CELLS = Math.max(...ROWS.map((r) => r.key.length)) + INDENT.length;
const VALUE_CELLS = Math.max(...ROWS.flatMap((r) => r.choices.map((c) => c.length))) + 6;
const TITLE = "settings · ↑↓ pick · ←→ change · esc closes · each change is saved to config.json";

/** The panel with its cursor `delta` rows on, around. */
export function movedPanel(panel: SettingsPanel, delta: number): SettingsPanel {
  return { ...panel, row: (panel.row + delta + ROWS.length) % ROWS.length };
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
  const row = ROWS[panel.row];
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

/** The panel as the transcript shows it: a title line, then a row per setting. */
export function settingsText({ values, row }: SettingsPanel) {
  const rows = ROWS.flatMap((r, i) => rowChunks(r, values, i === row));
  return new StyledText([bold(TONE.cream.fg(TITLE)), chunk(NL + NL), ...rows]);
}
