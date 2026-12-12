import { useEffect, useMemo, useSyncExternalStore } from "react";

import type {
  PanEvent,
  Profile,
  SessionDetail,
  SessionInfo,
  Item,
  StartRequest,
  AnswerRequest,
} from "../src/client/client.ts";
import type { DesktopApi } from "./bridge.ts";

interface State {
  sessions: SessionInfo[];
  profiles: Profile[];
  selected: string;
  detail: SessionDetail | null;
  connection: "connecting" | "connected" | "offline" | "reconnecting";
  error: string;
  busy: boolean;
  responding: boolean;
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function recent(sessions: SessionInfo[]) {
  return sessions.toSorted((a, b) => b.updatedAt - a.updatedAt).slice(0, 250);
}

function upsert(items: Item[], next: Item) {
  const index = items.findIndex((item) => item.id === next.id);
  return index === -1 ? [...items, next] : items.with(index, next);
}

function update(detail: SessionDetail, event: PanEvent): SessionDetail {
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

export function title(session: SessionInfo) {
  return session.name || session.title || session.lastMessage || session.profile;
}

class Desk {
  private state: State = {
    sessions: [],
    profiles: [],
    selected: "",
    detail: null,
    connection: "connecting",
    error: "",
    busy: false,
    responding: false,
  };
  private readonly listeners = new Set<() => void>();
  private selection = 0;
  private refreshId = 0;

  private readonly api: DesktopApi;
  constructor(api: DesktopApi) {
    this.api = api;
  }

  snapshot = () => this.state;
  subscribe = (notify: () => void) => {
    this.listeners.add(notify);
    return () => this.listeners.delete(notify);
  };

  private patch(changes: Partial<State>) {
    this.state = { ...this.state, ...changes };
    for (const listener of this.listeners) {
      listener();
    }
  }

  report = (error: unknown) => this.patch({ error: message(error) });
  dismiss = () => this.patch({ error: "" });

  connect = async () => {
    this.patch({ connection: "connecting", error: "" });
    try {
      const profiles = await this.api.profiles();
      this.patch({ profiles, connection: "connected" });
      if (this.state.selected) {
        void this.select(this.state.selected);
      }
      await this.refresh();
    } catch (error) {
      this.patch({ connection: "offline", error: message(error) });
    }
  };

  refresh = async () => {
    if (this.state.connection === "connecting" || this.state.connection === "reconnecting") {
      return;
    }
    await (this.state.connection === "connected" ? this.loadSessions() : this.connect());
  };

  private async loadSessions() {
    this.refreshId += 1;
    const request = this.refreshId;
    const before = this.state.sessions;
    try {
      const sessions = await this.api.sessions({ limit: 250 });
      if (request !== this.refreshId) {
        return;
      }
      this.merge(sessions, before);
    } catch (error) {
      this.report(error);
    }
  }

  private merge(sessions: SessionInfo[], before: SessionInfo[]) {
    const changes = this.state.sessions.filter((session) => !before.includes(session));
    const ids = new Set(changes.map((session) => session.id));
    this.patch({
      sessions: recent([...changes, ...sessions.filter((session) => !ids.has(session.id))]),
    });
  }

  select = async (selected: string) => {
    this.selection += 1;
    const request = this.selection;
    this.patch({
      selected,
      detail: this.state.selected === selected ? this.state.detail : null,
      error: "",
    });
    if (!selected) {
      return;
    }
    try {
      const detail = await this.api.detail(selected);
      if (request === this.selection) {
        this.patch({ detail });
      }
    } catch (error) {
      if (request === this.selection) {
        this.patch({ selected: "", detail: null });
        this.report(error);
      }
    }
  };

  private connection(event: Extract<PanEvent, { type: "connection" }>) {
    if (event.state === "closed") {
      return;
    }
    if (event.state === "reconnecting") {
      this.patch({ connection: "reconnecting" });
      return;
    }
    this.patch({ connection: "connected" });
    if (event.resync) {
      void this.refresh();
      if (this.state.selected) {
        void this.select(this.state.selected);
      }
    }
  }
  receive = (event: PanEvent) => {
    if (event.type === "connection") {
      this.connection(event);
      return;
    }
    const { detail, sessions } = this.state;
    const next = detail && update(detail, event);
    if (event.type === "session" && !event.session.ephemeral) {
      this.patch({
        detail: next,
        sessions: recent([
          event.session,
          ...sessions.filter((session) => session.id !== event.session.id),
        ]),
      });
    } else if (next !== detail) {
      this.patch({ detail: next });
    }
  };

  private async start(request: StartRequest) {
    const { selection } = this;
    const {
      sessions: [first],
      errors,
    } = await this.api.start(request);
    if (first && selection === this.selection) {
      await this.select(first.id);
    }
    if (errors.length) {
      this.report(errors.join("\n"));
    }
    return Boolean(first);
  }

  submit = async (request: StartRequest) => {
    if (this.state.busy) {
      return false;
    }
    const { selected } = this.state;
    this.patch({ busy: true, error: "" });
    try {
      if (!selected) {
        return await this.start(request);
      }
      await this.api.send({ ids: [selected], text: request.text });
      return true;
    } catch (error) {
      this.report(error);
      return false;
    } finally {
      this.patch({ busy: false });
    }
  };

  respond = async (answer?: AnswerRequest) => {
    if (!this.canRespond()) {
      return;
    }
    this.patch({ responding: true });
    try {
      await (answer ? this.api.answer(answer) : this.api.interrupt(this.state.selected));
    } catch (error) {
      this.report(error);
    } finally {
      this.patch({ responding: false });
    }
  };

  canRespond() {
    return !this.state.responding && this.state.connection === "connected";
  }
}

export type Workspace = Desk;

export function useDesk(api: DesktopApi) {
  const desk = useMemo(() => new Desk(api), [api]);
  const state = useSyncExternalStore(desk.subscribe, desk.snapshot);
  useEffect(() => {
    const off = api.subscribe(desk.receive);
    void desk.connect();
    return off;
  }, [desk, api]);
  return { state, desk };
}
