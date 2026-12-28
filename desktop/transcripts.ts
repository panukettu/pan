import type { Item, PanEvent, SessionDetail, SessionInfo } from "../src/client/client.ts";
import {
  applyPlan,
  hiddenTaskDelta,
  workItems,
  workKey,
  taskListMessages,
  type WorkItem,
} from "../src/shared/agent-output.ts";
import type { DesktopApi } from "./bridge.ts";

function upsert(items: Item[], next: Item) {
  const index = items.findIndex((item) => item.id === next.id);
  return index === -1 ? [...items, next] : items.with(index, next);
}

export function update(detail: SessionDetail, event: PanEvent): SessionDetail {
  const { session, prompts } = detail;
  if (event.type === "session" && event.session.id === session.id) {
    const next = { ...detail, session: event.session };
    if (!event.session.attached) {
      delete next.followups;
    }
    return next;
  }
  if (event.type === "prompt" && event.prompt.sessionId === session.id) {
    return {
      ...detail,
      prompts: [...prompts.filter((prompt) => prompt.id !== event.prompt.id), event.prompt],
    };
  }
  if (!("sessionId" in event) || event.sessionId !== session.id) {
    return detail;
  }
  return updateSession(detail, event);
}
function updateSession(detail: SessionDetail, event: PanEvent) {
  const { prompts } = detail;
  if (event.type === "followups") {
    return { ...detail, followups: event.followups };
  }
  if (event.type === "commands") {
    return { ...detail, commands: event.commands };
  }
  if (event.type === "models") {
    return { ...detail, models: event.models };
  }
  if (event.type === "prompt_resolved") {
    return { ...detail, prompts: prompts.filter((prompt) => prompt.id !== event.promptId) };
  }
  return updateItems(detail, event);
}

const taskSources = new WeakMap<Item[], Item[]>();

/** Hidden streaming text can reuse the previous projection until the turn settles. */
function taskSource({ items, session }: SessionDetail) {
  if (session.state === "running" || session.state === "starting") {
    return taskSources.get(items) ?? items;
  }
  return items;
}

function updateItems(detail: SessionDetail, event: PanEvent) {
  const { items } = detail;
  if (event.type === "plan") {
    return { ...detail, items: applyPlan(items, event) };
  }
  if (event.type === "item") {
    return { ...detail, items: upsert(items, event.item) };
  }
  return event.type === "delta" ? updateDelta(detail, event) : detail;
}

function updateDelta(detail: SessionDetail, event: Extract<PanEvent, { type: "delta" }>) {
  const { items } = detail;
  const index = items.findLastIndex((item) => item.id === event.itemId);
  const item = items[index];
  if (!item || !("text" in item)) {
    return detail;
  }
  const next = items.with(index, { ...item, text: item.text + event.text });
  if (hiddenTaskDelta(item, detail.session.state)) {
    taskSources.set(next, taskSource(detail));
  }
  return { ...detail, items: next };
}

interface Tasks {
  id: string;
  state: SessionInfo["state"];
  key: string[];
  source: Item[];
  messages: Item[];
  rows: WorkItem[];
}

function sameKey(a: string[], b: string[]) {
  return a.length === b.length && a.every((value, i) => value === b[i]);
}

export function projectTasks(
  previous: Tasks | null,
  detail: SessionDetail,
  sessions: SessionInfo[],
): Tasks {
  const { session } = detail;
  const source = taskSource(detail);
  const key = workKey(session, sessions);
  const same = previous?.source === source && previous.state === session.state;
  if (same && sameKey(key, previous.key)) {
    return previous;
  }
  const order = previous?.id === session.id ? previous.rows.map((row) => row.key) : [];
  return {
    id: session.id,
    state: session.state,
    key,
    source,
    messages: same ? previous.messages : taskListMessages(source, session),
    rows: workItems(source, session, sessions, order),
  };
}

function replay(snapshot: SessionDetail, events: PanEvent[]) {
  let detail = snapshot;
  const live = new Set<string>();
  for (const event of events) {
    if (event.type === "item") {
      live.add(event.item.id);
    }
    if (event.type !== "delta" || live.has(event.itemId)) {
      detail = update(detail, event);
    }
  }
  return detail;
}

interface Read {
  request: Promise<SessionDetail>;
  events: PanEvent[];
}

function target(event: PanEvent) {
  if (event.type === "session") {
    return event.session.id;
  }
  if (event.type === "prompt") {
    return event.prompt.sessionId;
  }
  return "sessionId" in event ? event.sessionId : undefined;
}

export class Transcripts {
  private readonly recent = new Map<string, SessionDetail>();
  private readonly inflight = new Map<string, Read>();
  private visits: string[] = [];

  clear() {
    this.recent.clear();
    this.inflight.clear();
    this.visits = [];
  }

  refresh(sessions: SessionInfo[]) {
    for (const [id, entry] of this.recent) {
      const session = sessions.find((row) => row.id === id);
      if (!session?.attached || !entry.session.attached) {
        this.recent.delete(id);
      }
    }
  }

  get(id: string) {
    this.visits = [...this.visits.filter((visit) => visit !== id), id].slice(-2);
    const entry = this.recent.get(id);
    if (!entry) {
      return null;
    }
    this.recent.delete(id);
    this.recent.set(id, entry);
    return entry;
  }

  private remember(id: string, detail: SessionDetail) {
    this.recent.delete(id);
    this.recent.set(id, detail);
    if (this.recent.size > 2) {
      const oldest = this.recent.keys().next().value;
      if (oldest) {
        this.recent.delete(oldest);
      }
    }
  }

  async read(api: DesktopApi, id: string) {
    const existing = this.inflight.get(id);
    if (existing) {
      return existing.request;
    }
    const events: PanEvent[] = [];
    const request = this.fetch(api, id, events);
    this.inflight.set(id, { request, events });
    return request;
  }

  private async fetch(api: DesktopApi, id: string, events: PanEvent[]) {
    try {
      // Yield so read() registers this request before api.detail can throw.
      await Promise.resolve();
      const snapshot = await api.detail(id);
      return this.pending(id, events) ? this.settle(id, snapshot, events) : snapshot;
    } catch (error) {
      if (this.pending(id, events)) {
        this.inflight.delete(id);
      }
      throw error;
    }
  }

  private settle(id: string, snapshot: SessionDetail, events: PanEvent[]) {
    this.inflight.delete(id);
    const detail = replay(snapshot, events);
    if (this.visits.includes(id)) {
      this.remember(id, detail);
    }
    return detail;
  }

  private pending(id: string, events: PanEvent[]) {
    return this.inflight.get(id)?.events === events;
  }

  receive(event: PanEvent, current: SessionDetail | null) {
    const id = target(event);
    if (!id) {
      return;
    }
    this.inflight.get(id)?.events.push(event);
    const entry = this.recent.get(id);
    if (!entry) {
      return;
    }
    if (event.type === "session" && event.session.attached !== entry.session.attached) {
      this.recent.delete(id);
    } else {
      this.recent.set(id, current?.session.id === id ? current : update(entry, event));
    }
  }
}
