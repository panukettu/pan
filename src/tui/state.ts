import type {
  AmphetamineState,
  AskResult,
  Config,
  ConfigPatch,
  ConnectionState,
  Group,
  Item,
  PanchestratorConfig,
  PanEvent,
  PendingPrompt,
  PermissionMode,
  ProviderId,
  SessionCommand,
  SessionModel,
  SessionInfo,
  UsageReport,
} from "../types.ts";
import { groupMatches, knownSources, parseFilter, sessionMatches } from "./filter.ts";
import type { SettingsPanel } from "./settings.ts";
import type { Offer } from "./slash.ts";

export interface Timeline {
  items: Item[];
  loaded: boolean;
}

export type ListView = "sessions" | "groups";

/** Where keys go: the list (and groups view), the composer, or panchestrator launch mode. */
export type Focus = "list" | "composer" | "orchestrate";
/** the usage panel, its summary in the list's bottom border, or no usage */
export type UsageView = "panel" | "border" | "off";
/** what opt+u steps each view to */
export const NEXT_USAGE_VIEW: Record<UsageView, UsageView> = {
  panel: "border",
  border: "off",
  off: "panel",
};

/** A working tree as `git status` reports it. */
export interface GitInfo {
  /** the branch, or a short commit id when detached */
  branch: string;
  dirty: boolean;
  upstream: boolean;
  ahead: number;
  behind: number;
}

/** Lines sent from the composer this run, oldest first. */
export interface History {
  lines: string[];
  /** the recalled line; lines.length while editing a new one */
  at: number;
  /** the unsent text, kept while older lines are recalled */
  draft: string;
}

/** An /ask answer, shown until dismissed, kept as a session or opened. */
export interface Answer {
  question: string;
  result: AskResult;
}

/** Sessions selected this run, oldest first: opt+h / opt+l step through them. */
export interface Trail {
  ids: string[];
  /** the index of the selected session */
  at: number;
}

/** Text shown instead of the transcript: help as rows of keys. */
export interface Output {
  text: string;
}

export interface TuiState {
  sessions: SessionInfo[];
  selected: string | null;
  /** what the top list shows */
  view: ListView;
  /** highlighted row in the groups view */
  groupCursor: string | null;
  /** the client's link to the host; anything but open means events may be missed */
  connection: ConnectionState;
  marked: Set<string>;
  filter: string;
  timelines: Map<string, Timeline>;
  prompts: PendingPrompt[];
  usage: UsageReport[];
  /** configured profile ids reported by the host */
  profiles: string[];
  /** configured profile id → provider, for coloring usage sources like sessions */
  profileProviders: Map<string, ProviderId>;
  groups: Group[];
  cwd: string;
  /** the mode new sessions start in */
  permissions: PermissionMode;
  /** what each running session offers, as it last said; absent while unknown */
  commands: Map<string, SessionCommand[]>;
  /** the models each running session can switch to, as it last said */
  models: Map<string, SessionModel[]>;
  /** sessions whose tool output is shown in full */
  expanded: Set<string>;
  /** parent sessions whose child / sub-agent rows are expanded in the list */
  expandedParents: Set<string>;
  /** sessions with a turn running → when the TUI saw it start */
  turns: Map<string, number>;
  notice: string;
  /** shown instead of the transcript; cleared on selection change, esc, ? and sending */
  output: Output | null;
  /** the `/settings` panel, shown in the transcript's place while open */
  settings: SettingsPanel | null;
  /** the composer's text */
  draft: string;
  /** /ask answers above the composer, oldest first */
  answers: Answer[];
  /** image files the next message, new session or ask carries */
  images: string[];
  /** what was left unsent in the composer, per session */
  drafts: Map<string, string>;
  /** the usage panel, else its summary in the status line */
  usageView: UsageView;
  history: History;
  trail: Trail;
  focus: Focus;
  /** animation frame, counted up while a session runs a turn */
  spin: number;
  /** the cwd's repository; null outside one */
  git: GitInfo | null;
  /** output arrived for the transcript while it was scrolled up */
  unseen: boolean;
  amphetamine: AmphetamineState;
  panchestrator: PanchestratorConfig;
  /** unsent text kept for opt+p panchestrator mode */
  orchestrateDraft: string;
  /** unsent text kept while opt+p is open when no single session owns the draft (marked / none) */
  unownedDraft: string;
  /** per-run permission override in opt+p mode; null inherits panchestrator.permissions / permissions */
  orchestratePermissions: PermissionMode | null;
  /** per-run maxAgents override in opt+p mode; null inherits panchestrator.maxAgents */
  orchestrateMaxAgents: number | null;
}

type TuiStart = Pick<TuiState, "cwd" | "permissions" | "filter" | "panchestrator">;
export type TuiInit = TuiStart &
  Pick<Config, "listRefreshMs" | "composerStyle" | "panLocation"> & {
    /** writes keys to the config file: the filter the TUI starts with (null drops it), `/settings`' values */
    saveConfig: (patch: ConfigPatch) => Promise<void>;
  };

function initialCollections() {
  return {
    marked: new Set<string>(),
    timelines: new Map<string, Timeline>(),
    profileProviders: new Map<string, ProviderId>(),
    commands: new Map<string, SessionCommand[]>(),
    models: new Map<string, SessionModel[]>(),
    expanded: new Set<string>(),
    expandedParents: new Set<string>(),
    turns: new Map<string, number>(),
    drafts: new Map<string, string>(),
    orchestrateDraft: "",
    unownedDraft: "",
    orchestratePermissions: null,
    orchestrateMaxAgents: null,
  };
}

export function initialState({ cwd, permissions, filter, panchestrator }: TuiStart): TuiState {
  return {
    sessions: [],
    selected: null,
    view: "sessions",
    groupCursor: null,
    connection: "open",
    filter,
    prompts: [],
    usage: [],
    profiles: [],
    groups: [],
    cwd,
    permissions,
    notice: "",
    output: null,
    settings: null,
    draft: "",
    answers: [],
    images: [],
    usageView: "panel",
    history: { lines: [], at: 0, draft: "" },
    trail: { ids: [], at: -1 },
    focus: "list",
    spin: 0,
    git: null,
    unseen: false,
    amphetamine: { active: false, lidClosed: false },
    panchestrator,
    ...initialCollections(),
  };
}

/** Records a selection; one made by stepping the trail is already at its place. */
export function visit(trail: Trail, id: string) {
  if (trail.ids[trail.at] === id) {
    return;
  }
  trail.ids = [...trail.ids.slice(0, trail.at + 1), id];
  trail.at = trail.ids.length - 1;
}

/** The nearest session back (-1) or forward (1) in the trail that is still listed; null at its end. */
export function stepTrail(state: TuiState, delta: number) {
  const listed = new Set(visibleSessions(state).map((s) => s.id));
  const { trail } = state;
  let at = trail.at + delta;
  while (at >= 0 && at < trail.ids.length && !listed.has(trail.ids[at] ?? "")) {
    at += delta;
  }
  const id = trail.ids[at];
  if (id === undefined) {
    return null;
  }
  trail.at = at;
  return id;
}

function listFilter(state: TuiState) {
  return parseFilter(state.filter, knownSources(state.sessions, state.profiles));
}

export interface ChildSummary {
  count: number;
  waiting: boolean;
  running: boolean;
}

function filteredSessions(state: TuiState) {
  const filter = listFilter(state);
  const now = Date.now();
  const matched = state.sessions.filter((s) => !s.ephemeral && sessionMatches(filter, s, now));
  return filter.limit === null ? matched : newestTrees(matched, filter.limit);
}

/** Sessions whose parent isn't among them. */
function rootsOf(sessions: SessionInfo[]) {
  const ids = new Set(sessions.map((s) => s.id));
  return sessions.filter((s) => !s.parentId || !ids.has(s.parentId));
}

/** The `limit` most recent roots, each with its descendants, in list order. */
function newestTrees(sessions: SessionInfo[], limit: number) {
  const children = Map.groupBy(sessions, (s) => s.parentId ?? "");
  const roots = rootsOf(sessions)
    .toSorted((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, limit);
  const kept = new Set(roots.flatMap((r) => [r, ...descendantsOf(r.id, children)]));
  return sessions.filter((s) => kept.has(s));
}

function withChildren(
  session: SessionInfo,
  children: Map<string, SessionInfo[]>,
  expanded: Set<string>,
  seen = new Set<string>(),
): SessionInfo[] {
  seen.add(session.id);
  if (!expanded.has(session.id)) {
    return [session];
  }
  const under = (children.get(session.id) ?? []).filter((c) => !seen.has(c.id));
  return [session, ...under.flatMap((c) => withChildren(c, children, expanded, seen))];
}

function treeSessions(sessions: SessionInfo[], expanded: Set<string>) {
  const children = Map.groupBy(sessions, (s) => s.parentId ?? "");
  return rootsOf(sessions).flatMap((s) => withChildren(s, children, expanded));
}

/** Shown sessions newest first, each followed by its expanded child / sub-agent sessions. */
export function visibleSessions(state: TuiState) {
  return treeSessions(filteredSessions(state), state.expandedParents);
}

/** Total non-ephemeral sessions visible without the active filter (respecting collapsed sub-agents). */
export function totalSessions(state: TuiState) {
  return treeSessions(
    state.sessions.filter((s) => !s.ephemeral),
    state.expandedParents,
  ).length;
}

function descendantsOf(
  id: string,
  children: Map<string, SessionInfo[]>,
  seen = new Set<string>([id]),
): SessionInfo[] {
  const direct = (children.get(id) ?? []).filter((c) => !seen.has(c.id));
  for (const child of direct) {
    seen.add(child.id);
  }
  return direct.flatMap((c) => [c, ...descendantsOf(c.id, children, seen)]);
}

/** Per parent in the filtered list: total descendant count and whether any descendant waits or runs. */
export function sessionChildrenInfo(state: TuiState): Map<string, ChildSummary> {
  const shown = filteredSessions(state);
  const children = Map.groupBy(shown, (s) => s.parentId ?? "");
  const waiting = new Set(waitingIds(state));
  const result = new Map<string, ChildSummary>();
  for (const session of shown) {
    const descendants = descendantsOf(session.id, children);
    if (descendants.length > 0) {
      result.set(session.id, {
        count: descendants.length,
        waiting: descendants.some((d) => waiting.has(d.id)),
        running: descendants.some((d) => d.attached && d.state === "running"),
      });
    }
  }
  return result;
}

/** Expand ancestors of `id` so it appears in `visibleSessions` when present in `state.sessions`. */
export function expandAncestors(state: TuiState, id: string) {
  const byId = new Map(state.sessions.map((s) => [s.id, s]));
  const seen = new Set<string>([id]);
  let parentId = byId.get(id)?.parentId ?? null;
  while (parentId && !seen.has(parentId)) {
    seen.add(parentId);
    state.expandedParents.add(parentId);
    parentId = byId.get(parentId)?.parentId ?? null;
  }
}

function toggleSet(set: Set<string>, id: string) {
  if (!set.delete(id)) {
    set.add(id);
  }
}

/**
 * Toggle children of `id`, or collapse `id`'s expanded parent when `id` has no children of its own.
 * Returns the session id that should stay selected, or null when nothing toggled.
 */
export function toggleChildren(state: TuiState, id: string): string | null {
  const shown = filteredSessions(state);
  const hasChildren = shown.some((s) => s.parentId === id);
  if (hasChildren) {
    toggleSet(state.expandedParents, id);
    return id;
  }
  const parentId = shown.find((s) => s.id === id)?.parentId ?? null;
  return parentId && state.expandedParents.delete(parentId) ? parentId : null;
}

function upsertSession(state: TuiState, session: SessionInfo) {
  if (session.ephemeral) {
    return;
  }
  const rest = state.sessions.filter((s) => s.id !== session.id);
  state.sessions = [session, ...rest].toSorted((a, b) => b.updatedAt - a.updatedAt);
  if (!session.attached) {
    state.commands.delete(session.id);
    if (session.id !== state.selected && !state.turns.has(session.id)) {
      state.timelines.delete(session.id);
    }
  }
}

function upsertItem(state: TuiState, sessionId: string, item: Item) {
  const timeline = state.timelines.get(sessionId);
  if (!timeline) {
    return;
  }
  const at = timeline.items.findIndex((i) => i.id === item.id);
  if (at === -1) {
    timeline.items.push(item);
  } else {
    timeline.items[at] = item;
  }
}

function appendDelta(state: TuiState, sessionId: string, itemId: string, text: string) {
  const timeline = state.timelines.get(sessionId);
  if (!timeline) {
    return;
  }
  const at = timeline.items.findIndex((i) => i.id === itemId);
  const item = timeline.items[at];
  if (!item || item.kind === "tool" || item.kind === "notice") {
    return;
  }
  timeline.items[at] = { ...item, text: item.text + text };
}

const MAX_TIMELINES = 15;

export function loadingTimeline(): Timeline {
  return { items: [], loaded: false };
}

function isDetached(state: TuiState, id: string) {
  return state.sessions.some((s) => s.id === id && !s.attached);
}

function pinnedTimeline(state: TuiState, id: string, keepId: string) {
  return id === keepId || id === state.selected || state.turns.has(id);
}

/** Store a timeline as most recent, drop unpinned detached ones, and evict oldest idle timelines past `max`. */
export function setTimeline(state: TuiState, id: string, timeline: Timeline, max = MAX_TIMELINES) {
  state.timelines.delete(id);
  state.timelines.set(id, timeline);
  for (const key of state.timelines.keys()) {
    if (!pinnedTimeline(state, key, id) && isDetached(state, key)) {
      state.timelines.delete(key);
    }
  }
  for (const key of state.timelines.keys()) {
    if (state.timelines.size <= max) {
      break;
    }
    if (!pinnedTimeline(state, key, id)) {
      state.timelines.delete(key);
    }
  }
}

/**
 * The loaded timeline from a snapshot fetched while events kept arriving. Deltas to items only the snapshot has are
 * already in it; items that arrived meanwhile are at least as new as the snapshot's.
 */
export function withSnapshot(loading: Timeline, snapshot: Item[]): Timeline {
  const live = new Map(loading.items.map((i) => [i.id, i]));
  const known = new Set(snapshot.map((i) => i.id));
  const items = snapshot.map((i) => live.get(i.id) ?? i);
  return { items: [...items, ...loading.items.filter((i) => !known.has(i.id))], loaded: true };
}

function markTurn(state: TuiState, sessionId: string, phase: "started" | "ended") {
  if (phase === "started") {
    state.turns.set(sessionId, Date.now());
  } else {
    state.turns.delete(sessionId);
  }
}

/** Fold one core event into the TUI state. Returns true when something visible changed. */
export function applyEvent(state: TuiState, event: PanEvent) {
  switch (event.type) {
    case "session": {
      upsertSession(state, event.session);
      break;
    }
    case "item": {
      upsertItem(state, event.sessionId, event.item);
      break;
    }
    case "delta": {
      appendDelta(state, event.sessionId, event.itemId, event.text);
      break;
    }
    case "turn": {
      markTurn(state, event.sessionId, event.phase);
      break;
    }
    default: {
      applyOther(state, event);
      applyOffer(state, event);
    }
  }
}

function applyOther(state: TuiState, event: PanEvent) {
  if (event.type === "prompt") {
    addPrompt(state, event.prompt);
  }
  if (event.type === "prompt_resolved") {
    state.prompts = state.prompts.filter((p) => !samePrompt(p, event.sessionId, event.promptId));
  }
  if (event.type === "usage") {
    const at = state.usage.findIndex((u) => u.source === event.usage.source);
    state.usage = at === -1 ? [...state.usage, event.usage] : state.usage.with(at, event.usage);
  }
  if (event.type === "group") {
    state.groups = [event.group, ...state.groups.filter((g) => g.id !== event.group.id)];
  }
  if (event.type === "connection") {
    state.connection = event.state;
  }
}

function applyOffer(state: TuiState, event: PanEvent) {
  if (event.type === "commands") {
    state.commands.set(event.sessionId, event.commands);
  }
  if (event.type === "models") {
    state.models.set(event.sessionId, event.models);
  }
  if (event.type === "amphetamine") {
    state.amphetamine = event.state;
  }
}

/** A prompt already held (a replayed event) is replaced in place, never added twice. */
function addPrompt(state: TuiState, prompt: PendingPrompt) {
  const at = state.prompts.findIndex((p) => samePrompt(p, prompt.sessionId, prompt.id));
  state.prompts = at === -1 ? [...state.prompts, prompt] : state.prompts.with(at, prompt);
}

/** Prompt ids are unique within a session only. */
export function samePrompt(prompt: PendingPrompt, sessionId: string, promptId: string) {
  return prompt.sessionId === sessionId && prompt.id === promptId;
}

function pruneTimelines(state: TuiState, attached: Set<string>) {
  for (const id of state.timelines.keys()) {
    if (!attached.has(id) && !pinnedTimeline(state, id, "")) {
      state.timelines.delete(id);
    }
  }
}

function pruneOffers(state: TuiState, known: Set<string>, attached: Set<string>) {
  for (const id of state.commands.keys()) {
    if (!attached.has(id)) {
      state.commands.delete(id);
    }
  }
  for (const id of state.models.keys()) {
    if (!known.has(id)) {
      state.models.delete(id);
    }
  }
}

function pruneSessions(state: TuiState, sessions: SessionInfo[]) {
  const known = new Set(sessions.map((s) => s.id));
  const attached = new Set(sessions.filter((s) => s.attached).map((s) => s.id));
  pruneTimelines(state, attached);
  pruneOffers(state, known, attached);
}

/** Take a sessions snapshot; turns of sessions that no longer run lost their `ended` event. */
export function setSessions(state: TuiState, sessions: SessionInfo[]) {
  state.sessions = sessions;
  const live = new Set(
    sessions.filter((s) => s.state === "running" || s.state === "waiting").map((s) => s.id),
  );
  for (const id of state.turns.keys()) {
    if (!live.has(id)) {
      state.turns.delete(id);
    }
  }
  pruneSessions(state, sessions);
}

/** Sessions a plain message goes to: the marked ones, else the selected one. */
export function targets(state: TuiState) {
  if (state.marked.size > 0) {
    return [...state.marked];
  }
  return state.selected ? [state.selected] : [];
}

/** The prompt answers apply to: only ever the selected session's oldest one. */
export function selectedPrompt(state: TuiState) {
  return state.selected ? state.prompts.find((p) => p.sessionId === state.selected) : undefined;
}

/** Session ids with prompts waiting, each once, oldest prompt first. */
export function waitingIds(state: TuiState) {
  return [...new Set(state.prompts.map((p) => p.sessionId))];
}

export interface Waiting {
  sessionId: string;
  count: number;
}

/** Sessions other than the selected one that wait for an answer. */
export function waitingElsewhere(state: TuiState): Waiting[] {
  return waitingIds(state)
    .filter((id) => id !== state.selected)
    .map((sessionId) => ({
      sessionId,
      count: state.prompts.filter((p) => p.sessionId === sessionId).length,
    }));
}

/**
 * The next waiting session after the selected one, wrapping around: listed ones in list order, then waiting sessions
 * the list hides (filtered out or not loaded), so every waiting session is reachable.
 */
export function nextWaiting(state: TuiState) {
  const listed = visibleSessions(state).map((s) => s.id);
  const waiting = waitingIds(state);
  const hidden = waiting.filter((id) => !listed.includes(id));
  const rank = (id: string) => {
    const at = listed.indexOf(id);
    if (at !== -1) {
      return at;
    }
    const off = hidden.indexOf(id);
    return off === -1 ? -1 : listed.length + off;
  };
  const order = waiting.toSorted((a, b) => rank(a) - rank(b));
  const here = rank(state.selected ?? "");
  return order.find((id) => rank(id) > here) ?? order.find((id) => id !== state.selected) ?? null;
}

/** Groups newest first, filtered like sessions. */
export function visibleGroups(state: TuiState) {
  const filter = listFilter(state);
  const now = Date.now();
  return state.groups
    .filter((g) => groupMatches(filter, g, state.sessions, now))
    .toSorted((a, b) => b.createdAt - a.createdAt)
    .slice(0, filter.limit ?? undefined);
}

export function cursorGroup(state: TuiState) {
  const groups = visibleGroups(state);
  return groups.find((g) => g.id === state.groupCursor) ?? groups[0];
}

export function moveGroupCursor(state: TuiState, delta: number) {
  const groups = visibleGroups(state);
  const index = groups.findIndex((g) => g.id === cursorGroup(state)?.id);
  const next = groups[Math.max(0, Math.min(groups.length - 1, index + delta))];
  state.groupCursor = next?.id ?? null;
}

/** A group is marked when all of its sessions are. */
export function groupMarked(state: TuiState, group: Group) {
  return group.sessionIds.length > 0 && group.sessionIds.every((id) => state.marked.has(id));
}

/** Mark the group's sessions as send targets; a fully marked group is unmarked instead. */
export function toggleGroupMarks(state: TuiState, group: Group) {
  const all = groupMarked(state, group);
  state.marked = all ? new Set() : new Set(group.sessionIds);
  return !all;
}

/**
 * Selects `id`: keeps the composer's `text` for the session left and returns the draft kept for `id`. Text written
 * with no listed session selected, to the marked sessions, or to the session selected again stays in the composer.
 */
export function selectDraft(state: TuiState, text: string, id: string | null) {
  if (id === state.selected || state.focus === "orchestrate") {
    state.selected = id;
    return text;
  }
  const unsent = unsentText(state.history, text);
  const owner = draftOwner(state);
  state.selected = id;
  resetHistory(state.history);
  const kept = (id && state.drafts.get(id)) ?? "";
  if (owner === null) {
    return unsent || kept;
  }
  storeDraft(state.drafts, owner, unsent);
  return kept;
}

function resetHistory(history: History) {
  history.at = history.lines.length;
  history.draft = "";
}

function storeDraft(drafts: Map<string, string>, id: string, text: string) {
  if (text) {
    drafts.set(id, text);
  } else {
    drafts.delete(id);
  }
}

/** The session the composer's text belongs to; none while nothing listed is selected or sessions are marked. */
function draftOwner(state: TuiState) {
  const listed = state.sessions.some((s) => s.id === state.selected);
  return listed && state.marked.size === 0 ? state.selected : null;
}

function restoreNonOrchestrate(state: TuiState, owner: string | null) {
  if (owner) {
    return state.drafts.get(owner) ?? "";
  }
  const restored = state.unownedDraft;
  state.unownedDraft = "";
  return restored;
}

/** Stash/restore composer text when entering or leaving `orchestrate` focus. */
export function swapOrchestrateDraft(state: TuiState, text: string, entering: boolean): string {
  const unsent = unsentText(state.history, text);
  resetHistory(state.history);
  const owner = draftOwner(state);
  if (!entering) {
    state.orchestrateDraft = unsent;
    return restoreNonOrchestrate(state, owner);
  }
  if (owner) {
    storeDraft(state.drafts, owner, unsent);
  } else {
    state.unownedDraft = unsent;
  }
  return state.orchestrateDraft;
}

/** The composer's text, or the text a recalled sent line stands in for. */
function unsentText(history: History, text: string) {
  const recalled = history.at < history.lines.length && text === history.lines[history.at];
  return recalled ? history.draft : text;
}

/** Keep a sent line for recall; a repeat of the last one is kept once. */
export function remember(history: History, line: string) {
  if (history.lines.at(-1) !== line) {
    history.lines.push(line);
  }
  history.at = history.lines.length;
  history.draft = "";
}

/** The composer text `delta` lines away in the history (past the newest: the unsent draft); null at either end. */
export function recall(history: History, current: string, delta: number) {
  const at = Math.max(0, Math.min(history.lines.length, history.at + delta));
  if (at === history.at) {
    return null;
  }
  if (history.at === history.lines.length) {
    history.draft = current;
  }
  history.at = at;
  return history.lines[at] ?? history.draft;
}

/** "profile · title" of a session; the id when it is not listed. */
export function sessionLabel(state: TuiState, id: string) {
  const session = state.sessions.find((s) => s.id === id);
  return session ? `${session.profile} · ${session.name || session.title || session.nativeId}` : id;
}

/** What the selected session offers; empty while unknown. */
export function sessionOffer(state: TuiState): Offer {
  const id = state.selected ?? "";
  return {
    commands: state.commands.get(id) ?? [],
    models: state.models.get(id) ?? [],
    model: state.sessions.find((s) => s.id === id)?.model ?? null,
  };
}

/** The permission mode shown in the status bar: launch mode while orchestrating, else the selected session's. */
export function shownPermissions(state: TuiState) {
  if (state.focus === "orchestrate") {
    return state.orchestratePermissions ?? state.panchestrator.permissions ?? state.permissions;
  }
  const session = state.sessions.find((s) => s.id === state.selected);
  return session?.permissions ?? state.permissions;
}

/** The maxAgents the next opt+p launch takes. */
export function launchMaxAgents(state: TuiState) {
  return state.orchestrateMaxAgents ?? state.panchestrator.maxAgents;
}

/** Steps the next launch's maxAgents by `delta`, never below 1. */
export function stepMaxAgents(state: TuiState, delta: number) {
  state.orchestrateMaxAgents = Math.max(1, launchMaxAgents(state) + delta);
}

/** ctrl+y and ctrl+n answer the selected prompt with its first option of these kinds. */
const QUICK_KINDS: Record<QuickKey, string[]> = { y: ["allow", "answer"], n: ["deny"] };
export type QuickKey = "y" | "n";
export const QUICK_KEYS: QuickKey[] = ["y", "n"];

export function quickOption(options: { id: string; kind: string }[], key: QuickKey) {
  return options.find((o) => QUICK_KINDS[key].includes(o.kind))?.id;
}
