import { useEffect, useMemo, useSyncExternalStore } from "react";

import type {
  PanEvent,
  Group,
  PendingPrompt,
  HostInfo,
  AmphetamineState,
  HostSettings,
  PermissionMode,
  Profile,
  SessionDetail,
  SessionInfo,
  Item,
  StartRequest,
  AnswerRequest,
} from "../src/client/client.ts";
import { panchestratorWith } from "../src/shared/panchestrator.ts";
import type { DesktopApi } from "./bridge.ts";

interface State {
  refreshMs: number;
  settingsBusy: boolean;
  launchPermissions: PermissionMode;
  sessions: SessionInfo[];
  groups: Group[];
  marked: string[];
  pending: PendingPrompt[];
  host: HostInfo | null;
  hostSettings: HostSettings | null;
  remote: string;
  cwd: string;
  awake: AmphetamineState;
  version: string;
  profiles: Profile[];
  selected: string;
  detail: SessionDetail | null;
  connection: "connecting" | "connected" | "offline" | "reconnecting";
  error: string;
  sending: Set<string>;
  responding: boolean;
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function recent(sessions: SessionInfo[]) {
  return sessions.toSorted((a, b) => b.updatedAt - a.updatedAt);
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

export function title(session: SessionInfo) {
  return session.name || session.title || session.lastMessage || session.profile;
}

function pendingAfter(prompts: PendingPrompt[], event: PanEvent) {
  if (event.type === "prompt") {
    const { prompt } = event;
    return [
      ...prompts.filter((p) => p.id !== prompt.id || p.sessionId !== prompt.sessionId),
      prompt,
    ];
  }
  if (event.type === "prompt_resolved") {
    return prompts.filter((p) => p.id !== event.promptId || p.sessionId !== event.sessionId);
  }
  return prompts;
}

function apply(state: State, event: PanEvent): Partial<State> {
  const { sessions, groups } = state;
  if (event.type === "session" && !event.session.ephemeral) {
    return {
      sessions: recent([event.session, ...sessions.filter((s) => s.id !== event.session.id)]),
    };
  }
  if (event.type === "group") {
    return { groups: [event.group, ...groups.filter((g) => g.id !== event.group.id)] };
  }
  if (event.type === "amphetamine") {
    return { awake: event.state };
  }
  if (event.type === "prompt" || event.type === "prompt_resolved") {
    return { pending: pendingAfter(state.pending, event) };
  }
  return {};
}
class Desk {
  private state: State = {
    sessions: [],
    host: null,
    hostSettings: null,
    refreshMs: Number(localStorage.getItem("refreshMs") ?? 30_000),
    settingsBusy: false,
    launchPermissions: "ask",
    remote: "",
    cwd: "",
    marked: [],
    groups: [],
    pending: [],
    version: "",
    awake: { active: false, lidClosed: false },
    profiles: [],
    selected: "",
    detail: null,
    connection: "connecting",
    error: "",
    sending: new Set(),
    responding: false,
  };
  private readonly listeners = new Set<() => void>();
  private selection = 0;
  private loading: PanEvent[] | null = null;
  private epoch = 0;

  private readonly trail: string[] = [];
  private forward: string[] = [];
  private changes: PanEvent[] | null = null;
  readonly api: DesktopApi;
  constructor(api: DesktopApi, cwd: string, remote: string) {
    this.api = api;
    this.state = { ...this.state, cwd, remote };
  }
  mark = (marked: string[]) => this.patch({ marked });
  setCwd = (cwd: string) => this.patch({ cwd });

  setPermissions = (launchPermissions: PermissionMode) => this.patch({ launchPermissions });

  private defaults(host: HostInfo, hostSettings: HostSettings) {
    const changed = this.state.hostSettings?.permissions !== hostSettings.permissions;
    const launchPermissions = changed ? hostSettings.permissions : this.state.launchPermissions;
    const panchestrator = panchestratorWith(host.panchestrator, hostSettings);
    return {
      host: { ...host, panchestrator, permissions: hostSettings.permissions },
      hostSettings,
      launchPermissions,
    };
  }

  settings = async (patch?: Partial<HostSettings>) => {
    if (this.state.settingsBusy) {
      return;
    }
    const { epoch } = this;
    this.patch({ settingsBusy: true });
    try {
      const hostSettings = patch ? await this.api.settings(patch) : await this.api.settings();
      const { host } = this.state;
      if (host && epoch === this.epoch) {
        this.patch(this.defaults(host, hostSettings));
      }
    } finally {
      this.patch({ settingsBusy: false });
    }
  };

  setRefresh = (refreshMs: number) => {
    localStorage.setItem("refreshMs", String(refreshMs));
    this.patch({ refreshMs });
  };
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
    await this.resync(true);
  };

  private async synchronize(epoch: number) {
    const [host, hostSettings, version, awake] = await Promise.all([
      this.api.hostInfo(),
      this.api.settings(),
      this.api.version(),
      this.api.amphetamine(),
    ]);
    if (epoch !== this.epoch) {
      return;
    }
    const cwd = this.state.cwd || host.homeDir;
    this.patch({ ...this.defaults(host, hostSettings), version, cwd, awake });
    const { selected } = this.state;
    const ok = await this.loadSessions();
    if (ok && selected && selected === this.state.selected) {
      await this.load(selected);
    }
    if (ok && epoch === this.epoch) {
      this.patch({ connection: "connected" });
    }
  }

  refresh = async () => {
    if (this.state.connection === "offline") {
      await this.connect();
    } else if (this.state.connection === "connected" && !this.changes) {
      try {
        await this.loadSessions();
      } catch (error) {
        this.report(error);
      }
    }
  };

  private async loadSessions() {
    const request: PanEvent[] = [];
    this.changes = request;
    try {
      const [sessions, groups, pending] = await Promise.all([
        this.api.sessions({ limit: Number.MAX_SAFE_INTEGER }),
        this.api.groups(),
        this.api.pending(),
      ]);
      if (request !== this.changes) {
        return false;
      }
      this.merge(sessions, groups, pending);
      return true;
    } catch (error) {
      if (request === this.changes) {
        this.changes = null;
        throw error;
      }
      return false;
    }
  }

  private merge(sessions: SessionInfo[], groups: Group[], pending: PendingPrompt[]) {
    const snapshot = {
      ...this.state,
      sessions: recent(sessions.filter((s) => !s.ephemeral)),
      groups,
      pending,
    };
    for (const event of this.changes ?? []) {
      Object.assign(snapshot, apply(snapshot, event));
    }
    this.changes = null;
    this.patch(snapshot);
  }
  navigate = (back: boolean) => {
    const stack = back ? this.trail : this.forward;
    const target = stack.pop();
    if (target === undefined) {
      return;
    }
    (back ? this.forward : this.trail).push(this.state.selected);
    void this.load(target);
  };

  select = async (selected: string) => {
    if (this.state.selected !== selected) {
      this.trail.push(this.state.selected);
      this.forward = [];
    }
    await this.load(selected);
  };

  private begin(selected: string) {
    if (!selected && this.state.marked.length) {
      this.mark([]);
    }
    this.loading = selected ? [] : null;
    if (this.state.selected !== selected) {
      this.patch({ selected, detail: null, error: "" });
    }
  }

  private loaded(snapshot: SessionDetail) {
    let detail = snapshot;
    const live = new Set<string>();
    for (const event of this.loading ?? []) {
      if (event.type === "item" && event.sessionId === snapshot.session.id) {
        live.add(event.item.id);
      }
      if (event.type !== "delta" || live.has(event.itemId)) {
        detail = update(detail, event);
      }
    }
    this.loading = null;
    this.patch({ detail });
  }

  private async load(selected: string) {
    this.selection += 1;
    const request = this.selection;
    this.begin(selected);
    if (!selected) {
      return;
    }
    try {
      const detail = await this.api.detail(selected);
      if (request === this.selection) {
        this.loaded(detail);
      }
    } catch (error) {
      if (request === this.selection) {
        this.loading = null;
        this.patch({ selected: "", detail: null, error: message(error) });
      }
    }
  }

  private connection(event: Extract<PanEvent, { type: "connection" }>) {
    if (event.state === "closed") {
      return;
    }
    if (event.state === "open") {
      void this.resync();
      return;
    }

    this.epoch += 1;
    this.selection += 1;
    this.loading = null;
    this.changes = null;
    if (event.state === "disconnected") {
      this.patch({ connection: "offline", error: event.reason ?? "disconnected" });
    } else {
      this.patch({ connection: "reconnecting" });
    }
  }
  private async resync(open = false) {
    this.epoch += 1;
    const { epoch } = this;
    try {
      const profiles = open ? await this.api.connect() : await this.api.profiles();
      if (epoch !== this.epoch) {
        return;
      }
      this.patch({ profiles });
      await this.synchronize(epoch);
    } catch (error) {
      if (epoch === this.epoch) {
        this.patch({ connection: "offline", error: message(error) });
      }
    }
  }
  receive = (event: PanEvent) => {
    if (event.type === "connection") {
      return this.connection(event);
    }
    const { detail } = this.state;
    this.loading?.push(event);
    const next = detail && update(detail, event);
    const patch = apply(this.state, event);
    if (Object.keys(patch).length) {
      this.changes?.push(event);
    }
    if (next !== detail || Object.keys(patch).length) {
      this.patch({ ...patch, detail: next });
    }
  };
  private async start(request: StartRequest) {
    const { selection } = this;
    const {
      sessions: [first],
      errors,
    } = await this.api.start(request);
    if (first && selection === this.selection) {
      if (this.state.marked.length) {
        this.mark([]);
      }
      await this.select(first.id);
    }
    if (errors.length) {
      this.report(errors.join("\n"));
    }
    return Boolean(first);
  }

  private targets(launch = false) {
    const { selected, marked } = this.state;
    return !launch && marked.length ? marked : [selected];
  }

  sending(ids = this.targets()) {
    return ids.some((id) => this.state.sending.has(id));
  }

  private async send(ids: string[], { text, images }: StartRequest) {
    await this.api.send({ ids, text, images });
    return true;
  }

  private finishSend(ids: string[]) {
    const sending = new Set(this.state.sending);
    for (const id of ids) {
      sending.delete(id);
    }
    this.patch({ sending });
  }

  launch = async (request: StartRequest) => this.submit(request, true);
  submit = async (request: StartRequest, launch = false) => {
    const ids = this.targets(launch);
    if (this.sending(ids) || this.state.connection !== "connected") {
      return false;
    }
    this.patch({ sending: new Set([...this.state.sending, ...ids]), error: "" });
    try {
      if (launch || !ids[0]) {
        return await this.start(request);
      }
      return await this.send(ids, request);
    } catch (error) {
      this.report(error);
      return false;
    } finally {
      this.finishSend(ids);
    }
  };

  respond = async (answer?: AnswerRequest) => {
    if (!this.canRespond()) {
      return false;
    }
    this.patch({ responding: true });
    try {
      await (answer ? this.api.answer(answer) : this.api.interrupt(this.state.selected));
      return true;
    } catch (error) {
      this.report(error);
      if (answer && message(error).includes("no pending request")) {
        this.receive({
          type: "prompt_resolved",
          sessionId: answer.sessionId,
          promptId: answer.promptId,
        });
      }
      return false;
    } finally {
      this.patch({ responding: false });
    }
  };

  canRespond() {
    return !this.state.responding && this.state.connection === "connected";
  }
}

export type Workspace = Desk;

export function useDesk(api: DesktopApi, cwd: string, remote: string) {
  const desk = useMemo(() => new Desk(api, cwd, remote), [api, cwd, remote]);
  const state = useSyncExternalStore(desk.subscribe, desk.snapshot);
  useEffect(() => {
    const off = api.subscribe(desk.receive);
    void desk.connect();
    return off;
  }, [desk, api]);
  useEffect(() => {
    if (!state.refreshMs) {
      return undefined;
    }
    const timer = setInterval(() => {
      if (!document.hidden && desk.snapshot().connection === "connected") {
        void desk.refresh();
      }
    }, state.refreshMs);
    return () => clearInterval(timer);
  }, [desk, state.refreshMs]);
  return { state, desk };
}
