import type { ClipboardEvent, KeyboardEvent } from "react";

import type { PermissionMode, StartRequest } from "../src/client/client.ts";
import { imageType } from "../src/shared/images.ts";
import { nextPermissionMode } from "../src/shared/modes.ts";
import { EMPTY, fromPath, imagePaths, otherFiles, saveImages } from "./composer-draft.ts";
import { complete, partial, route } from "./composer-slash.ts";
import type { Composer, DraftEntry, Picture, Suggestion } from "./composer-types.ts";
import type { Command } from "./keys.ts";

type Key = KeyboardEvent<HTMLTextAreaElement>;
const BUSY_STATES = new Set(["running", "waiting", "starting"]);

export function isCommand(text: string) {
  const start = text.trimStart();
  return start.startsWith("/") || start.startsWith("!");
}

export function running(c: Composer) {
  return BUSY_STATES.has(c.desk.snapshot().detail?.session.state ?? "idle");
}

export function readOnly(c: Composer) {
  const session = c.desk.snapshot().detail?.session;
  return Boolean(session?.transcriptOnly || session?.busyElsewhere);
}

function canWrite(c: Composer) {
  const { detail, marked } = c.desk.snapshot();
  if (isCommand(c.entry.text) || marked.length) {
    return true;
  }
  return !readOnly(c) && !detail?.prompts.length;
}

function hasTarget(c: Composer) {
  const { selected, marked } = c.desk.snapshot();
  return isCommand(c.entry.text) || Boolean(selected || marked.length || c.agents.length);
}

export function canSend(c: Composer) {
  const { busy, connection } = c.desk.snapshot();
  const content = Boolean(c.entry.text.trim() || c.entry.images.length);
  const ready = !busy && !c.sending && connection === "connected";
  return ready && content && hasTarget(c) && canWrite(c);
}

export async function applyPermissions(c: Composer, mode: PermissionMode) {
  c.store.setChosen(mode);
  const session = c.desk.snapshot().detail?.session;
  if (!session) {
    return;
  }
  try {
    await c.desk.api.configure({ id: session.id, permissions: mode });
  } catch (error) {
    c.desk.report(error);
  }
}

function request(c: Composer): StartRequest {
  const { text, images } = c.entry;
  return {
    text: isCommand(text) ? text.trim() : text,
    cwd: c.cwd,
    permissions: c.permissions,
    agents: c.agents,
    ...(images.length ? { images: images.map((image) => image.path) } : {}),
  };
}

export function focusModel(c: Composer) {
  const select = c.refs.model.current;
  const [first] = c.agents;
  if (select) {
    select.focus();
  } else if (first && !c.desk.snapshot().detail) {
    c.setTuning(first.profile);
  }
}

async function run(c: Composer) {
  const sent = request(c);
  if (!isCommand(sent.text)) {
    return { done: await c.desk.submit(sent) };
  }
  return route({
    desk: c.desk,
    request: sent,
    cwd: c.cwd,
    setPermissions: c.store.setChosen,
    pickModel: () => focusModel(c),
    restore: () => c.edit((current) => (current === EMPTY ? c.entry : current), c.key),
  });
}

/** A sent draft goes to history; its composer empties unless edited while the send was in flight. */
function sent(c: Composer, entry: DraftEntry, key: string) {
  c.store.remember(entry.text);
  c.edit((current) => (current === entry ? EMPTY : current), key);
  c.setRecall({ index: -1, stash: "" });
  c.setReview(null);
}

export async function submit(c: Composer) {
  if (!canSend(c)) {
    return;
  }
  const { key, entry } = c;
  c.setSending(true);
  try {
    const outcome = await run(c);
    if (outcome.done) {
      sent(c, entry, key);
    }
    c.notify(outcome.notice ?? "");
  } catch (error) {
    c.desk.report(error);
  } finally {
    c.setSending(false);
  }
}

export async function enhance(c: Composer) {
  const { text } = c.entry;
  if (!text.trim() || c.review?.pending) {
    c.notify(text.trim() ? "" : "nothing to enhance");
    return;
  }
  const cwd = c.desk.snapshot().detail?.session.cwd ?? c.cwd;
  c.setReview({ original: text, pending: true });
  try {
    const next = await c.desk.api.enhance({ draft: text, cwd });
    c.edit((current) => (current === c.entry ? { ...current, text: next } : current), c.key);
    c.setReview((now) => (now?.original === text ? { ...now, pending: false } : now));
  } catch (error) {
    c.setReview(null);
    c.desk.report(error);
  }
}

function attach(c: Composer, pictures: Picture[]) {
  c.edit((current) => ({
    ...current,
    images: [
      ...current.images,
      ...pictures.filter((p) => !current.images.some((image) => image.path === p.path)),
    ],
  }));
}

function insertPaths(c: Composer, paths: string[]) {
  if (paths.length) {
    c.edit((current) => ({
      ...current,
      text: [current.text.trimEnd(), ...paths].filter(Boolean).join(" "),
    }));
  }
}

/** A remote host can't read local files; says so and refuses. */
function refuseRemote(c: Composer) {
  const { remote } = c.desk.snapshot();
  if (remote) {
    c.desk.report(`files need a local host · ${remote} is remote`);
  }
  return Boolean(remote);
}

/** Images attach; other files go in as paths, or are named in an error when the webview hides them. */
export async function attachFiles(c: Composer, files: File[]) {
  if (refuseRemote(c)) {
    return;
  }
  const { paths, missing } = otherFiles(files);
  insertPaths(c, paths);
  if (missing.length) {
    c.desk.report(
      `can't attach ${missing.join(", ")} · only images attach here; paste the file's path instead`,
    );
  }
  try {
    attach(c, await saveImages(c.desk, files));
  } catch (error) {
    c.desk.report(error);
  }
}

/** Absolute paths: images attach, the rest is written into the draft. */
function attachPaths(c: Composer, paths: string[]) {
  if (refuseRemote(c)) {
    return;
  }
  attach(c, paths.filter((path) => imageType(path)).map(fromPath));
  insertPaths(
    c,
    paths.filter((path) => !imageType(path)),
  );
}

export function paste(c: Composer, event: ClipboardEvent<HTMLTextAreaElement>) {
  const files = [...event.clipboardData.files];
  const paths = imagePaths(event.clipboardData.getData("text/plain"));
  if (files.length) {
    event.preventDefault();
    void attachFiles(c, files);
  } else if (paths) {
    event.preventDefault();
    attachPaths(c, paths);
  }
}

function filePath(line: string) {
  try {
    return [decodeURIComponent(new URL(line).pathname)];
  } catch {
    return [];
  }
}

function droppedPaths(data: DataTransfer) {
  return data
    .getData("text/uri-list")
    .split(/\r?\n/u)
    .filter((line) => line.startsWith("file://"))
    .flatMap(filePath);
}

/** Dropped files: by the file URLs the webview gives when it does, else by their bytes. */
export function drop(c: Composer, event: DragEvent) {
  const data = event.dataTransfer;
  const files = [...(data?.files ?? [])];
  const paths = data ? droppedPaths(data) : [];
  if (!files.length && !paths.length) {
    return;
  }
  event.preventDefault();
  if (paths.length) {
    attachPaths(c, paths);
  } else {
    void attachFiles(c, files);
  }
}

function recallStep(c: Composer, older: boolean) {
  const { lines } = c.store;
  const { index, stash } = c.recall;
  const next = older ? index + 1 : index - 1;
  if (next >= lines.length || next < -1) {
    return false;
  }
  const saved = index === -1 ? c.entry.text : stash;
  c.setRecall({ index: next, stash: saved });
  c.setText(next === -1 ? saved : (lines[next] ?? ""));
  return true;
}

function suggestionMove(c: Composer, event: Key) {
  const steps: Record<string, number> = { ArrowDown: 1, ArrowUp: -1 };
  const step = steps[event.key];
  if (!step) {
    return false;
  }
  const count = c.rows.length;
  c.setHighlight({ text: c.entry.text, index: (c.active + step + count) % count });
  return true;
}

function suggestionPick(c: Composer, event: Key, row: Suggestion) {
  if (event.key === "Tab" && !event.shiftKey) {
    c.setText(c.active > 0 ? row.value : complete(c.entry.text, c.rows));
    return true;
  }
  if (event.key === "Escape") {
    c.dismiss(c.entry.text);
    return true;
  }
  return false;
}

function suggestionKey(c: Composer, event: Key) {
  const row = c.rows[c.active];
  if (!row) {
    return false;
  }
  if (suggestionPick(c, event, row)) {
    return true;
  }
  const accept = event.key === "Enter" && !event.shiftKey && !event.altKey;
  if (accept && partial(c.entry.text, row)) {
    c.setText(row.value);
    return true;
  }
  return suggestionMove(c, event);
}

function caretLine(node: HTMLTextAreaElement) {
  const { value, selectionStart, selectionEnd } = node;
  return {
    first: !value.slice(0, selectionStart).includes("\n"),
    last: !value.slice(selectionEnd).includes("\n"),
  };
}

function escape(c: Composer) {
  if (c.review && !c.review.pending) {
    c.setText(c.review.original);
    c.setReview(null);
    return true;
  }
  if (c.recall.index !== -1) {
    c.setText(c.recall.stash);
    c.setRecall({ index: -1, stash: "" });
    return true;
  }
  return false;
}

function modified(event: Key) {
  return event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;
}

function arrowKey(c: Composer, event: Key) {
  if (modified(event)) {
    return false;
  }
  const line = caretLine(event.currentTarget);
  if (event.key === "ArrowUp") {
    return line.first && recallStep(c, true);
  }
  const browsing = c.recall.index !== -1;
  return event.key === "ArrowDown" && line.last && browsing && recallStep(c, false);
}

function enterKey(c: Composer, event: Key) {
  if (event.key !== "Enter" || event.shiftKey) {
    return false;
  }
  if (event.altKey) {
    const node = event.currentTarget;
    node.setRangeText("\n", node.selectionStart, node.selectionEnd, "end");
    c.setText(node.value);
  } else {
    void submit(c);
  }
  return true;
}

function plainKey(c: Composer, event: Key) {
  if (event.key === "Escape") {
    return escape(c);
  }
  if (event.key === "Backspace" && !c.entry.text && c.entry.images.length) {
    c.edit((current) => ({ ...current, images: current.images.slice(0, -1) }));
    return true;
  }
  return enterKey(c, event) || arrowKey(c, event);
}

export function keyDown(c: Composer, event: Key) {
  if (event.nativeEvent.isComposing) {
    return;
  }
  if (suggestionKey(c, event) || plainKey(c, event)) {
    event.preventDefault();
  }
}

function cyclePermissions(c: Composer) {
  const current = c.desk.snapshot().detail?.session.permissions ?? c.permissions;
  const next = nextPermissionMode(current);
  void applyPermissions(c, next);
  c.notify(`permissions ${next}`);
}

function pickImage(c: Composer) {
  if (!refuseRemote(c)) {
    c.refs.file.current?.click();
  }
}

/** The composer's palette and keybinding commands. */
export function action(c: Composer, id: Command) {
  const handlers: Partial<Record<Command, () => void>> = {
    "session.stop": () => {
      if (running(c) && !readOnly(c)) {
        void c.desk.respond();
      }
    },
    "prompt.history": () => c.setSearching(true),
    "prompt.enhance": () => void enhance(c),
    "prompt.attach": () => pickImage(c),
    "prompt.model": () => focusModel(c),
    "prompt.permissions": () => cyclePermissions(c),
  };
  handlers[id]?.();
}
