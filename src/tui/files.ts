import { bold, StyledText, type TextChunk } from "@opentui/core";

import { cells, clipCells, clipStart, wrapCells } from "../native/cells.ts";
import { stripTerminalEscapes } from "../shared/ansi.ts";
import type { FileChange, FolderEntry, PanClient, PreviewRequest } from "../types.ts";
import { TAB } from "./md.ts";
import { chunk, clipRow, TONE, type Tone } from "./theme.ts";
import { windowStart } from "./view.ts";

type Entry = FileChange | { kind: "directory" | "file"; path: string; name: string };
type ListRow = Entry | { kind: "heading"; text: string };

interface Preview {
  target: PreviewRequest;
  text: string;
}

export interface FilesPanel {
  cwd: string;
  tab: "files" | "changes";
  folder: string;
  rows: ListRow[];
  row: number;
  preview: Preview | null;
  offset: number;
  loading: "opening" | "list" | "preview" | null;
  message: string;
  /** null until the Changes tab has read the folder's Git status */
  changes: number | null;
}

export interface FilesSize {
  width: number;
  height: number;
}

export function openFiles(cwd: string): FilesPanel {
  return {
    cwd,
    tab: "files",
    folder: "",
    rows: [],
    row: 0,
    preview: null,
    offset: 0,
    loading: "opening",
    message: "",
    changes: null,
  };
}

function folderRows(entries: FolderEntry[], folder: string): Entry[] {
  return entries
    .toSorted((a, b) => Number(b.directory) - Number(a.directory))
    .map(({ name, directory }) => ({
      kind: directory ? "directory" : "file",
      path: folder ? `${folder}/${name}` : name,
      name,
    }));
}

const GROUPS: FileChange["kind"][] = ["staged", "unstaged", "untracked"];

function changeRows(changes: FileChange[]): ListRow[] {
  const rows: ListRow[] = [];
  for (const kind of GROUPS) {
    const group = changes.filter((change) => change.kind === kind);
    if (group.length) {
      rows.push({ kind: "heading", text: `${kind} · ${group.length}` });
    }
    for (const change of group) {
      rows.push(change);
    }
  }
  return rows;
}

function selected({ rows, row }: FilesPanel) {
  const entry = rows[row];
  return entry?.kind === "heading" ? undefined : entry;
}

function withRows(panel: FilesPanel, rows: ListRow[], empty: string): FilesPanel {
  const old = selected(panel);
  const match = old
    ? rows.findIndex((entry) => entry.kind === old.kind && entry.path === old.path)
    : -1;
  const first = rows[0]?.kind === "heading" ? 1 : 0;
  const found = match !== -1;
  const preview = found ? panel.preview : null;
  return {
    ...panel,
    rows,
    preview,
    row: found ? match : first,
    loading: preview ? "preview" : null,
    message: rows.length ? "" : empty,
  };
}

async function readList(client: PanClient, panel: FilesPanel) {
  const { cwd, folder } = panel;
  if (panel.tab === "files") {
    const entries = await client.listFolder({ cwd, path: folder });
    return withRows(panel, folderRows(entries, folder), "empty folder");
  }
  const changes = await client.fileChanges(cwd);
  const counted = { ...panel, changes: changes?.length ?? null };
  return withRows(counted, changeRows(changes ?? []), changes ? "no changes" : "not a git repo");
}

async function checkHost(client: PanClient, panel: FilesPanel): Promise<FilesPanel | string> {
  const host = await client.hostInfo();
  return host.capabilities.includes("files")
    ? { ...panel, loading: "list" }
    : "host does not support files";
}

export async function readFiles(
  client: PanClient,
  panel: FilesPanel,
): Promise<FilesPanel | string> {
  try {
    if (panel.loading === "opening") {
      return await checkHost(client, panel);
    }
    if (panel.loading === "list" || !panel.preview) {
      return await readList(client, panel);
    }
    const { target } = panel.preview;
    const text = stripTerminalEscapes(await client.previewFile(target)).replaceAll("\t", TAB);
    return { ...panel, loading: null, preview: { target, text } };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (panel.loading === "opening") {
      return message;
    }
    return { ...panel, loading: null, message, rows: panel.preview ? panel.rows : [] };
  }
}

function browse(panel: FilesPanel, folder: string): FilesPanel {
  return { ...openFiles(panel.cwd), tab: panel.tab, folder, loading: "list" };
}

function enter(panel: FilesPanel): FilesPanel {
  const entry = selected(panel);
  if (!entry || panel.preview || panel.loading) {
    return panel;
  }
  if (entry.kind === "directory") {
    return browse(panel, entry.path);
  }
  const target = { cwd: panel.cwd, kind: entry.kind, path: entry.path };
  return { ...panel, preview: { target, text: "" }, offset: 0, loading: "preview" };
}

function back(panel: FilesPanel, key: string): FilesPanel | null {
  if (panel.preview) {
    return { ...panel, preview: null, loading: null, message: "" };
  }
  if (key !== "escape" && panel.tab === "files" && panel.folder) {
    return browse(panel, panel.folder.split("/").slice(0, -1).join("/"));
  }
  return null;
}

function clamp(index: number, limit: number) {
  return Math.max(0, Math.min(index, limit));
}

function bodyHeight(size: FilesSize) {
  return Math.max(1, size.height - 1);
}

function move(panel: FilesPanel, delta: number, size: FilesSize): FilesPanel {
  if (panel.preview) {
    const limit = previewRows(panel.preview, size.width).length - bodyHeight(size);
    const offset = clamp(clamp(panel.offset, limit) + delta, limit);
    return { ...panel, offset };
  }
  let row = clamp(panel.row + delta, panel.rows.length - 1);
  if (panel.rows[row]?.kind === "heading") {
    row += row === 0 ? 1 : Math.sign(delta);
  }
  return { ...panel, row };
}

export function filesKey(panel: FilesPanel, key: string, size: FilesSize): FilesPanel | null {
  if (["escape", "left", "backspace"].includes(key)) {
    return back(panel, key);
  }
  if (key === "q") {
    return null;
  }
  if (panel.loading === "opening") {
    return panel;
  }
  return navigate(panel, key, size);
}

function navigate(panel: FilesPanel, key: string, size: FilesSize): FilesPanel {
  if (key === "tab") {
    const tab = panel.tab === "files" ? "changes" : "files";
    return { ...browse(panel, panel.folder), tab };
  }
  if (key === "r") {
    return { ...panel, loading: "list", message: "" };
  }
  if (["right", "return", "kpenter", "linefeed"].includes(key)) {
    return enter(panel);
  }
  const page = bodyHeight(size);
  const steps: Record<string, number> = {
    up: -1,
    k: -1,
    down: 1,
    j: 1,
    pageup: -page,
    pagedown: page,
  };
  const delta = steps[key];
  return delta && !panel.loading ? move(panel, delta, size) : panel;
}

export function editorEntry(panel: FilesPanel) {
  const entry = selected(panel);
  const folder = panel.tab === "files" ? panel.folder : "";
  return { path: entry?.path ?? folder, directory: !entry || entry.kind === "directory" };
}

const BADGES: Record<string, Tone> = {
  M: TONE.yellow,
  A: TONE.green,
  D: TONE.red,
  "?": TONE.cyan,
};

function entryRow(entry: ListRow, picked: boolean) {
  if (entry.kind === "heading") {
    return [bold(TONE.cream.fg(entry.text))];
  }
  const cursor = TONE.accent.fg(picked ? "› " : "  ");
  const paint = picked ? TONE.accent.fg : chunk;
  if ("status" in entry) {
    const badge = BADGES[entry.status] ?? TONE.subtle;
    return [cursor, badge.fg(`${entry.status} `), paint(singleLine(entry.path))];
  }
  const name = singleLine(entry.name);
  return [cursor, entry.kind === "directory" ? TONE.blue.fg(`${name}/`) : paint(name)];
}

function singleLine(text: string) {
  return stripTerminalEscapes(text).replaceAll(/\s/gu, " ");
}

function title(panel: FilesPanel, width: number) {
  const { tab, folder, preview } = panel;
  const root = panel.cwd.split("/").filter(Boolean).at(-1) ?? "/";
  const here = tab === "files" && folder ? `${root}/${folder}` : root;
  const name = preview ? `${preview.target.kind} · ${preview.target.path}` : here;
  const files = tab === "files" ? bold(TONE.accent.fg("Files")) : TONE.subtle.fg("Files");
  const label = panel.changes === null ? "Changes" : `Changes · ${panel.changes}`;
  const changes = tab === "changes" ? bold(TONE.accent.fg(label)) : TONE.subtle.fg(label);
  return [
    files,
    chunk("  "),
    changes,
    chunk("  "),
    TONE.cream.fg(clipStart(singleLine(name), width - 9 - cells(label))),
  ];
}

function diffTone(line: string, header: boolean) {
  if (header) {
    return TONE.subtle;
  }
  if (line.startsWith("@@")) {
    return TONE.cyan;
  }
  if (line.startsWith("+")) {
    return TONE.green;
  }
  return line.startsWith("-") ? TONE.red : null;
}

interface Wrapped {
  width: number;
  rows: TextChunk[];
}

const wrapped = new WeakMap<Preview, Wrapped>();

function previewRows(preview: Preview, width: number) {
  const cached = wrapped.get(preview);
  if (cached?.width === width) {
    return cached.rows;
  }
  let header = /^(?:diff --git |--- )/u.test(preview.text);
  const rows: TextChunk[] = [];
  for (const line of preview.text.replace(/\n$/u, "").split("\n")) {
    header &&= !line.startsWith("@@");
    const tone = preview.target.kind === "file" ? null : diffTone(line, header);
    for (const part of wrapCells(line, Math.max(1, width))) {
      rows.push(tone ? tone.fg(part) : chunk(part));
    }
  }
  wrapped.set(preview, { width, rows });
  return rows;
}

function body(panel: FilesPanel, size: FilesSize) {
  const height = bodyHeight(size);
  if (panel.loading || panel.message) {
    return [[TONE.subtle.fg(clipCells(singleLine(panel.message || "loading…"), size.width))]];
  }
  if (panel.preview) {
    const rows = previewRows(panel.preview, size.width);
    const start = clamp(panel.offset, rows.length - height);
    return rows.slice(start, start + height).map((row) => [row]);
  }
  const start = windowStart(panel.row, panel.rows.length, height);
  return panel.rows
    .slice(start, start + height)
    .map((entry, i) => entryRow(entry, start + i === panel.row));
}

export function filesText(panel: FilesPanel, size: FilesSize) {
  const rows = body(panel, size);
  if (size.height > 1) {
    rows.unshift(title(panel, size.width));
  }
  return new StyledText(
    rows.flatMap((row, i) => [chunk(i ? "\n " : " "), ...clipRow(row, size.width)]),
  );
}
