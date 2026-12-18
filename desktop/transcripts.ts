import type { Item, PanEvent, SessionDetail, SessionInfo } from "../src/client/client.ts";
import type { DesktopApi } from "./bridge.ts";

function upsert(items: Item[], next: Item) {
  const index = items.findIndex((item) => item.id === next.id);
  return index === -1 ? [...items, next] : items.with(index, next);
}

export function update(detail: SessionDetail, event: PanEvent): SessionDetail {
  const { session, prompts } = detail;
  if (event.type === "session" && event.session.id === session.id) {
    return { ...detail, session: event.session };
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

function updateItems(detail: SessionDetail, event: PanEvent) {
  const { items } = detail;
  if (event.type === "item") {
    return { ...detail, items: upsert(items, event.item) };
  }
  if (event.type === "delta") {
    const index = items.findLastIndex((item) => item.id === event.itemId);
    const item = items[index];
    if (item && "text" in item) {
      return { ...detail, items: items.with(index, { ...item, text: item.text + event.text }) };
    }
  }
  return detail;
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
  cached: SessionDetail | null;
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
  private readonly recent = new Map<string, SessionDetail | Read>();

  clear() {
    this.recent.clear();
  }

  refresh(sessions: SessionInfo[]) {
    for (const [id, entry] of this.recent) {
      const session = sessions.find((row) => row.id === id);
      if ("session" in entry && (!session?.attached || !entry.session.attached)) {
        this.recent.delete(id);
      }
    }
  }

  get(id: string) {
    const entry = this.recent.get(id);
    if (!entry) {
      return null;
    }
    this.recent.delete(id);
    this.recent.set(id, entry);
    return "request" in entry ? entry.cached : entry;
  }

  async read(api: DesktopApi, id: string) {
    const existing = this.recent.get(id);
    if (existing && "request" in existing) {
      return existing.request;
    }
    const events: PanEvent[] = [];
    const request = this.fetch(api, id, events);
    this.recent.set(id, { request, events, cached: existing ?? null });
    if (this.recent.size > 2) {
      const oldest = this.recent.keys().next().value;
      if (oldest) {
        this.recent.delete(oldest);
      }
    }
    return request;
  }

  private async fetch(api: DesktopApi, id: string, events: PanEvent[]) {
    try {
      const snapshot = await api.detail(id);
      const detail = replay(snapshot, events);
      if (this.pending(id, events)) {
        this.recent.set(id, detail);
      }
      return detail;
    } catch (error) {
      if (this.pending(id, events)) {
        this.recent.delete(id);
      }
      throw error;
    }
  }

  private pending(id: string, events: PanEvent[]) {
    const entry = this.recent.get(id);
    return entry && "events" in entry && entry.events === events;
  }

  receive(event: PanEvent, current: SessionDetail | null) {
    const id = target(event);
    if (!id) {
      return;
    }
    const entry = this.recent.get(id);
    if (!entry) {
      return;
    }
    if ("events" in entry) {
      entry.events.push(event);
    } else if (event.type === "session" && event.session.attached !== entry.session.attached) {
      this.recent.delete(id);
    } else {
      this.recent.set(id, current?.session.id === id ? current : update(entry, event));
    }
  }
}
