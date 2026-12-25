import { bold, StyledText, type TextChunk } from "@opentui/core";

import { cells, clipCells, clipStart, wrapCells, wrapWords } from "../native/cells.ts";
import { stripTerminalEscapes } from "../shared/ansi.ts";
import { shortCommit } from "../shared/git.ts";
import type { FileChange, FolderEntry, PanClient } from "../types.ts";
import {
  type BranchEntry,
  type BranchState,
  branchName,
  branchRows,
  readReview,
  reviewOf,
} from "./files-branch.ts";
import { BOTTOM, TOP, borderLine, titleWidth } from "./lines.ts";
import { TAB } from "./md.ts";
import { chunk, clipRow, TONE, type Tone } from "./theme.ts";
import { windowStart } from "./view.ts";

interface Named<Kind> {
  kind: Kind;
  path: string;
  name: string;
}

type Leaf = FileChange | BranchEntry | Named<"file">;
type Entry = Leaf | Named<"directory">;
type ListRow = Entry | { kind: "heading"; text: string };
type Tab = "files" | "changes" | "branch";

interface Preview {
  entry: Leaf;
  text: string;
}

export interface FilesPanel {
  cwd: string;
  /** the session whose worktree branch the Branch tab reviews; empty without one or a host that can't */
  session: string;
  tab: Tab;
  folder: string;
  rows: ListRow[];
  row: number;
  preview: Preview | null;
  offset: number;
  /** `counts` reads the Changes and Branch totals, on opening and on `r` */
  loading: "opening" | "counts" | "list" | "preview" | null;
  message: string;
  /** null outside a Git repository */
  changes: number | null;
  branch: BranchState;
}

export interface FilesSize {
  width: number;
  height: number;
}

export function openFiles(cwd: string, session: string): FilesPanel {
  return {
    cwd,
    session,
    tab: "files",
    folder: "",
    rows: [],
    row: 0,
    preview: null,
    offset: 0,
    loading: "opening",
    message: "",
    changes: null,
    branch: null,
  };
}

function folderRows(entries: FolderEntry[], folder: string): Entry[] {
  return entries
    .toSorted((a, b) => Number(b.directory) - Number(a.directory))
    .map(({ name, directory }) => ({
      kind: directory ? ("directory" as const) : ("file" as const),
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

/** A branch gone since the tab opened takes its tab with it. */
function branchList(panel: FilesPanel): FilesPanel {
  const { branch } = panel;
  if (branch === null) {
    return { ...browse(panel, ""), tab: "files" };
  }
  if (typeof branch === "string") {
    return withRows(panel, [], branch);
  }
  return withRows(panel, branchRows(branch), "no commits");
}

/** The folder's Git changes; the error reading them, as text, so it shows on Changes alone. */
type ChangesState = FileChange[] | string | null;

async function readChanges(client: PanClient, cwd: string): Promise<ChangesState> {
  try {
    return await client.fileChanges(cwd);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function changeCount(changes: ChangesState) {
  return Array.isArray(changes) ? changes.length : null;
}

function changesList(panel: FilesPanel, changes: ChangesState) {
  const counted = { ...panel, changes: changeCount(changes) };
  if (typeof changes === "string") {
    return withRows(counted, [], changes);
  }
  return withRows(counted, changeRows(changes ?? []), changes ? "no changes" : "not a git repo");
}

/** A folder that fails to list while its review failed too is a removed worktree: the review error says why. */
async function readFolder(client: PanClient, panel: FilesPanel) {
  const { cwd, folder, branch } = panel;
  try {
    const entries = await client.listFolder({ cwd, path: folder });
    return withRows(panel, folderRows(entries, folder), "empty folder");
  } catch (error) {
    if (typeof branch === "string") {
      return withRows(panel, [], branch);
    }
    throw error;
  }
}

async function readList(client: PanClient, panel: FilesPanel) {
  if (panel.tab === "branch") {
    return branchList({ ...panel, branch: await readReview(client, panel.session) });
  }
  if (panel.tab === "files") {
    return readFolder(client, panel);
  }
  return changesList(panel, await readChanges(client, panel.cwd));
}

/** Both totals, then the shown tab's rows from the same reads; a removed worktree leaves only Branch. */
async function readCounts(client: PanClient, panel: FilesPanel): Promise<FilesPanel> {
  const [changes, branch] = await Promise.all([
    readChanges(client, panel.cwd),
    readReview(client, panel.session),
  ]);
  const counted = { ...panel, branch, changes: changeCount(changes) };
  const tabs = tabsOf(counted);
  const tab = tabs.includes(panel.tab) ? panel.tab : (tabs[0] ?? "files");
  const shown = tab === panel.tab ? counted : { ...browse(counted, ""), tab };
  if (tab === "branch") {
    return branchList(shown);
  }
  return tab === "changes" ? changesList(shown, changes) : { ...shown, loading: "list" };
}

async function checkHost(client: PanClient, panel: FilesPanel): Promise<FilesPanel | string> {
  const { capabilities } = await client.hostInfo();
  if (!capabilities.includes("files")) {
    return "host does not support files";
  }
  const session = capabilities.includes("branchReview") ? panel.session : "";
  return { ...panel, session, loading: "counts" };
}

async function previewText(client: PanClient, { cwd, session: id }: FilesPanel, entry: Leaf) {
  if (entry.kind === "commit") {
    return client.branchDiff({ id, commit: entry.path });
  }
  if (entry.kind === "branch") {
    return client.branchDiff({ id, path: entry.path });
  }
  return client.previewFile({ cwd, kind: entry.kind, path: entry.path });
}

async function readPreview(client: PanClient, panel: FilesPanel, { entry }: Preview) {
  const patch = await previewText(client, panel, entry);
  const text = stripTerminalEscapes(patch).replaceAll("\t", TAB);
  return { ...panel, loading: null, preview: { entry, text } };
}

async function readStage(client: PanClient, panel: FilesPanel) {
  if (panel.loading === "opening") {
    return checkHost(client, panel);
  }
  if (panel.loading === "counts") {
    return readCounts(client, panel);
  }
  if (panel.loading === "list" || !panel.preview) {
    return readList(client, panel);
  }
  return readPreview(client, panel, panel.preview);
}

export async function readFiles(
  client: PanClient,
  panel: FilesPanel,
): Promise<FilesPanel | string> {
  try {
    return await readStage(client, panel);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (panel.loading === "opening") {
      return message;
    }
    return { ...panel, loading: null, message, rows: panel.preview ? panel.rows : [] };
  }
}

function browse(panel: FilesPanel, folder: string): FilesPanel {
  const { cwd, session, tab, branch, changes } = panel;
  return { ...openFiles(cwd, session), tab, branch, changes, folder, loading: "list" };
}

function enter(panel: FilesPanel): FilesPanel {
  const entry = selected(panel);
  if (!entry || panel.preview || panel.loading) {
    return panel;
  }
  if (entry.kind === "directory") {
    return browse(panel, entry.path);
  }
  return { ...panel, preview: { entry, text: "" }, offset: 0, loading: "preview" };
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

/** False once the session's worktree is removed: there is no folder to browse or edit. */
export function checkedOut({ branch }: FilesPanel) {
  return reviewOf(branch)?.checkedOut !== false;
}

function tabsOf(panel: FilesPanel): Tab[] {
  if (panel.branch === null) {
    return ["files", "changes"];
  }
  return checkedOut(panel) ? ["files", "changes", "branch"] : ["branch"];
}

function clamp(index: number, limit: number) {
  return Math.max(0, Math.min(index, limit));
}

const MARGIN = 2;

function bodyHeight(size: FilesSize) {
  return Math.max(1, size.height);
}

function contentWidth(size: FilesSize) {
  return Math.max(1, size.width - MARGIN);
}

function move(panel: FilesPanel, delta: number, size: FilesSize): FilesPanel {
  if (panel.preview) {
    const limit = previewRows(panel.preview, contentWidth(size)).length - bodyHeight(size);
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
  if (panel.loading === "opening" || panel.loading === "counts") {
    return panel;
  }
  return navigate(panel, key, size);
}

function navigate(panel: FilesPanel, key: string, size: FilesSize): FilesPanel {
  if (key === "tab") {
    const tabs = tabsOf(panel);
    const tab = tabs[(tabs.indexOf(panel.tab) + 1) % tabs.length] ?? "files";
    return tab === panel.tab ? panel : { ...browse(panel, panel.folder), tab };
  }
  if (key === "r") {
    return { ...panel, loading: "counts", message: "" };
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
  const entry = panel.tab === "branch" ? undefined : selected(panel);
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
  if (entry.kind === "commit") {
    return [cursor, TONE.subtle.fg(`${shortCommit(entry.path)} `), paint(name)];
  }
  return [cursor, entry.kind === "directory" ? TONE.blue.fg(`${name}/`) : paint(name)];
}

function singleLine(text: string) {
  return stripTerminalEscapes(text).replaceAll(/\s/gu, " ");
}

function tabLabel({ changes, branch }: FilesPanel, tab: Tab) {
  if (tab === "files") {
    return "Files";
  }
  if (tab === "changes") {
    return changes === null ? "Changes" : `Changes · ${changes}`;
  }
  const review = reviewOf(branch);
  return review ? `Branch · ${review.files.length}` : "Branch";
}

function location(panel: FilesPanel) {
  const { tab, folder, preview, branch } = panel;
  if (preview) {
    const { entry } = preview;
    return `${entry.kind} · ${entry.kind === "commit" ? entry.name : entry.path}`;
  }
  const review = reviewOf(branch);
  if (tab === "branch" && review) {
    return branchName(review);
  }
  const root = panel.cwd.split("/").filter(Boolean).at(-1) ?? "/";
  return tab === "files" && folder ? `${root}/${folder}` : root;
}

function tabsRow(panel: FilesPanel, width: number) {
  const items = tabsOf(panel).map((tab) => ({ tab, text: tabLabel(panel, tab) }));
  const wide = items.reduce((sum, { text }) => sum + cells(text), 0) + (items.length - 1) * 2;
  const gap = wide <= width ? "  " : " ";
  return items.flatMap(({ tab, text }, i) => {
    const label = tab === panel.tab ? bold(TONE.accent.fg(text)) : TONE.subtle.fg(text);
    return i ? [chunk(gap), label] : [label];
  });
}

export function filesHeadBorder(panel: FilesPanel, width: number, frame: Tone) {
  const room = Math.max(1, width - 6);
  return borderLine([{ chunks: tabsRow(panel, room), rank: 0 }], width, frame, TOP);
}

export function filesFootBorder(panel: FilesPanel, width: number, frame: Tone) {
  const clip = panel.preview?.entry.kind === "commit" ? clipCells : clipStart;
  const room = Math.max(1, titleWidth(width, BOTTOM) + 2);
  const label = TONE.cream.fg(clip(singleLine(location(panel)), room));
  return borderLine([{ chunks: [label], rank: 0 }], width, frame, BOTTOM);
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

/** A tone per patch line; each file's lines before its first hunk are its header. */
function diffTones(lines: string[]) {
  let header = lines[0]?.startsWith("--- ") ?? false;
  return lines.map((line) => {
    header = line.startsWith("diff --git ") || (header && !line.startsWith("@@"));
    return diffTone(line, header);
  });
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
  const lines = preview.text.replace(/\n$/u, "").split("\n");
  const tones = preview.entry.kind === "file" ? [] : diffTones(lines);
  const rows = lines.flatMap((line, i) =>
    wrapCells(line, Math.max(1, width)).map((part) => tones[i]?.fg(part) ?? chunk(part)),
  );
  wrapped.set(preview, { width, rows });
  return rows;
}

function body(panel: FilesPanel, size: FilesSize) {
  const width = contentWidth(size);
  const height = bodyHeight(size);
  if (panel.loading || panel.message) {
    return wrapWords(singleLine(panel.message || "loading…"), width)
      .slice(0, height)
      .map((line) => [TONE.subtle.fg(line)]);
  }
  if (panel.preview) {
    const rows = previewRows(panel.preview, width);
    const start = clamp(panel.offset, rows.length - height);
    return rows.slice(start, start + height).map((row) => [row]);
  }
  const start = windowStart(panel.row, panel.rows.length, height);
  return panel.rows
    .slice(start, start + height)
    .map((entry, i) => entryRow(entry, start + i === panel.row));
}

export function filesText(panel: FilesPanel, size: FilesSize) {
  const width = contentWidth(size);
  const rows = body(panel, size);
  return new StyledText(rows.flatMap((row, i) => [chunk(i ? "\n " : " "), ...clipRow(row, width)]));
}
