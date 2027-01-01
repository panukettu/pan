import type {
  AgentOutput,
  Delivery,
  PanEvent,
  PullRequestRef,
  ReviewEvent,
  ReviewSource,
  Group,
  PendingPrompt,
  HostInfo,
  AmphetamineState,
  HostSettings,
  PermissionMode,
  Profile,
  SessionDetail,
  SessionInfo,
  StartRequest,
  AnswerRequest,
  TranscriptHit,
} from "../src/client/client.ts";
import { categoryPatch, type CategoryPatch } from "../src/shared/categories.ts";
import { errorText } from "../src/shared/errors.ts";
import { deliveryOptions } from "../src/shared/followups.ts";
import { agentOutputMode, DELIVERIES } from "../src/shared/modes.ts";
import { panchestratorWith } from "../src/shared/panchestrator.ts";
import { isLogin } from "../src/shared/pull-request-news.ts";
import { experimentalConfig, experimentalSettings } from "../src/shared/settings.ts";
import { parseJson, wire } from "../src/shared/wire.ts";
import type { PullRequest, PullRequestDiscussion } from "../src/types.ts";
import type { DesktopApi } from "./bridge.ts";
import { editingPullRequest } from "./focus.ts";
import { ProviderUpdates } from "./provider-updates.ts";
import { readShelf, writeShelf, type Shelf } from "./sidebar-model.ts";
import { Transcripts, update, projectTasks } from "./transcripts.ts";

type PatchMode = "now" | "microtask" | "throttle";

export interface SelectionOptions {
  repeat?: boolean;
  automatic?: boolean;
}

type SelectionHandler = (selected: string, options: SelectionOptions) => void;

/** A search hit its session's transcript opens at; each opening has its own `seq`. */
export interface Opened {
  hit: TranscriptHit;
  /** how many alike hits came before it in the results */
  nth: number;
  seq: number;
}

export type ReviewTarget = Pick<ReviewEvent, "source" | "files" | "notes"> & {
  id: string;
  focus?: "review source" | "branch commit" | "commit id" | "base";
};

export type PullAddress = Omit<PullRequestRef, "login">;

export type OpenPull = Pick<PullRequest, "pr" | "title" | "state" | "checks">;
export type PullTab =
  | "conversation"
  | "commits"
  | "checks"
  | "files changed"
  | "merge"
  | "manage"
  | "work";
export interface PullPlace {
  pull?: PullRequest;
  discussion?: PullRequestDiscussion;
  tab?: PullTab;
  request?: ReviewTarget;
  commit?: string;
  filtered?: boolean;
  start?: string;
  since?: string;
  conversation?: number;
  diff?: number;
}

/** GitHub ignores letter case in logins and repository names. */
export function addressKey(pr: PullAddress) {
  return `${pr.owner}/${pr.repo}#${pr.number}`.toLowerCase();
}
export function pullKey(pr: PullRequestRef) {
  return `${pr.login.toLowerCase()}/${addressKey(pr)}`;
}
function openedPulls(remote: string) {
  const saved = wire<OpenPull[]>(parseJson(localStorage.getItem(`github.opened.${remote}`) ?? ""));
  return Array.isArray(saved) ? saved : [];
}

function reviewPanel(review: ReviewTarget | null): Pick<State, "pulls" | "review"> {
  if (review?.source.kind === "pr") {
    const { pr } = review.source;
    return { pulls: { address: pr, request: review, alertLogin: pr.login }, review: null };
  }
  return { review, pulls: null };
}

interface State {
  openedPulls: OpenPull[];
  pulls: { address?: PullAddress; request?: ReviewTarget; alertLogin?: string } | null;
  review: ReviewTarget | null;
  pendingReviews: Map<string, ReviewTarget>;
  shelf: Shelf;
  latencyMs: number | null;
  refreshMs: number;
  agentOutput: AgentOutput;
  midTurn: Delivery;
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
  tasks: ReturnType<typeof projectTasks> | null;
  /** the search hit the selected session's transcript is opened at */
  found: Opened | null;
  connection: "connecting" | "connected" | "offline" | "reconnecting";
  error: string;
  sending: Set<string>;
  responding: boolean;
}

function recent(sessions: SessionInfo[]) {
  return sessions.toSorted((a, b) => b.updatedAt - a.updatedAt);
}

/** Places one session into the already recent-sorted list without re-sorting it. */
function placeRecent(sessions: SessionInfo[], session: SessionInfo) {
  const rest = sessions.filter((s) => s.id !== session.id);
  const at = rest.findIndex((s) => s.updatedAt <= session.updatedAt);
  return rest.toSpliced(at === -1 ? rest.length : at, 0, session);
}

export function title(session: SessionInfo) {
  return session.name || session.title || session.lastMessage || session.profile;
}

export function activeSession(desk: Workspace) {
  const { selected, detail, sessions } = desk.snapshot();
  return detail?.session ?? sessions.find((session) => session.id === selected);
}

export function promptKey({ sessionId, id }: Pick<PendingPrompt, "sessionId" | "id">) {
  return `${sessionId}:${id}`;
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
      sessions: placeRecent(sessions, event.session),
    };
  }
  if (event.type === "group") {
    return { groups: [event.group, ...groups.filter((g) => g.id !== event.group.id)] };
  }
  if (event.type === "amphetamine") {
    return { awake: event.state };
  }
  if (event.type === "experimental") {
    return experimentalAfter(state, event.values);
  }
  if (event.type === "prompt" || event.type === "prompt_resolved") {
    return { pending: pendingAfter(state.pending, event) };
  }
  return {};
}

function experimentalAfter({ host, hostSettings }: State, experimental: HostInfo["experimental"]) {
  return {
    host: host && { ...host, experimental },
    hostSettings: hostSettings && { ...hostSettings, ...experimentalSettings(experimental) },
  };
}

function initialState(cwd: string, remote: string, refreshMs: number): State {
  return {
    latencyMs: null,
    openedPulls: openedPulls(remote),
    pulls: null,
    review: null,
    pendingReviews: new Map(),
    shelf: readShelf(remote),
    sessions: [],
    host: null,
    hostSettings: null,
    refreshMs,
    agentOutput: agentOutputMode(localStorage.getItem("agentOutput")) ?? "default",
    midTurn: DELIVERIES.find((mode) => mode === localStorage.getItem("midTurn")) ?? "queue",
    settingsBusy: false,
    launchPermissions: "ask",
    remote,
    cwd,
    marked: [],
    groups: [],
    pending: [],
    version: "",
    awake: { active: false, lidClosed: false },
    profiles: [],
    selected: "",
    detail: null,
    tasks: null,
    found: null,
    connection: "connecting",
    error: "",
    sending: new Set(),
    responding: false,
  };
}

type Visit =
  | { kind: "session"; id: string }
  | { kind: "pulls"; id: string; pulls: NonNullable<State["pulls"]> };

function destination(selected: string, pulls: State["pulls"]): Visit {
  if (!pulls) {
    return { kind: "session", id: selected };
  }
  return { kind: "pulls", id: pulls.address ? addressKey(pulls.address) : "", pulls };
}

function sameVisit(a: Visit | undefined, b: Visit) {
  if (a?.id !== b.id) {
    return false;
  }
  if (a.kind === "session" || b.kind === "session") {
    return a.kind === b.kind;
  }
  const left = a.pulls.alertLogin;
  const right = b.pulls.alertLogin;
  return !left || !right || isLogin(left, right);
}

function pruneVisits(stack: Visit[], ids: Set<string>, current: Visit) {
  const kept: Visit[] = [];
  for (const visit of stack) {
    const valid = visit.kind === "pulls" || ids.has(visit.id);
    if (valid && !sameVisit(kept.at(-1), visit)) {
      kept.push(visit);
    }
  }
  if (sameVisit(kept.at(-1), current)) {
    kept.pop();
  }
  return kept;
}

export class Desk {
  private state: State;
  private readonly listeners = new Set<() => void>();
  private selection = 0;
  private openings = 0;
  private readonly transcripts = new Transcripts();
  private epoch = 0;

  private readonly selectionHandlers = new Set<SelectionHandler>();
  private launchHandler?: (id: string) => void;
  private trail: Visit[] = [];
  private forward: Visit[] = [];
  private changes: PanEvent[] | null = null;
  private initialCategories: CategoryPatch | undefined;
  /** unsent answers by `promptKey`, until their prompt is resolved */
  readonly answers = new Map<string, string>();
  private retrying = false;
  readonly api: DesktopApi;
  readonly providers: ProviderUpdates;
  constructor(api: DesktopApi, cwd: string, remote: string, refreshMs: number) {
    this.api = api;
    this.providers = new ProviderUpdates(api, () => this.state.connection === "connected");
    this.state = initialState(cwd, remote, refreshMs);
    const saved = categoryPatch({ categories: {}, categoryColors: {} }, this.state.shelf);
    if (saved) {
      this.initialCategories = { ...saved, importOnly: true };
    }
  }
  latestShelf = () => this.state.shelf;

  updateShelf = (change: (shelf: Shelf) => Shelf) => {
    const before = this.state.shelf;
    const shelf = change(before);
    this.patch({ shelf });
    writeShelf(this.state.remote, shelf);
    const patch = categoryPatch(before, shelf);
    if (patch) {
      void this.syncShelf(patch);
    }
  };

  private async syncShelf(patch?: CategoryPatch) {
    const { shelf, remote } = this.state;
    try {
      const shared = await this.api.categories(patch);
      if (this.state.shelf === shelf) {
        this.patch({ shelf: { ...shelf, ...shared } });
      }
      if (patch?.importOnly) {
        writeShelf(remote, this.state.shelf);
        this.initialCategories = undefined;
      }
    } catch (error) {
      this.report(error);
    }
  }

  mark = (marked: string[]) => this.patch({ marked });
  setCwd = (cwd: string) =>
    this.patch({ cwd, review: this.state.selected ? this.state.review : null });

  readonly places = new Map<string, PullPlace>();
  private lastPull?: PullRequestRef;
  resumePulls = () => this.openPulls(this.lastPull, this.lastPull?.login);

  private savePulls(items: OpenPull[]) {
    this.patch({ openedPulls: items });
    try {
      localStorage.setItem(`github.opened.${this.state.remote}`, JSON.stringify(items));
    } catch (error) {
      this.report(error);
    }
  }

  rememberPull({ pr, title, state, checks }: PullRequest, opened: boolean) {
    const key = pullKey(pr);
    const list = this.state.openedPulls;
    const index = list.findIndex((item) => pullKey(item.pr) === key);
    const item = { pr, title, state, checks };
    if (opened) {
      this.lastPull = pr;
      this.savePulls(index === -1 ? [item, ...list] : list.with(index, item));
    } else if (index !== -1 && JSON.stringify(list[index]) !== JSON.stringify(item)) {
      this.savePulls(list.with(index, item));
    }
  }

  removePull(pr: PullRequestRef) {
    const key = pullKey(pr);
    if (this.lastPull && pullKey(this.lastPull) === key) {
      this.lastPull = undefined;
    }
    this.places.delete(key);
    this.savePulls(this.state.openedPulls.filter((row) => pullKey(row.pr) !== key));
  }

  openPulls = (address?: PullAddress, alertLogin?: string) => {
    if (this.state.host?.capabilities.includes("github")) {
      const pulls = { address, alertLogin };
      this.record(this.state.selected, pulls);
      this.showPulls(pulls);
    }
  };

  private showPulls(pulls: NonNullable<State["pulls"]>) {
    if (!pulls.address) {
      this.lastPull = undefined;
    }
    this.patch({ pulls: { ...pulls }, review: null });
  }

  openReview = (source: ReviewSource, focus?: ReviewTarget["focus"]) => {
    if (this.state.host?.capabilities.includes("review")) {
      this.record(this.state.selected, null);
      this.patch({
        pulls: null,
        review: { id: crypto.randomUUID(), source, files: [], notes: [], focus },
      });
    }
  };

  closeReview = () => {
    this.record(this.state.selected, null);
    this.patch({ review: null, pulls: null });
  };

  private showReview(sessionId: string, review = this.state.pendingReviews.get(sessionId)) {
    const pendingReviews = new Map(this.state.pendingReviews);
    pendingReviews.delete(sessionId);
    return { ...reviewPanel(review ?? null), pendingReviews };
  }

  private requestReview(event: ReviewEvent) {
    if (this.state.sessions.some((s) => s.id === event.sessionId && s.archived)) {
      return;
    }
    const review = { ...event, id: crypto.randomUUID() };
    if (this.state.selected === event.sessionId && !editingPullRequest()) {
      const next = this.showReview(event.sessionId, review);
      if (next.pulls) {
        this.record(this.state.selected, next.pulls);
      }
      this.patch(next);
    } else {
      this.patch({
        pendingReviews: new Map(this.state.pendingReviews).set(event.sessionId, review),
      });
    }
  }

  setPermissions = (launchPermissions: PermissionMode) => this.patch({ launchPermissions });

  private defaults(host: HostInfo, hostSettings: HostSettings) {
    const changed = this.state.hostSettings?.permissions !== hostSettings.permissions;
    const launchPermissions = changed ? hostSettings.permissions : this.state.launchPermissions;
    const panchestrator = panchestratorWith(host.panchestrator, hostSettings);
    return {
      host: {
        ...host,
        panchestrator,
        permissions: hostSettings.permissions,
        experimental: experimentalConfig(hostSettings),
      },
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

  setAgentOutput = (agentOutput: AgentOutput) => {
    localStorage.setItem("agentOutput", agentOutput);
    this.patch({ agentOutput });
  };

  setMidTurn = (midTurn: Delivery) => {
    localStorage.setItem("midTurn", midTurn);
    this.patch({ midTurn });
  };

  /** The host picks per session whether a steer is possible; one without follow-ups takes neither. */
  midTurnDelivery(): Delivery {
    return this.state.host?.capabilities.includes("followups") ? this.state.midTurn : "queue";
  }

  setRefresh = (refreshMs: number) => {
    this.patch({ refreshMs });
  };
  snapshot = () => this.state;
  subscribe = (notify: () => void) => {
    this.listeners.add(notify);
    return () => this.listeners.delete(notify);
  };

  private timer: ReturnType<typeof setTimeout> | null = null;
  private queued = false;

  private notify() {
    for (const listener of this.listeners) {
      listener();
    }
  }

  private readonly flush = () => {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.queued = false;
    const { agentOutput, detail, sessions, tasks } = this.state;
    const next =
      agentOutput === "task-list" && detail ? projectTasks(tasks, detail, sessions) : null;
    if (next !== tasks) {
      this.state = { ...this.state, tasks: next };
    }
    this.notify();
  };

  private pruneReviews(sessions?: State["sessions"]) {
    if (sessions && this.state.pendingReviews.size) {
      const active = new Set(sessions.filter((s) => !s.archived).map((s) => s.id));
      const pendingReviews = new Map(
        [...this.state.pendingReviews].filter(([id]) => active.has(id)),
      );
      this.state = { ...this.state, pendingReviews };
    }
  }

  private patch(changes: Partial<State>, mode: PatchMode = "now") {
    this.state = { ...this.state, ...changes };
    this.pruneReviews(changes.sessions);
    if (changes.pending) {
      this.forgetAnswers();
    }
    if (mode === "now") {
      this.flush();
    } else if (mode === "microtask") {
      if (!this.queued) {
        this.queued = true;
        queueMicrotask(() => {
          if (this.queued) {
            this.flush();
          }
        });
      }
    } else if (!this.queued && this.timer === null) {
      this.timer = setTimeout(this.flush, 16);
    }
  }

  report = (error: unknown) => this.patch({ error: errorText(error) });
  dismiss = () => this.patch({ error: "" });

  connect = async () => {
    this.patch({ connection: "connecting", error: "" });
    await this.resync(true);
  };

  /** Tries an offline host again; the reason it is offline stays up until that works. */
  retry = async () => {
    if (this.state.connection !== "offline" || this.retrying) {
      return;
    }
    const offlineError = this.state.error;
    this.retrying = true;
    try {
      await this.resync(true);
      const current = this.snapshot();
      if (current.connection === "connected" && current.error === offlineError) {
        this.dismiss();
      }
    } finally {
      this.retrying = false;
    }
  };

  private async connectHost() {
    const host = await this.api.hostInfo();
    if (host.capabilities.includes("bootstrap")) {
      await this.api.bootstrap({ action: "watch" });
    }
    return host;
  }

  private async synchronize(epoch: number) {
    const [host, hostSettings, version, awake] = await Promise.all([
      this.connectHost(),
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

  /** The host's lists, then its round trip as those calls measured it. */
  private async listing() {
    const [sessions, groups, pending] = await Promise.all([
      this.api.sessions({ limit: Number.MAX_SAFE_INTEGER }),
      this.api.groups(),
      this.api.pending(),
      this.syncShelf(this.initialCategories),
    ]);
    return { sessions, groups, pending, latencyMs: await this.api.hostLatency() };
  }

  private async loadSessions() {
    const request: PanEvent[] = [];
    this.changes = request;
    try {
      const { sessions, groups, pending, latencyMs } = await this.listing();
      if (request !== this.changes) {
        return false;
      }
      this.merge(sessions, groups, pending, latencyMs);
      return true;
    } catch (error) {
      if (request === this.changes) {
        this.changes = null;
        throw error;
      }
      return false;
    }
  }

  private merge(
    sessions: SessionInfo[],
    groups: Group[],
    pending: PendingPrompt[],
    latencyMs: number | null,
  ) {
    const snapshot = {
      ...this.state,
      latencyMs,
      sessions: recent(sessions.filter((s) => !s.ephemeral)),
      groups,
      pending,
    };
    for (const event of this.changes ?? []) {
      Object.assign(snapshot, apply(snapshot, event));
    }
    this.changes = null;
    const ids = new Set(["", ...snapshot.sessions.map((session) => session.id)]);
    const current = destination(snapshot.selected, snapshot.pulls);
    this.trail = pruneVisits(this.trail, ids, current);
    this.forward = pruneVisits(this.forward, ids, current);
    this.transcripts.refresh(snapshot.sessions);
    this.patch(snapshot);
  }

  private forgetAnswers() {
    const open = new Set(this.state.pending.map(promptKey));
    for (const key of this.answers.keys()) {
      if (!open.has(key)) {
        this.answers.delete(key);
      }
    }
  }

  private canVisit(visit: Visit) {
    if (visit.kind === "pulls") {
      return this.state.host?.capabilities.includes("github");
    }
    return !visit.id || this.state.sessions.some((session) => session.id === visit.id);
  }

  private remember(stack: Visit[], next: Visit) {
    const current = destination(this.state.selected, this.state.pulls);
    if (sameVisit(current, next)) {
      return false;
    }
    if (!sameVisit(stack.at(-1), current) && this.canVisit(current)) {
      stack.push(current);
    }
    if (sameVisit(stack.at(-1), next)) {
      stack.pop();
    }
    return true;
  }

  private record(selected: string, pulls: State["pulls"]) {
    if (this.remember(this.trail, destination(selected, pulls))) {
      this.forward = [];
    }
  }

  navigate = (back: boolean) => {
    const stack = back ? this.trail : this.forward;
    const opposite = back ? this.forward : this.trail;
    let target = stack.pop();
    while (target && (!this.canVisit(target) || !this.remember(opposite, target))) {
      target = stack.pop();
    }
    if (!target) {
      return;
    }
    if (target.kind === "pulls") {
      this.showPulls(target.pulls);
    } else {
      void this.showSession(target.id);
    }
  };

  select = async (selected: string, options?: SelectionOptions) => {
    if (selected !== this.state.selected || !options?.automatic) {
      this.record(selected, null);
    }
    await this.showSession(selected, options);
  };

  private async showSession(selected: string, options?: SelectionOptions) {
    if (
      selected === this.state.selected &&
      (this.state.pulls || this.state.pendingReviews.has(selected)) &&
      !options?.automatic
    ) {
      this.patch(this.showReview(selected));
    }
    await this.visit(selected, options);
  }

  /** Opens a search hit's session at its message; true when that session is already shown. */
  openHit = (hit: TranscriptHit, nth: number) => {
    const shown = this.state.selected === hit.sessionId;
    this.openings += 1;
    this.patch({ found: { hit, nth, seq: this.openings } });
    if (!shown) {
      void this.select(hit.sessionId);
    }
    return shown;
  };

  clearFound = () => {
    if (this.state.found) {
      this.patch({ found: null });
    }
  };

  onSelect(handler: SelectionHandler) {
    this.selectionHandlers.add(handler);
    return () => {
      this.selectionHandlers.delete(handler);
    };
  }

  /** Runs before a session launched from the new-session view replaces it. */
  onLaunch(handler: (id: string) => void) {
    this.launchHandler = handler;
    return () => {
      this.launchHandler = undefined;
    };
  }

  private async visit(selected: string, options: SelectionOptions = {}) {
    for (const handler of this.selectionHandlers) {
      handler(selected, options);
    }
    await this.load(selected, options.repeat);
  }

  private begin(selected: string, detail: SessionDetail | null) {
    if (!selected && this.state.marked.length) {
      this.mark([]);
    }
    if (this.state.selected !== selected) {
      const { found } = this.state;
      this.patch({
        ...this.showReview(selected),
        selected,
        detail,
        error: "",
        found: found?.hit.sessionId === selected ? found : null,
      });
    }
  }

  private async load(selected: string, repeat = false) {
    this.selection += 1;
    const request = this.selection;
    const cached = this.transcripts.get(selected);
    this.begin(selected, cached);
    if (!selected || cached?.session.attached) {
      return;
    }
    if (repeat || cached) {
      await new Promise<void>((resolve) => setTimeout(resolve, 60));
      if (request !== this.selection) {
        return;
      }
    }
    await this.readTranscript(selected, request);
  }

  private async readTranscript(selected: string, request: number) {
    try {
      const detail = await this.transcripts.read(this.api, selected);
      if (request === this.selection) {
        this.patch({ detail });
      }
    } catch (error) {
      if (request !== this.selection) {
        return;
      }
      if (this.state.detail) {
        this.report(error);
      } else {
        this.patch({ selected: "", detail: null, review: null, error: errorText(error) });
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
    this.transcripts.clear();
    this.changes = null;
    if (event.state === "disconnected") {
      this.patch({ connection: "offline", error: event.reason ?? "disconnected" });
    } else {
      this.patch({ connection: "reconnecting" });
    }
  }
  private async resync(open = false) {
    this.transcripts.clear();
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
        this.patch({ connection: "offline", error: errorText(error) });
      }
    }
  }
  receive = (event: PanEvent) => {
    if (event.type === "review") {
      return this.requestReview(event);
    }
    if (event.type === "connection") {
      return this.connection(event);
    }
    this.receiveTranscript(event);
  };

  private receiveTranscript(event: PanEvent) {
    const { detail } = this.state;
    const next = detail && update(detail, event);
    this.transcripts.receive(event, next);
    const patch = apply(this.state, event);
    if (Object.keys(patch).length) {
      this.changes?.push(event);
    }
    if (next !== detail || Object.keys(patch).length) {
      this.patch({ ...patch, detail: next }, event.type === "delta" ? "throttle" : "microtask");
    }
  }
  private async start(request: StartRequest) {
    const { selection } = this;
    const {
      sessions: [first],
      errors,
    } = await this.api.start({ ...request, agentOutput: this.state.agentOutput });
    if (first && selection === this.selection) {
      if (this.state.marked.length) {
        this.mark([]);
      }
      if (!this.state.selected && !request.pr) {
        this.launchHandler?.(first.id);
      }
      await this.select(first.id, { automatic: true });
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

  private async send(ids: string[], { text, images }: StartRequest, delivery: Delivery) {
    const enabled = this.state.host?.capabilities.includes("followups") ?? false;
    await this.api.send({
      ids,
      text,
      images,
      agentOutput: this.state.agentOutput,
      ...deliveryOptions(enabled, delivery),
    });
    return true;
  }

  private finishSend(ids: string[]) {
    const sending = new Set(this.state.sending);
    for (const id of ids) {
      sending.delete(id);
    }
    this.patch({ sending });
  }

  launch = async (request: StartRequest) => this.submit(request, "launch");
  submit = async (request: StartRequest, mode: "launch" | Delivery = "queue") => {
    const ids = this.targets(mode === "launch");
    if (this.sending(ids) || this.state.connection !== "connected") {
      return false;
    }
    this.patch({ sending: new Set([...this.state.sending, ...ids]), error: "" });
    try {
      if (mode === "launch" || !ids[0]) {
        return await this.start(request);
      }
      return await this.send(ids, request, mode);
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
      if (answer && errorText(error).includes("no pending request")) {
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
