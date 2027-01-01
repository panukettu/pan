import type { QueuedMessage } from "../types.ts";
import { isLaunch } from "./composer.ts";
import type { TuiState } from "./state.ts";

/** The selected session's queue under the arrow keys; `edit`: the message whose text the composer holds. */
export interface QueuePanel {
  id: string;
  /** its last known place, picked when the message is gone */
  index: number;
  edit: QueuedMessage | null;
}

type QueueAction =
  | "previous"
  | "next"
  | "up"
  | "down"
  | "edit"
  | "steer"
  | "remove"
  | "resume"
  | "close";

export const QUEUE_KEYS: Partial<Record<string, QueueAction>> = {
  up: "previous",
  k: "previous",
  down: "next",
  j: "next",
  "shift+up": "up",
  K: "up",
  "shift+down": "down",
  J: "down",
  enter: "edit",
  e: "edit",
  s: "steer",
  x: "remove",
  delete: "remove",
  backspace: "remove",
  r: "resume",
  escape: "close",
  q: "close",
  tab: "close",
};

function covered({ timelinePanel, files, search, settings }: TuiState) {
  return timelinePanel ?? files ?? search ?? settings;
}

/** The queue the prompt bar shows. */
export function shownQueue(state: TuiState) {
  if (covered(state) || state.marked.size || isLaunch(state.focus)) {
    return null;
  }
  const queue = state.timelines.get(state.selected ?? "")?.followups;
  return queue?.messages.length ? queue : null;
}

export function openQueue(state: TuiState) {
  const first = shownQueue(state)?.messages[0];
  if (first) {
    state.queuePanel = { id: first.id, index: 0, edit: null };
  }
  state.notice = first ? "" : "queue empty";
}

/** The picked message and its place while the arrow keys are the queue's; null otherwise. */
export function pickedMessage(state: TuiState) {
  const panel = state.queuePanel;
  const messages = shownQueue(state)?.messages;
  if (!panel || panel.edit || !messages) {
    return null;
  }
  const found = messages.findIndex(({ id }) => id === panel.id);
  const index = found === -1 ? Math.min(panel.index, messages.length - 1) : found;
  const message = messages[index];
  return message ? { message, index } : null;
}

export function pickMessage(state: TuiState, index: number) {
  const message = shownQueue(state)?.messages[index];
  if (message) {
    state.queuePanel = { id: message.id, index, edit: null };
  }
}

export function inTurn(state: TuiState, id: string) {
  const session = state.sessions.find((s) => s.id === id);
  return session?.state === "running" || session?.state === "waiting";
}

export function canSteer(state: TuiState, id: string) {
  return inTurn(state, id) && Boolean(state.timelines.get(id)?.followups?.canSteer);
}

/** The panel's keys that do something now. */
export function queueHints(state: TuiState) {
  const queue = shownQueue(state);
  return [
    "enter edit",
    canSteer(state, state.selected ?? "") ? "s steer" : "",
    queue?.paused ? "r resume" : "",
    "x remove",
    (queue?.messages.length ?? 0) > 1 ? "⇧↑↓ move" : "",
    "esc close",
  ];
}

export type PickedMessage = NonNullable<ReturnType<typeof pickedMessage>>;
