import { StyledText, type TextChunk, bold } from "@opentui/core";

import {
  COMPOSER_STYLES,
  IMG_PROVIDERS,
  PAN_LOCATIONS,
  PERMISSION_MODES,
  WORKTREE_CLEANUPS,
  WORKTREE_MODES,
} from "../shared/modes.ts";
import type { ModelCatalogMap, SessionModel, Settings } from "../types.ts";
import { cells, clipCells } from "./cells.ts";
import { TONE, chunk } from "./theme.ts";

/** The `/settings` panel: the values it shows, the row its cursor is on, the profiles a profile row cycles through. */
export interface SettingsPanel {
  values: Settings;
  row: number;
  profiles: string[];
  /** the models each profile last offered: the panchestrator's model and effort rows cycle through them */
  models: ModelCatalogMap;
  /** a remote host's alias: its rows are shown, never changed or saved from the TUI */
  host: string | null;
}

/** One `/settings` row: a config key, the values it cycles through, and what it sets. */
interface SettingRow<K extends keyof Settings> {
  key: K;
  choices: (panel: SettingsPanel) => readonly Settings[K][];
  about: string;
}

type AnyRow = { [K in keyof Settings]: SettingRow<K> }[keyof Settings];

const DEFAULT = "default";
const LIST_REFRESHES = [0, 5000, 10_000, 30_000, 60_000];
const TRANSCRIPT_CHARS = [24_000, 48_000, 96_000, 192_000, 384_000];
const MAX_AGENTS = [1, 2, 3, 4, 6, 8];

/** The counts, `value` among them. */
function counts(list: number[], value: number) {
  return [...new Set([...list, value])].toSorted((a, b) => a - b);
}

/** null (the default), then `names`, `value` among them; a name "default" would read as null, so it's left out. */
function named(names: string[], value: string | null) {
  return [...new Set([null, ...names.filter((n) => n !== DEFAULT), value])];
}

function orchestratorModels({ models, values }: SettingsPanel) {
  return models[values["panchestrator.profile"]] ?? [];
}

/** The efforts the panchestrator's model takes; with the default model, those any of the profile's models take. */
function orchestratorEfforts(panel: SettingsPanel, model: string | null) {
  const models = orchestratorModels(panel);
  const picked = models.filter((m) => m.name === model || m.id === model);
  return [...new Set((model === null ? models : picked).flatMap((m: SessionModel) => m.efforts))];
}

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
];

/** The host's defaults: it applies them as it runs. */
const HOST_ROWS: AnyRow[] = [
  {
    key: "worktree",
    choices: () => WORKTREE_MODES,
    about: "new sessions run in the folder (none) or each in a worktree",
  },
  {
    key: "worktreeCleanup",
    choices: () => WORKTREE_CLEANUPS,
    about: "release keeps a session's worktree, or deletes it when clean",
  },
  { key: "permissions", choices: () => PERMISSION_MODES, about: "the mode new sessions start in" },
  { key: "askProfile", choices: ({ profiles }) => profiles, about: "/ask's profile unless named" },
  {
    key: "handoffChars",
    choices: ({ values }) => counts(TRANSCRIPT_CHARS, values.handoffChars),
    about: "the transcript a handoff carries, in characters",
  },
  {
    key: "consultChars",
    choices: ({ values }) => counts(TRANSCRIPT_CHARS, values.consultChars),
    about: "the transcript a consult carries, in characters",
  },
  { key: "img.provider", choices: () => IMG_PROVIDERS, about: "what /img generates with" },
  {
    key: "panchestrator.profile",
    choices: ({ profiles }) => profiles,
    about: "the profile opt+p launches; its model and effort go back to the default",
  },
  {
    key: "panchestrator.model",
    choices: (panel) =>
      named(
        orchestratorModels(panel).map((m) => m.name),
        panel.values["panchestrator.model"],
      ),
    about: "the panchestrator's model, from the profile's last-seen models",
  },
  {
    key: "panchestrator.effort",
    choices: (panel) =>
      named(
        orchestratorEfforts(panel, panel.values["panchestrator.model"]),
        panel.values["panchestrator.effort"],
      ),
    about: "the panchestrator's effort, among those its model takes",
  },
  {
    key: "panchestrator.maxAgents",
    choices: ({ values }) => counts(MAX_AGENTS, values["panchestrator.maxAgents"]),
    about: "the workers a panchestrator may run",
  },
  {
    key: "panchestrator.worktree",
    choices: () => WORKTREE_MODES,
    about: "a panchestrator's workers share the folder, or each get a worktree",
  },
];

const ROWS: AnyRow[] = [...LOCAL_ROWS, ...HOST_ROWS];

const NL = "\n";
const CURSOR = "› ";
const INDENT = "  ";
const KEY_CELLS = Math.max(...ROWS.map((r) => r.key.length)) + INDENT.length;
const TITLE = "settings · ↑↓ pick · ←→ change · esc closes · each change is saved to config.json";
const REMOTE_TITLE =
  "settings · ↑↓ pick · ←→ change · esc closes · this laptop's rows are saved to its config.json";

/** The cursor is on one of the host's rows. */
export function onHostRow(panel: SettingsPanel) {
  return panel.row >= LOCAL_ROWS.length;
}

/** The panel with its cursor `delta` rows on, around. */
export function movedPanel(panel: SettingsPanel, delta: number): SettingsPanel {
  const count = ROWS.length;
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

/** The change that steps the cursor row's value `delta` choices on, around, and what it leaves invalid. */
export function steppedSetting(panel: SettingsPanel, delta: number): Partial<Settings> {
  const row = ROWS[panel.row];
  const patch = row ? stepped(row, panel, delta) : {};
  return { ...patch, ...orchestratorFollow(panel, patch) };
}

/** A new panchestrator profile resets its model and effort; a new model drops an effort it doesn't take. */
function orchestratorFollow(panel: SettingsPanel, patch: Partial<Settings>): Partial<Settings> {
  if (patch["panchestrator.profile"] !== undefined) {
    return { "panchestrator.model": null, "panchestrator.effort": null };
  }
  const model = patch["panchestrator.model"];
  const effort = panel.values["panchestrator.effort"];
  if (model === undefined || effort === null) {
    return {};
  }
  return orchestratorEfforts(panel, model).includes(effort) ? {} : { "panchestrator.effort": null };
}

/** A value as the panel shows it; null is the default. */
function shownValue(value: Settings[keyof Settings]) {
  return value === null ? DEFAULT : String(value);
}

/** Cells for the widest value any row shows, picked. */
function valueCells(panel: SettingsPanel) {
  const shown = ROWS.flatMap((r) => [...r.choices(panel), panel.values[r.key]]);
  return Math.max(...shown.map((value) => cells(shownValue(value)))) + 6;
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
  return `${picked ? CURSOR : INDENT}${row.key}`.padEnd(KEY_CELLS + INDENT.length);
}

function rowChunks(view: RowView): TextChunk[] {
  const { row, panel, picked } = view;
  const value = shownValue(panel.values[row.key]);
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
  const value = padCells(`  ${shownValue(panel.values[row.key])}`, valueCells(panel));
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

function hostChunks(panel: SettingsPanel, width: number): TextChunk[] {
  const views = HOST_ROWS.map((r, i) => rowView(panel, width, r, LOCAL_ROWS.length + i));
  const { host } = panel;
  if (!host) {
    return views.flatMap((view) => rowChunks(view));
  }
  const head = `${host} · the host's defaults, read-only here`;
  const rows = views.flatMap((view) => fixedChunks(view, host));
  return [chunk(NL), ...lineOf([{ text: head, paint: TONE.subtle.fg }], width), ...rows];
}

/** Lines above the first row: the title and a blank one. */
const TITLE_LINES = 2;

/** Lines a remote host's rows start below the TUI's: a blank one and the host's heading. */
const REMOTE_HEAD_LINES = 2;

/**
 * The panel as the transcript shows it, `width` cells wide: a title line, then a row per setting, a remote host's
 * read-only.
 */
export function settingsText(panel: SettingsPanel, width: number) {
  const rows = LOCAL_ROWS.flatMap((r, i) => rowChunks(rowView(panel, width, r, i)));
  const title = { text: panel.host ? REMOTE_TITLE : TITLE, paint: strong(TONE.cream.fg) };
  return new StyledText([
    ...lineOf([title], width),
    chunk(NL),
    ...rows,
    ...hostChunks(panel, width),
  ]);
}

/** The line the picked row is drawn on. */
export function pickedLine({ row, host }: SettingsPanel) {
  const below = host && row >= LOCAL_ROWS.length ? REMOTE_HEAD_LINES : 0;
  return TITLE_LINES + row + below;
}
