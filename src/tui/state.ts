import { applyPlan, hiddenTaskDelta } from "../shared/agent-output.ts";
import type { Categories } from "../shared/categories.ts";
import { EMPTY_DRAFT, filledDrafts, type SavedDraft } from "../shared/drafts.ts";
import {
  descendantsOf,
  groupMatches,
  knownSources,
  newestTrees,
  parseFilter,
  rootsOf,
  sessionMatches,
} from "../shared/filter.ts";
import { expandAll } from "../shared/modes.ts";
import { EXPERIMENTAL_DEFAULTS, experimentalSettings } from "../shared/settings.ts";
import type {
  AmphetamineState,
  AskResult,
  BootstrapProject,
  Config,
  ConfigPatch,
  ConnectionState,
  CurateEntry,
  Followups,
  GitInfo,
  Group,
  Item,
  PanchestratorConfig,
  PanEvent,
  PlanEvent,
  PendingPrompt,
  Profile,
  PermissionMode,
  ProviderId,
  QueuedMessage,
  RemoteHost,
  SessionCommand,
  SessionModel,
  SessionInfo,
  StartAgent,
  StartRequest,
  ShellResult,
  UsageReport,
} from "../types.ts";
import type { ArenaPanel } from "./arena.ts";
import {
  type ComposerState,
  edit,
  editSlot,
  enhance,
  initialComposer,
  NOBODY,
  isLaunch,
  QUEUED,
  remember,
  renameSlot,
  replaceSlot,
  sessionDrafts,
  settle,
  slotText,
  undoEnhanced,
} from "./composer.ts";
import type { DraftChange, DraftNews } from "./draft-sync.ts";
import type { FilesPanel } from "./files.ts";
import { keybindings, type Keybindings } from "./keybindings.ts";
import type { QueuePanel } from "./queue.ts";
import type { Search } from "./search.ts";
import { type ProvidersPanel, providersPanel } from "./settings-providers.ts";
import type { SettingsPanel } from "./settings.ts";
import type { Offer } from "./slash.ts";
import { type CategoryColor, isCategoryColor, sessionTones } from "./theme.ts";
import type { TimelinePanel } from "./timeline.ts";
import type { TranscriptSearch } from "./transcript-search.ts";

export interface Timeline {
  taskRevision?: number;
  plans?: Map<string, PlanEvent>;
  followups?: Followups;
  items: Item[];
  loaded: boolean;
}

export type ListView = "sessions" | "groups" | "archived";

/** Where keys go: the list (and groups view), the composer, or a launch mode. */
export type Focus = "list" | "composer" | "orchestrate" | "new";
/** the usage panel, its summary in the list's bottom border, or no usage */
export type UsageView = "panel" | "border" | "off";
/** what opt+u steps each view to */
export const NEXT_USAGE_VIEW: Record<UsageView, UsageView> = {
  panel: "border",
  border: "off",
  off: "panel",
};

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

/** Worktree setup a start on the host waits to run. */
export interface SetupReview {
  id: string;
  project: BootstrapProject;
}

/** One row in the visible session tree, with depth and ancestor continuation flags for connectors. */
export interface TreeRow {
  session: SessionInfo;
  depth: number;
  guides: boolean[];
  last: boolean;
}

/** Text shown instead of the transcript: help as rows of keys, or `raw` text as it is. */
export interface Output {
  arena?: ArenaPanel;
  text: string;
  raw?: boolean;
  /** the id of the setup review it shows in full */
  review?: string;
}

/** A `!command` run on the host from the composer, shown above it until dismissed. */
export interface ShellRun {
  id: string;
  command: string;
  cwd: string;
  running: boolean;
  /** both pipes as they arrived */
  output: string;
  /** the output's UTF-8 length while it streams */
  bytes: number;
  exitCode: number | null;
  signal: string | null;
  truncated: boolean;
  cancelled: boolean;
  error?: string;
}

/** A folder's repository; null outside one. */
export interface FolderGit {
  cwd: string;
  info: GitInfo | null;
}

export interface TuiState extends ComposerState {
  bindings: Keybindings;
  renaming: string | null;
  queuePanel: QueuePanel | null;
  sessions: SessionInfo[];
  selected: string | null;
  /** what the top list shows */
  view: ListView;
  /** highlighted row in the groups view */
  groupCursor: string | null;
  /** the client's link to the host; anything but open means events may be missed */
  connection: ConnectionState;
  /** why the client stopped retrying; empty unless disconnected */
  connectionReason: string;
  /** a reconnect is reloading the host's state; actions wait until it is current */
  syncing: boolean;
  /** sessions whose last send got no reply: their transcripts are fetched again on reconnect */
  unconfirmed: Set<string>;
  remote: RemoteHost | null;
  marked: Set<string>;
  filter: string;
  timelines: Map<string, Timeline>;
  prompts: PendingPrompt[];
  /** oldest first */
  reviews: SetupReview[];
  /** the review the prompt bar shows, `whole` when all of it fits there: the answer keys are its own */
  shownReview: { id: string; whole: boolean } | null;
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
  /** outlives the panel, so an update can finish while it is closed */
  providers: ProvidersPanel;
  files: FilesPanel | null;
  /** /ask answers above the composer, oldest first */
  answers: Answer[];
  mentions: string[];
  /** the mention tab put in the draft, while tab cycles through `mentions` */
  mentionPick: number | null;
  filesEnabled: boolean;
  followupsEnabled: boolean;
  latencyMs: number | null;
  /** the usage panel, else its summary in the status line */
  usageView: UsageView;
  search: Search | TranscriptSearch | null;
  timelinePanel: TimelinePanel | null;
  trail: Trail;
  focus: Focus;
  /** animation frame, counted up while a session runs a turn */
  spin: number;
  /** the cwd's repository; null outside one */
  git: GitInfo | null;
  /** the composer's folder's repository, when it is not the cwd */
  sessionGit: FolderGit | null;
  /** the last `!command`, until dismissed */
  shell: ShellRun | null;
  /** output arrived for the transcript while it was scrolled up */
  unseen: boolean;
  amphetamine: AmphetamineState;
  experimental: Config["experimental"];
  panchestrator: PanchestratorConfig;
  orchestrateProfile: string | null;
  orchestrateAllowedProfiles: string[] | null;
  profilePick: number | null;
  newAgents: StartAgent[];
  starting: SessionInfo[];
  /** per-run permission override in opt+p mode; null inherits panchestrator.permissions / permissions */
  orchestratePermissions: PermissionMode | null;
  /** per-run maxAgents override in opt+p mode; null inherits panchestrator.maxAgents */
  orchestrateMaxAgents: number | null;
  /** in-flight handyman requests started by the TUI */
  handymanBusy: number;
  /** session id → the category it is in; a category exists while a session is in it */
  categories: Map<string, string>;
  /** the sessions view lists categories, their sessions under them */
  categorized: boolean;
  sessionTones: ReturnType<typeof sessionTones>;
  /** a bar in the provider's color left of each reply */
  assistantBorder: boolean;
  agentOutput: Config["agentOutput"];
  midTurn: Config["midTurn"];
  /** per-category overrides from /color */
  categoryColors: Map<string, CategoryColor>;
}

export interface TuiStore extends Categories {
  drafts?: Record<string, SavedDraft>;
  categorized: boolean;
}

type TuiStart = Pick<
  TuiState,
  "cwd" | "permissions" | "filter" | "panchestrator" | "assistantBorder" | "agentOutput" | "midTurn"
> & {
  sessionBackgrounds: Config["sessionBackgrounds"];
  store: TuiStore;
  remote?: RemoteHost | null;
};
export type TuiInit = TuiStart &
  Pick<Config, "home" | "listRefreshMs" | "composerStyle" | "panLocation"> & {
    /** writes keys to the config file: the filter the TUI starts with (null drops it), `/settings`' values */
    saveConfig: (patch: ConfigPatch) => Promise<void>;
    saveStore: (store: TuiStore) => Promise<void>;
    refreshCategories?: () => Categories;
    /** what other windows changed in the drafts, given the ones held here */
    refreshDrafts?: (drafts: Record<string, SavedDraft>) => DraftNews;
  };

function initialLaunches() {
  return {
    orchestrateProfile: null,
    orchestrateAllowedProfiles: null,
    profilePick: null,
    newAgents: [],
    starting: [],
    orchestratePermissions: null,
    orchestrateMaxAgents: null,
  };
}

function initialCollections() {
  return {
    bindings: keybindings(),
    renaming: null,
    queuePanel: null,
    sessions: [],
    prompts: [],
    reviews: [],
    shownReview: null,
    usage: [],
    profiles: [],
    groups: [],
    marked: new Set<string>(),
    timelines: new Map<string, Timeline>(),
    profileProviders: new Map<string, ProviderId>(),
    commands: new Map<string, SessionCommand[]>(),
    models: new Map<string, SessionModel[]>(),
    expanded: new Set<string>(),
    expandedParents: new Set<string>(),
    turns: new Map<string, number>(),
    mentions: [],
    mentionPick: null,
    filesEnabled: false,
    latencyMs: null,
    unconfirmed: new Set<string>(),
    ...initialLaunches(),
    handymanBusy: 0,
    sessionGit: null,
    shell: null,
    files: null,
    providers: providersPanel(),
  };
}

export function initialState({
  store,
  sessionBackgrounds,
  remote = null,
  ...start
}: TuiStart): TuiState {
  return {
    selected: null,
    view: "sessions",
    groupCursor: null,
    connection: "open",
    connectionReason: "",
    syncing: false,
    followupsEnabled: false,
    remote,
    notice: "",
    output: null,
    settings: null,
    answers: [],
    usageView: "panel",
    search: null,
    timelinePanel: null,
    trail: { ids: [], at: -1 },
    focus: "list",
    spin: 0,
    git: null,
    unseen: false,
    amphetamine: { active: false, lidClosed: false },
    experimental: EXPERIMENTAL_DEFAULTS,
    ...start,
    sessionTones: sessionTones(sessionBackgrounds),
    ...initialCollections(),
    ...fromStore(store),
  };
}

function fromStore(store: TuiStore) {
  return {
    ...categoryMaps(store),
    ...initialComposer(store.drafts ?? {}),
    categorized: store.categorized,
  };
}

export function categoryMaps(store: Categories) {
  const names = new Set(Object.values(store.categories));
  const colors = Object.entries(store.categoryColors).flatMap(([name, color]) =>
    isCategoryColor(color) && names.has(name) ? [[name, color] as const] : [],
  );
  return {
    categories: new Map(Object.entries(store.categories)),
    categoryColors: new Map(colors),
  };
}

export function storeOf(state: TuiState): TuiStore {
  const drafts = filledDrafts(sessionDrafts(state));
  return {
    ...(Object.keys(drafts).length && { drafts }),
    categorized: state.categorized,
    categories: Object.fromEntries(state.categories),
    categoryColors: Object.fromEntries(state.categoryColors),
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

function inViewArchive(state: TuiState, session: SessionInfo) {
  return state.view === "archived" ? session.archived : !session.archived;
}

/** The list one render pass draws: filtered once, its tree built once. */
interface ListPass {
  sessions: SessionInfo[];
  tree: TreeRow[] | null;
}

const passes = new WeakMap<TuiState, ListPass>();

/** Runs `draw` with the session list computed once for it; the state must not change while it draws. */
export function listPass<T>(state: TuiState, draw: () => T): T {
  passes.set(state, { sessions: matchedSessions(state), tree: null });
  try {
    return draw();
  } finally {
    passes.delete(state);
  }
}

function filteredSessions(state: TuiState) {
  return passes.get(state)?.sessions ?? matchedSessions(state);
}

function matchedSessions(state: TuiState) {
  const filter = listFilter(state);
  const now = Date.now();
  const matched = state.sessions.filter(
    (s) => !s.ephemeral && inViewArchive(state, s) && sessionMatches(filter, s, now),
  );
  return listRows(state, filter.limit === null ? matched : newestTrees(matched, filter.limit));
}

const CATEGORY_PREFIX = "category:";

/** A category's row id; never a session's, whose ids start with a provider. */
export function categoryId(name: string) {
  return `${CATEGORY_PREFIX}${name}`;
}

/** The category a list row stands for; null on a session's row. */
export function categoryOf(id: string | null) {
  return id?.startsWith(CATEGORY_PREFIX) ? id.slice(CATEGORY_PREFIX.length) : null;
}

/** Category names, each once, as sessions joined them. */
export function categoryNames(state: TuiState) {
  return [...new Set(state.categories.values())];
}

/** The category's sessions the list shows under its row: what acting on the category acts on. */
export function categoryMembers(state: TuiState, name: string) {
  const id = categoryId(name);
  return filteredSessions(state).filter((s) => s.parentId === id);
}

/** Only sessions with no listed parent go in categories; sub-sessions stay under their root. */
function isRoot(state: TuiState, id: string) {
  const parentId = state.sessions.find((s) => s.id === id)?.parentId;
  return !parentId || !state.sessions.some((s) => s.id === parentId);
}

const LOCAL_ROW = {
  lastMessage: "",
  busyElsewhere: false,
  groupId: null,
  parentId: null,
  context: null,
  ephemeral: false,
  transcriptOnly: false,
  orchestrator: false,
  archived: false,
  status: "",
};

/** A row for the category, as recent as its newest session. */
function categoryRow(name: string, members: SessionInfo[]): SessionInfo {
  return {
    ...LOCAL_ROW,
    id: categoryId(name),
    provider: members[0]?.provider ?? "claude",
    profile: "",
    nativeId: name,
    title: name,
    name,
    cwd: "",
    updatedAt: Math.max(...members.map((m) => m.updatedAt)),
    state: "idle",
    attached: false,
    model: null,
    effort: null,
    permissions: null,
  };
}

function listRows(state: TuiState, sessions: SessionInfo[]) {
  const rows = categoryRows(state, sessions);
  return state.view === "sessions" && state.starting.length ? [...state.starting, ...rows] : rows;
}

/** A category heads its sessions' trees in the categorized view. */
function categoryRows(state: TuiState, sessions: SessionInfo[]) {
  if (!state.categorized || state.view !== "sessions") {
    return sessions;
  }
  const roots = new Set(rootsOf(sessions).map((s) => s.id));
  const placed = sessions.filter((s) => roots.has(s.id) && state.categories.has(s.id));
  const byName = Map.groupBy(placed, (s) => state.categories.get(s.id) ?? "");
  const heads = [...byName].map(([name, members]) => categoryRow(name, members));
  const nested = sessions.map((s) => {
    const name = roots.has(s.id) ? state.categories.get(s.id) : undefined;
    return name === undefined ? s : { ...s, parentId: categoryId(name) };
  });
  return [...heads.toSorted((a, b) => b.updatedAt - a.updatedAt), ...nested];
}

/** Puts the sessions in category `name`; null takes them out of theirs. */
export function setCategory(state: TuiState, ids: string[], name: string | null) {
  const roots = ids.filter((id) => isRoot(state, id));
  for (const id of roots) {
    if (name) {
      state.categories.set(id, name);
    } else {
      state.categories.delete(id);
    }
  }
  pruneColors(state);
  return roots.length;
}

/** An emptied category's color goes with it. */
function pruneColors(state: TuiState) {
  const names = categoryNames(state);
  for (const name of state.categoryColors.keys()) {
    if (!names.includes(name)) {
      state.categoryColors.delete(name);
    }
  }
}

/** What curating did to the categories. */
export interface Categorized {
  placed: number;
  created: string[];
}

/** Adds to `known` (lower-cased → name) each category the entries name that it lacks, as first spelled. */
function newCategories(known: Map<string, string>, entries: CurateEntry[]) {
  const created: string[] = [];
  for (const { category } of entries) {
    if (category && !known.has(category.toLowerCase())) {
      known.set(category.toLowerCase(), category);
      created.push(category);
    }
  }
  return created;
}

/** Sessions that already have a category or live under a listed parent need names only. */
export function skipCategoryIds(state: TuiState) {
  const skip = new Set(state.categories.keys());
  for (const s of state.sessions) {
    if (!isRoot(state, s.id)) {
      skip.add(s.id);
    }
  }
  return [...skip];
}

/**
 * Uncategorized curated sessions join the category the curator picked: an existing one (any case), else a new one;
 * sessions already in a category stay there.
 */
export function applyCurated(state: TuiState, entries: CurateEntry[]): Categorized {
  const known = new Map(categoryNames(state).map((n) => [n.toLowerCase(), n]));
  const open = entries.filter(
    (e) => e.category && !state.categories.has(e.id) && isRoot(state, e.id),
  );
  const created = newCategories(known, open);
  const placed = open.flatMap((e) => {
    const name = known.get(e.category?.toLowerCase() ?? "");
    return name ? [{ id: e.id, name }] : [];
  });
  for (const { id, name } of placed) {
    state.categories.set(id, name);
  }
  return { placed: placed.length, created };
}

/** Mark the category's unarchived sessions; a fully marked category is unmarked instead. */
export function toggleCategoryMarks(state: TuiState, name: string) {
  const ids = categoryMembers(state, name).map((s) => s.id);
  const all = ids.length > 0 && ids.every((id) => state.marked.has(id));
  for (const id of ids) {
    if (all) {
      state.marked.delete(id);
    } else {
      state.marked.add(id);
    }
  }
}

/** Shown in the transcript's place while a category is selected: its sessions. */
export function categoryText(state: TuiState, name: string) {
  const members = categoryMembers(state, name);
  const rows = members.map((s) => `  ${s.profile} · ${s.name || s.title || s.nativeId}`);
  return [`${name} · ${members.length} sessions`, ...rows].join("\n");
}

/** Renames a category; joining one that exists merges the two. */
export function renameCategory(state: TuiState, from: string, to: string) {
  if (state.expandedParents.delete(categoryId(from))) {
    state.expandedParents.add(categoryId(to));
  }
  renameSlot(state, categoryId(from), categoryId(to));
  moveColor(state, from, to);
  for (const [id, name] of state.categories) {
    if (name === from) {
      state.categories.set(id, to);
    }
  }
}

/** A merge keeps the color of the category it joins. */
function moveColor(state: TuiState, from: string, to: string) {
  const color = state.categoryColors.get(from);
  if (from === to || !color) {
    return;
  }
  state.categoryColors.delete(from);
  if (!categoryNames(state).includes(to)) {
    state.categoryColors.set(to, color);
  }
}

interface WalkSpec {
  children: Map<string, SessionInfo[]>;
  expanded: Set<string>;
  seen: Set<string>;
}

function withChildren(
  session: SessionInfo,
  spec: WalkSpec,
  depth: number,
  guides: boolean[],
  last: boolean,
): TreeRow[] {
  spec.seen.add(session.id);
  const self: TreeRow = { session, depth, guides, last };
  if (!spec.expanded.has(session.id)) {
    return [self];
  }
  const under = (spec.children.get(session.id) ?? []).filter((c) => !spec.seen.has(c.id));
  const nextGuides = depth === 0 ? [] : [...guides, !last];
  return [
    self,
    ...under.flatMap((c, i) =>
      withChildren(c, spec, depth + 1, nextGuides, i === under.length - 1),
    ),
  ];
}

function treeRows(sessions: SessionInfo[], expanded: Set<string>): TreeRow[] {
  const spec: WalkSpec = {
    children: Map.groupBy(sessions, (s) => s.parentId ?? ""),
    expanded,
    seen: new Set(),
  };
  const roots = rootsOf(sessions);
  return roots.flatMap((s, i) => withChildren(s, spec, 0, [], i === roots.length - 1));
}

/** Shown sessions newest first with tree depth and connector guides. */
export function visibleTree(state: TuiState) {
  const pass = passes.get(state);
  if (!pass) {
    return treeRows(filteredSessions(state), state.expandedParents);
  }
  pass.tree ??= treeRows(pass.sessions, state.expandedParents);
  return pass.tree;
}

/** Shown sessions newest first, each followed by its expanded child / sub-agent sessions. */
export function visibleSessions(state: TuiState) {
  return visibleTree(state).map((r) => r.session);
}

/** Total non-ephemeral sessions in the active view without the filter (respecting collapsed sub-agents). */
export function totalSessions(state: TuiState) {
  return treeRows(
    listRows(
      state,
      state.sessions.filter((s) => !s.ephemeral && inViewArchive(state, s)),
    ),
    state.expandedParents,
  ).length;
}

/** Nearest visible session outside `removed`, preferring below then above `current`. */
export function neighbourAfter(
  visible: SessionInfo[],
  current: string | null,
  removed: Set<string>,
): string | null {
  const at = visible.findIndex((s) => s.id === current);
  const start = at === -1 ? 0 : at;
  const below = visible.slice(start + 1).find((s) => !removed.has(s.id));
  if (below) {
    return below.id;
  }
  const above = visible.slice(0, start).findLast((s) => !removed.has(s.id));
  return above?.id ?? null;
}

export function isStartingOrRunning(session: SessionInfo) {
  return session.attached && (session.state === "running" || session.state === "starting");
}

export function isWaiting(session: SessionInfo, pending: Set<string>) {
  return pending.has(session.id) || (session.attached && session.state === "waiting");
}

/** Per parent in the filtered list: total descendant count and whether any descendant waits or runs. */
export function sessionChildrenInfo(
  state: TuiState,
  pending: Set<string>,
): Map<string, ChildSummary> {
  const shown = filteredSessions(state);
  const children = Map.groupBy(shown, (s) => s.parentId ?? "");
  const result = new Map<string, ChildSummary>();
  for (const session of shown) {
    const descendants = descendantsOf(session.id, children);
    if (descendants.length > 0) {
      result.set(session.id, {
        count: descendants.length,
        waiting: descendants.some((d) => isWaiting(d, pending)),
        running: descendants.some(isStartingOrRunning),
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
  if (state.categorized) {
    expandCategories(state, seen);
  }
}

function expandCategories(state: TuiState, ids: Set<string>) {
  for (const id of ids) {
    const name = state.categories.get(id);
    if (name !== undefined) {
      state.expandedParents.add(categoryId(name));
    }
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
    const timeline = state.timelines.get(session.id);
    if (timeline) {
      delete timeline.followups;
    }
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
  timeline.taskRevision = (timeline.taskRevision ?? 0) + 1;
  const at = timeline.items.findLastIndex((i) => i.id === item.id);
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
  const at = timeline.items.findLastIndex((i) => i.id === itemId);
  const item = timeline.items[at];
  if (!item || item.kind === "tool" || item.kind === "notice") {
    return;
  }
  timeline.items[at] = { ...item, text: item.text + text };
  if (!hiddenTaskDelta(item, state.sessions.find((s) => s.id === sessionId)?.state)) {
    timeline.taskRevision = (timeline.taskRevision ?? 0) + 1;
  }
}

const MAX_TIMELINES = 15;

export function loadingTimeline(): Timeline {
  return { items: [], loaded: false };
}

function isDetached(state: TuiState, id: string) {
  return state.sessions.some((s) => s.id === id && !s.attached);
}

function pinnedTimeline(state: TuiState, id: string, keepId: string) {
  return id === keepId || id === state.selected || state.turns.has(id) || isPending(id);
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
  let items = snapshot.map((i) => live.get(i.id) ?? i);
  for (const event of loading.plans?.values() ?? []) {
    items = applyPlan(items, event);
  }
  delete loading.plans;
  return {
    ...loading,
    items: [...items, ...loading.items.filter((i) => !known.has(i.id))],
    loaded: true,
  };
}

function updatePlan(state: TuiState, event: PlanEvent) {
  const timeline = state.timelines.get(event.sessionId);
  if (!timeline) {
    return;
  }
  if (!timeline.loaded) {
    timeline.plans ??= new Map();
    timeline.plans.set(event.itemId, event);
  }
  timeline.items = applyPlan(timeline.items, event);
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
    case "plan": {
      return updatePlan(state, event);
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
      return markTurn(state, event.sessionId, event.phase);
    }
    case "experimental": {
      return applyExperimental(state, event.values);
    }
    default: {
      applyOther(state, event);
      applyOffer(state, event);
    }
  }
}

/** the live output kept, as the host caps what it captures */
const SHELL_BYTES = 256 * 1024;

function appendShell(run: ShellRun | null, id: string, chunk: string) {
  if (!run?.running || run.id !== id || run.truncated) {
    return;
  }
  const room = SHELL_BYTES - run.bytes;
  const bytes = Buffer.byteLength(chunk);
  if (bytes <= room) {
    run.output += chunk;
    run.bytes += bytes;
    return;
  }
  const { read, written } = new TextEncoder().encodeInto(chunk, new Uint8Array(Math.max(0, room)));
  run.output += chunk.slice(0, read);
  run.bytes += written;
  run.truncated = true;
}

export function newShell(command: string, cwd: string): ShellRun {
  return {
    id: crypto.randomUUID(),
    command,
    cwd,
    running: true,
    output: "",
    bytes: 0,
    exitCode: null,
    signal: null,
    truncated: false,
    cancelled: false,
  };
}

/** The streamed output unless chunks were missed: then the host's capture, stdout before stderr. */
function finalOutput(live: string, { stdout, stderr }: ShellResult) {
  if (live.length >= stdout.length + stderr.length) {
    return live;
  }
  return [stdout.replace(/\n$/u, ""), stderr].filter(Boolean).join("\n");
}

/** The host's result for the shown run; a dismissed or replaced run's is dropped. */
export function finishShell(state: TuiState, id: string, result: ShellResult) {
  const run = state.shell;
  if (run?.id !== id) {
    return;
  }
  run.running = false;
  run.output = finalOutput(run.output, result);
  run.exitCode = result.exitCode;
  run.signal = result.signal;
  run.truncated ||= result.truncated;
  run.cancelled = result.cancelled;
  if (state.sessionGit?.cwd === run.cwd) {
    state.sessionGit = null;
  }
}

/** The selected session the composer writes to; none during launch or on a category. */
export function composerSession(state: TuiState) {
  if (isLaunch(state.focus)) {
    return undefined;
  }
  return state.sessions.find((s) => s.id === state.selected);
}

/** The composer's folder: the selected session's, else where new sessions start. */
export function composerCwd(state: TuiState) {
  return composerSession(state)?.cwd || state.cwd;
}

/** The composer's folder's repository; null outside one or while unknown. */
export function composerGit(state: TuiState) {
  const cwd = composerCwd(state);
  if (cwd === state.cwd) {
    return state.git;
  }
  return state.sessionGit?.cwd === cwd ? state.sessionGit.info : null;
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
  applyLink(state, event);
}

/** What reaches only this client's own connection. */
function applyLink(state: TuiState, event: PanEvent) {
  if (event.type === "connection") {
    applyConnection(state, event);
  }
  if (event.type === "bootstrap") {
    applyReview(state, event);
  }
}

/** The text opened from a review goes with it. */
function setReviews(state: TuiState, reviews: SetupReview[]) {
  const opened = state.output?.review;
  if (opened && !reviews.some(({ id }) => id === opened)) {
    state.output = null;
  }
  state.reviews = reviews;
}

/** A null project closes the review. */
function applyReview(state: TuiState, { id, project }: Extract<PanEvent, { type: "bootstrap" }>) {
  const rest = state.reviews.filter((review) => review.id !== id);
  setReviews(state, project ? [...rest, { id, project }] : rest);
}

/** A client that stopped retrying says why at once, not on the next blocked action. */
function applyConnection(state: TuiState, event: Extract<PanEvent, { type: "connection" }>) {
  state.connection = event.state;
  setReviews(state, []);
  state.connectionReason = event.reason ?? "";
  if (event.state === "disconnected") {
    state.notice = blockedNotice(state);
  }
}

/** Host-changing actions wait for an open connection whose state is current. */
export function hostReady(state: TuiState) {
  return state.connection === "open" && !state.syncing;
}

export function hostLabel(state: TuiState) {
  return state.remote?.alias ?? "host";
}

/** Why a host-changing action did not run. */
export function blockedNotice(state: TuiState) {
  const host = hostLabel(state);
  if (state.connection === "disconnected") {
    const why = state.connectionReason ? `: ${state.connectionReason}` : "";
    return `${host} disconnected${why} · r retries`;
  }
  if (state.connection === "closed") {
    return `${host} connection closed`;
  }
  const phase = state.connection === "open" ? "syncing" : "reconnecting";
  return `${host} is ${phase}… · wait until it is connected`;
}

type FollowupsEvent = Extract<PanEvent, { type: "followups" }>;

function applyFollowups(state: TuiState, { sessionId, followups }: FollowupsEvent) {
  const timeline = state.timelines.get(sessionId);
  if (timeline) {
    timeline.followups = followups;
  }
  const emptied = sessionId === state.selected && !followups.messages.length;
  if (emptied && !state.queuePanel?.edit) {
    state.queuePanel = null;
  }
}

function applyOffer(state: TuiState, event: PanEvent) {
  if (event.type === "followups") {
    applyFollowups(state, event);
  }
  if (event.type === "commands") {
    state.commands.set(event.sessionId, event.commands);
  }
  if (event.type === "models") {
    state.models.set(event.sessionId, event.models);
  }
  if (event.type === "amphetamine") {
    state.amphetamine = event.state;
  }
  if (event.type === "shell") {
    appendShell(state.shell, event.id, event.chunk);
  }
}

export function applyExperimental(state: TuiState, values = EXPERIMENTAL_DEFAULTS) {
  state.experimental = values;
  if (!values.arena && state.output?.arena) {
    state.output = null;
  }
  if (state.settings) {
    const panel = state.settings;
    state.settings = { ...panel, values: { ...panel.values, ...experimentalSettings(values) } };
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

/** What one refresh read besides the session list. */
export interface HostSnapshot {
  profiles: Profile[];
  groups: Group[];
  prompts: PendingPrompt[];
  amphetamine: AmphetamineState;
}

const SNAPSHOT_EVENTS: ReadonlySet<PanEvent["type"]> = new Set([
  "group",
  "prompt",
  "prompt_resolved",
  "amphetamine",
  "experimental",
]);

/** `events` arrived while the snapshot was on its way, so they are applied over it. */
export function applySnapshot(state: TuiState, snapshot: HostSnapshot, events: PanEvent[]) {
  const { profiles, groups, prompts, amphetamine } = snapshot;
  state.profiles = profiles.map((p) => p.id);
  state.profileProviders = new Map(profiles.map((p) => [p.id, p.provider]));
  Object.assign(state, { groups, prompts, amphetamine });
  for (const event of events.filter(({ type }) => SNAPSHOT_EVENTS.has(type))) {
    applyEvent(state, event);
  }
}

/** The listed sessions with the changes that arrived while the list was on its way. */
export function withChanged(sessions: SessionInfo[], events: PanEvent[]) {
  const changed = new Map(
    events.flatMap((event) =>
      event.type === "session" && !event.session.ephemeral
        ? [[event.session.id, event.session] as const]
        : [],
    ),
  );
  const rest = sessions.filter(({ id }) => !changed.has(id));
  return [...changed.values(), ...rest].toSorted((a, b) => b.updatedAt - a.updatedAt);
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
  if (isPending(state.selected)) {
    return [];
  }
  if (state.marked.size > 0) {
    return [...state.marked];
  }
  const category = categoryOf(state.selected);
  if (category !== null) {
    return categoryMembers(state, category).map((s) => s.id);
  }
  return state.selected ? [state.selected] : [];
}

/** The prompt answers apply to: only ever the selected session's oldest one. */
export function selectedPrompt(state: TuiState) {
  if (state.focus === "new") {
    return undefined;
  }
  return state.selected ? state.prompts.find((p) => p.sessionId === state.selected) : undefined;
}

/** Something else on screen that the answer keys act on. */
function answerKeysTaken(state: TuiState) {
  const held = state.shell ? !state.shell.running : state.answers.length > 0;
  return held || selectedPrompt(state) !== undefined;
}

/** The review to show: one on screen keeps its place, a new one waits until the answer keys are free. */
export function activeReview(state: TuiState) {
  if (state.enhanced) {
    return undefined;
  }
  const shown = state.reviews.find(({ id }) => id === state.shownReview?.id);
  return shown ?? (answerKeysTaken(state) ? undefined : state.reviews[0]);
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
    .filter((id) => state.focus === "new" || id !== state.selected)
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

function groupHasActive(group: Group, sessions: SessionInfo[]) {
  const members = sessions.filter((s) => group.sessionIds.includes(s.id));
  return members.length === 0 || members.some((s) => !s.archived);
}

export function totalGroups(state: TuiState) {
  return state.groups.filter((g) => groupHasActive(g, state.sessions)).length;
}

/** Groups newest first, filtered like sessions, excluding groups whose sessions are all archived. */
export function visibleGroups(state: TuiState) {
  const filter = listFilter(state);
  const now = Date.now();
  const active = state.sessions.filter((s) => !s.ephemeral && !s.archived);
  return state.groups
    .filter((g) => groupHasActive(g, state.sessions) && groupMatches(filter, g, active, now))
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

/** Selects `id`, whose text the composer then shows, unless it holds text for marked sessions. */
export function selectDraft(state: TuiState, id: string | null) {
  state.selected = id;
  closeQueue(state);
  settleDraft(state);
}

/** The composer follows the focus, the selection and the marks. */
export function settleDraft(state: TuiState) {
  if (state.queuePanel?.edit) {
    settle(state, QUEUED);
  } else if (isLaunch(state.focus)) {
    settle(state, state.focus);
  } else {
    settle(state, state.marked.size > 0 ? null : (draftOwner(state) ?? NOBODY));
  }
}

/** Text edited while sessions are marked is for them, no longer its session's. */
/** Its text takes the composer; the session's draft waits in its slot. */
export function editQueued(state: TuiState, message: QueuedMessage, index: number) {
  state.queuePanel = { id: message.id, index, edit: message };
  state.drafts.set(QUEUED, { text: message.text, attachments: [] });
  settleDraft(state);
}

/** The edit is saved: its text goes and the session's draft is back. */
export function endQueueEdit(state: TuiState) {
  state.queuePanel = null;
  editSlot(state, QUEUED, () => EMPTY_DRAFT);
  settleDraft(state);
}

/** Closes the queue panel; an unsaved rewrite goes to the history. */
export function closeQueue(state: TuiState) {
  const edit = state.queuePanel?.edit;
  state.queuePanel = null;
  if (!edit) {
    return;
  }
  const draft = slotText(state);
  if (draft.text !== edit.text) {
    remember(state, draft);
    state.notice = "edit kept in history (↑ recalls it)";
  }
  endQueueEdit(state);
}

export function editDraft(state: TuiState, next: SavedDraft) {
  edit(state, next, state.marked.size > 0);
}

/** Shows the handyman's version, which can be undone. */
export function enhanceDraft(state: TuiState, next: SavedDraft) {
  enhance(state, next, state.marked.size > 0);
}

export function undoEnhancement(state: TuiState) {
  undoEnhanced(state, state.marked.size > 0);
}

/** The composer's session left the list: its text stays its draft and joins the history. */
export function orphanDraft(state: TuiState) {
  remember(state, { ...slotText(state) });
  if (state.marked.size === 0) {
    selectDraft(state, null);
  }
}

/** Takes in what another window did to a session's draft. */
export function takeDraft(state: TuiState, [id, draft]: DraftChange) {
  replaceSlot(state, id, draft ?? EMPTY_DRAFT);
}

/** The session the composer writes for; none while nothing listed is selected or sessions are marked. */
export function draftOwner(state: TuiState) {
  const listed =
    categoryOf(state.selected) !== null || state.sessions.some((s) => s.id === state.selected);
  return listed && state.marked.size === 0 ? state.selected : null;
}

/** "profile · title" of a session; the id when it is not listed. */
export function sessionLabel(state: TuiState, id: string) {
  const category = categoryOf(id);
  if (category !== null) {
    return `category · ${category}`;
  }
  const session = state.sessions.find((s) => s.id === id);
  return session ? `${session.profile} · ${session.name || session.title || session.nativeId}` : id;
}

/** What the selected session offers; empty while unknown. */
export function sessionOffer(state: TuiState): Offer {
  const id = state.selected ?? "";
  return {
    arena: state.experimental.arena,
    swarmMap: state.experimental.swarmMap,
    commands: state.commands.get(id) ?? [],
    models: state.models.get(id) ?? [],
    model: state.sessions.find((s) => s.id === id)?.model ?? null,
  };
}

/** The permission mode shown in the status bar: launch mode while orchestrating, else the selected session's. */
export function shownPermissions(state: TuiState) {
  if (state.focus === "new") {
    return state.permissions;
  }
  if (state.focus === "orchestrate") {
    return state.orchestratePermissions ?? state.panchestrator.permissions ?? state.permissions;
  }
  const session = state.sessions.find((s) => s.id === state.selected);
  return session?.permissions ?? state.permissions;
}

const PENDING_PREFIX = "starting:";

export function isPending(id: string | null) {
  return id?.startsWith(PENDING_PREFIX) ?? false;
}

export function isHostSession(id: string | null): id is string {
  return id !== null && !isPending(id) && categoryOf(id) === null;
}

export function selectedSession(state: TuiState) {
  const rows = isPending(state.selected) ? state.starting : state.sessions;
  return rows.find((s) => s.id === state.selected);
}

function startingRow(state: TuiState, agent: StartAgent, text: string): SessionInfo {
  const { profile, model, effort } = agent;
  const provider = state.profileProviders.get(profile);
  if (!provider) {
    throw new Error(`unknown profile ${profile}`);
  }
  return {
    ...LOCAL_ROW,
    id: PENDING_PREFIX + profile,
    provider,
    profile,
    nativeId: "",
    title: text.split("\n", 1)[0] ?? "",
    name: null,
    cwd: state.cwd,
    updatedAt: Date.now(),
    state: "starting",
    attached: true,
    model: model ?? null,
    effort: effort ?? null,
    permissions: state.permissions,
  };
}

export function showStarting(state: TuiState, { agents, text }: StartRequest) {
  const prompt = text || state.draft.text;
  state.starting = agents.map((agent) => startingRow(state, agent, prompt));
  for (const { id, updatedAt: at } of state.starting) {
    state.timelines.set(id, {
      loaded: true,
      items: [{ id, at, kind: "user", text: prompt }],
    });
  }
  state.notice = `starting ${agents.map((a) => a.profile).join(", ")}…`;
  const [first] = state.starting;
  if (!first) {
    throw new Error("no profiles available");
  }
  return first.id;
}

export function clearStarting(state: TuiState) {
  for (const { id } of state.starting) {
    state.timelines.delete(id);
    state.expanded.delete(id);
  }
  state.starting = [];
}

export function agentSpec({ profile, model, effort }: StartAgent) {
  return profile + (model ? `/${model}` : "") + (effort ? `@${effort}` : "");
}

export function toggleNewProfile(state: TuiState, profile: string) {
  const next = state.newAgents.filter((a) => a.profile !== profile);
  if (next.length === state.newAgents.length) {
    next.push({ profile });
  }
  if (next.length) {
    state.newAgents = next;
  }
}

export function launchProfile(state: TuiState) {
  return state.orchestrateProfile ?? state.panchestrator.profile;
}

export function launchAllowedProfiles(state: TuiState) {
  const { allowedProfiles } = state.panchestrator;
  return (
    state.orchestrateAllowedProfiles ??
    (allowedProfiles ? expandAll(allowedProfiles) : state.profiles)
  );
}

export function stepLaunchProfile(state: TuiState, delta: number) {
  const { profiles } = state;
  const current = state.focus === "new" ? state.newAgents[0]?.profile : launchProfile(state);
  const at = profiles.indexOf(current ?? "");
  const next = (at + delta + profiles.length) % profiles.length;
  const profile = profiles[next];
  if (!profile) {
    return;
  }
  if (state.focus === "new") {
    state.newAgents = [state.newAgents.find((a) => a.profile === profile) ?? { profile }];
  } else {
    state.orchestrateProfile = profile;
  }
}

export function toggleAllowedProfile(state: TuiState, index: number) {
  const allowed = launchAllowedProfiles(state);
  const next = state.profiles.filter((id, i) => {
    const enabled = allowed.includes(id);
    return i === index ? !enabled : enabled;
  });
  if (next.length === 0) {
    return false;
  }
  state.orchestrateAllowedProfiles = next;
  return true;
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
