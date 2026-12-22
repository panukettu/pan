import { bold, StyledText, type TextChunk } from "@opentui/core";

import { cells, clipCells, clipStart, wrapCells } from "../native/cells.ts";
import { stripTerminalEscapes } from "../shared/ansi.ts";
import { shortCommit } from "../shared/git.ts";
import type { BranchReview, FileChange, FolderEntry, PanClient } from "../types.ts";
import { type BranchEntry, branchName, branchRows } from "./files-branch.ts";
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
  /** the session the folder belongs to; empty without one */
  session: string;
  tab: Tab;
  folder: string;
  rows: ListRow[];
  row: number;
  preview: Preview | null;
  offset: number;
  loading: "opening" | "list" | "preview" | null;
  message: string;
  /** null until the Changes tab has read the folder's Git status */
  changes: number | null;
  /** the session's worktree branch, which the Branch tab reviews; null without one */
  branch: BranchReview | null;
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

async function readBranch(client: PanClient, panel: FilesPanel) {
  const branch = await client.branchReview(panel.session);
  return withRows({ ...panel, branch }, branch ? branchRows(branch) : [], "no commits");
}

async function readList(client: PanClient, panel: FilesPanel) {
  const { cwd, folder } = panel;
  if (panel.tab === "branch") {
    return readBranch(client, panel);
  }
  if (panel.tab === "files") {
    const entries = await client.listFolder({ cwd, path: folder });
    return withRows(panel, folderRows(entries, folder), "empty folder");
  }
  const changes = await client.fileChanges(cwd);
  const counted = { ...panel, changes: changes?.length ?? null };
  return withRows(counted, changeRows(changes ?? []), changes ? "no changes" : "not a git repo");
}

async function checkHost(client: PanClient, panel: FilesPanel): Promise<FilesPanel | string> {
  const { capabilities } = await client.hostInfo();
  if (!capabilities.includes("files")) {
    return "host does not support files";
  }
  const reviewed = panel.session && capabilities.includes("branchReview");
  const branch = reviewed ? await client.branchReview(panel.session) : null;
  const tab = branch && !branch.checkedOut ? "branch" : "files";
  return { ...panel, branch, tab, loading: "list" };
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
    return await readPreview(client, panel, panel.preview);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (panel.loading === "opening") {
      return message;
    }
    return { ...panel, loading: null, message, rows: panel.preview ? panel.rows : [] };
  }
}

function browse(panel: FilesPanel, folder: string): FilesPanel {
  const { cwd, session, tab, branch } = panel;
  return { ...openFiles(cwd, session), tab, branch, folder, loading: "list" };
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

function tabsOf({ branch }: FilesPanel): Tab[] {
  return branch ? ["files", "changes", "branch"] : ["files", "changes"];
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
    const tabs = tabsOf(panel);
    const tab = tabs[(tabs.indexOf(panel.tab) + 1) % tabs.length] ?? "files";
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
  return `Branch · ${branch?.files.length ?? 0}`;
}

function location(panel: FilesPanel) {
  const { tab, folder, preview, branch } = panel;
  if (preview) {
    const { entry } = preview;
    return `${entry.kind} · ${entry.kind === "commit" ? entry.name : entry.path}`;
  }
  if (tab === "branch" && branch) {
    return branchName(branch);
  }
  const root = panel.cwd.split("/").filter(Boolean).at(-1) ?? "/";
  return tab === "files" && folder ? `${root}/${folder}` : root;
}

function title(panel: FilesPanel, width: number) {
  const labels = tabsOf(panel).map((tab) => ({ tab, text: tabLabel(panel, tab) }));
  const used = labels.reduce((sum, { text }) => sum + cells(text) + 2, 0);
  return [
    ...labels.flatMap(({ tab, text }) => [
      tab === panel.tab ? bold(TONE.accent.fg(text)) : TONE.subtle.fg(text),
      chunk("  "),
    ]),
    TONE.cream.fg(clipStart(singleLine(location(panel)), width - used)),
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
