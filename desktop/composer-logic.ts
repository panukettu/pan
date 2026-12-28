import type { ClipboardEvent, KeyboardEvent } from "react";

import type { Delivery, PermissionMode, StartRequest } from "../src/client/client.ts";
import {
  addAttachment,
  afterSend,
  EMPTY_DRAFT,
  prepareSend,
  syncAttachments,
  type DraftAttachment,
} from "../src/shared/drafts.ts";
import { nextPermissionMode } from "../src/shared/modes.ts";
import { fromPath, pastedPaths, saveFiles } from "./composer-draft.ts";
import { drop as dropHeld, giveBack, take } from "./composer-held.ts";
import { complete, partial, route } from "./composer-slash.ts";
import type { Composer, Held, Suggestion } from "./composer-types.ts";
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
  const { marked, pending, host, detail } = c.desk.snapshot();
  if (isCommand(c.entry.text)) {
    return true;
  }
  if (!host?.capabilities.includes("followups")) {
    const waiting = marked.length
      ? pending.some((p) => marked.includes(p.sessionId))
      : detail?.prompts.length;
    if (waiting) {
      return false;
    }
  }
  return Boolean(marked.length) || !readOnly(c);
}

export function followupsOf(c: Composer) {
  const { host, detail, marked } = c.desk.snapshot();
  if (!marked.length && host?.capabilities.includes("followups")) {
    return detail?.followups;
  }
  return undefined;
}

/** What Enter does during a turn. An agent that cannot steer queues instead. */
export function enterDelivery(c: Composer): Delivery {
  return followupsOf(c)?.canSteer ? c.desk.snapshot().midTurn : "queue";
}

export function sendTitle(c: Composer) {
  const queue = followupsOf(c);
  if (!queue || isCommand(c.entry.text)) {
    return "Send";
  }
  if (running(c)) {
    return enterDelivery(c) === "steer" ? "Steer turn" : "Queue follow-up";
  }
  return queue.messages.length ? "Queue follow-up" : "Send";
}

function hasTarget(c: Composer) {
  const { selected, marked } = c.desk.snapshot();
  return isCommand(c.entry.text) || Boolean(selected || marked.length || c.agents.length);
}

export function canSend(c: Composer) {
  const { connection } = c.desk.snapshot();
  const content = Boolean(c.entry.text.trim());
  const ready = !c.desk.sending() && !c.sending && connection === "connected";
  return ready && content && hasTarget(c) && canWrite(c);
}

export async function applyPermissions(c: Composer, mode: PermissionMode) {
  c.desk.setPermissions(mode);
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
  const { text, images } = prepareSend(c.entry);
  return {
    text: isCommand(c.entry.text) ? text.trim() : text,
    cwd: c.cwd,
    permissions: c.permissions,
    agents: c.agents,
    ...(images.length ? { images } : {}),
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

async function run(c: Composer, held: Held, delivery: Delivery) {
  const sent = request(c);
  if (!isCommand(c.entry.text)) {
    return { done: await c.desk.submit(sent, delivery) };
  }
  return route({
    desk: c.desk,
    request: sent,
    cwd: c.cwd,
    pickModel: () => focusModel(c),
    restore: () => c.store.update((all) => giveBack(all, held)),
  });
}

/** What the host delivers as a message; other commands act on the draft and leave it until they are done. */
function delivers(text: string) {
  return !isCommand(text) || /^\s*\/(?:new|steer)\s+\S/u.test(text);
}

function tidy(c: Composer) {
  c.setRecall({ index: -1, stash: EMPTY_DRAFT });
  c.setReview(null);
}

function begin(c: Composer, held: Held) {
  c.setSending(true);
  if (delivers(held.draft.text)) {
    c.store.update((all) => take(all, held));
    tidy(c);
  }
}

function settle(c: Composer, held: Held, done: boolean) {
  const { draft, key } = held;
  if (done) {
    c.store.remember(prepareSend(draft).text);
  }
  if (delivers(draft.text)) {
    c.store.update((all) => (done ? dropHeld(all, held) : giveBack(all, held)));
  } else if (done) {
    c.edit((current) => afterSend(current, draft), key);
    tidy(c);
  }
}

export async function submit(c: Composer, delivery = c.desk.midTurnDelivery()) {
  if (!canSend(c)) {
    return;
  }
  const target = { cwd: c.desk.snapshot().cwd, agents: c.store.agents };
  const held = { key: c.key, draft: c.entry, target };
  begin(c, held);
  try {
    const { done, notice = "" } = await run(c, held, delivery);
    settle(c, held, done);
    c.notify(notice);
  } catch (error) {
    settle(c, held, false);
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
  c.setReview({ original: c.entry, pending: true });
  try {
    const next = await c.desk.api.enhance({ draft: text, cwd });
    c.edit((current) => (current === c.entry ? syncAttachments(current, next) : current), c.key);
    c.setReview((now) => (now?.original === c.entry ? { ...now, pending: false } : now));
  } catch (error) {
    c.setReview(null);
    c.desk.report(error);
  }
}

function attach(c: Composer, attachments: DraftAttachment[]) {
  c.edit((current) => {
    let draft = current;
    for (const item of attachments) {
      draft = addAttachment(draft, item);
    }
    return draft;
  });
}

/** A remote host can't read local files; says so and refuses. */
function refuseRemote(c: Composer) {
  const { remote } = c.desk.snapshot();
  if (remote) {
    c.desk.report(`files need a local host · ${remote} is remote`);
  }
  return Boolean(remote);
}

export async function attachFiles(c: Composer, files: File[]) {
  if (refuseRemote(c)) {
    return;
  }
  try {
    attach(c, await saveFiles(c.desk, files));
  } catch (error) {
    c.desk.report(error);
  }
}

function attachPaths(c: Composer, paths: string[]) {
  if (!refuseRemote(c)) {
    attach(c, paths.map(fromPath));
  }
}

export function paste(c: Composer, event: ClipboardEvent<HTMLTextAreaElement>) {
  const files = [...event.clipboardData.files];
  const paths = pastedPaths(event.clipboardData.getData("text/plain"));
  if (files.length) {
    event.preventDefault();
    void attachFiles(c, files);
  } else if (paths && !c.desk.snapshot().remote) {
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
  const saved = index === -1 ? c.entry : stash;
  c.setRecall({ index: next, stash: saved });
  c.edit(() => (next === -1 ? saved : { text: lines[next] ?? "", attachments: [] }));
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

/** The typed text, with a token the edit broke removed whole and the caret left where the token was. */
export function typeText(c: Composer, node: HTMLTextAreaElement) {
  const typed = node.value;
  const { text } = syncAttachments(c.entry, typed);
  const cursor = Math.max(0, node.selectionStart - (typed.length - text.length));
  if (text !== typed) {
    node.value = text;
    node.setSelectionRange(cursor, cursor);
  }
  c.setText(text, cursor);
}

export function pickSuggestion(c: Composer, row: Suggestion) {
  const node = c.refs.input.current;
  if (node && row.cursor !== undefined) {
    node.value = row.value;
    node.setSelectionRange(row.cursor, row.cursor);
  }
  c.setText(row.value, row.cursor);
}

function suggestionPick(c: Composer, event: Key, row: Suggestion) {
  if (event.key === "Tab" && !event.shiftKey) {
    if (row.cursor !== undefined || c.active > 0) {
      pickSuggestion(c, row);
    } else {
      c.setText(complete(c.entry.text, c.rows));
    }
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
  if (accept && (row.cursor !== undefined || partial(c.entry.text, row))) {
    pickSuggestion(c, row);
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
    const { original } = c.review;
    c.edit(() => original);
    c.setReview(null);
    return true;
  }
  if (c.recall.index !== -1) {
    c.edit(() => c.recall.stash);
    c.setRecall({ index: -1, stash: EMPTY_DRAFT });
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

function pickAttachment(c: Composer) {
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
    "prompt.attach": () => pickAttachment(c),
    "prompt.model": () => focusModel(c),
    "prompt.permissions": () => cyclePermissions(c),
  };
  handlers[id]?.();
}
