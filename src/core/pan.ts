import { existsSync, realpathSync } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import { homedir, tmpdir, userInfo } from "node:os";
import nodePath from "node:path";

import { agyDriver } from "../providers/agy/index.ts";
import { claudeDriver } from "../providers/claude/index.ts";
import { codexDriver, type ProfileDriver } from "../providers/codex/index.ts";
import { applyPlan } from "../shared/agent-output.ts";
import { stripBridgeNoteItem, stripBridgePreview } from "../shared/bridge.ts";
import { maskedMcpServers, maskedProfile, unmaskRelay } from "../shared/env.ts";
import { errorText } from "../shared/errors.ts";
import { knownSources, newestTrees, parseFilter, sessionMatches } from "../shared/filter.ts";
import { matchesPrefix } from "../shared/format.ts";
import { lastReply } from "../shared/items.ts";
import {
  expandAgents,
  expandAll,
  HANDOFF_WORKERS,
  isHandoffWorkers,
  isProvider,
} from "../shared/modes.ts";
import { questionsOf } from "../shared/questions.ts";
import { clip, splitTranscript } from "../shared/text.ts";
import { HOST_PROTOCOL, VERSION } from "../shared/version.ts";
import type {
  AgentOutput,
  AnswerRequest,
  ArchiveRequest,
  AskRequest,
  BranchDiffRequest,
  ClassifyRequest,
  Item,
  AskResult,
  CommandRequest,
  Config,
  CreatePullRequest,
  ConfigureRequest,
  CurateEntry,
  CurateRequest,
  CurateResult,
  EnhanceRequest,
  RenameRequest,
  ConsultRequest,
  Driver,
  DriverSink,
  Group,
  Handle,
  HandoffRequest,
  HostInfo,
  HostSettings,
  ImgRequest,
  ImgResult,
  Input,
  InterruptOptions,
  Listener,
  McpBridge,
  McpOAuthRequest,
  McpRelayCallRequest,
  McpRelayConfig,
  McpServerStatus,
  McpServersPatch,
  NativeListMode,
  NativeSession,
  NoticeItem,
  OpenOptions,
  OrchestrateRequest,
  OrchestratorPolicy,
  PanClient,
  PanEvent,
  PeerParent,
  PeerParents,
  PeerWait,
  PeerWork,
  ArenaRequest,
  ArenaStart,
  PermissionMode,
  Profile,
  ProviderId,
  PullRequestWrite,
  ProviderStatus,
  PullRequestHead,
  PushPlanRequest,
  PushRequest,
  BootstrapRequest,
  PreviewRequest,
  PruneResult,
  QueueUpdate,
  ResolveDirRequest,
  ReviewPatchRequest,
  ReviewSource,
  SendRequest,
  SeenPullRequest,
  SessionDetail,
  SessionInfo,
  SessionQuery,
  SessionSettings,
  ShellRequest,
  ShowReviewRequest,
  StartRequest,
  StartResult,
  SwarmHop,
  TerminalCommand,
  TranscriptQuery,
  WaitEntry,
  WaitRequest,
  WebReaderRequest,
  WebSearchRequest,
  Worktree,
  WorktreeMode,
} from "../types.ts";
import { Amphetamine, type AwakeOps } from "./amphetamine.ts";
import { AppBinding, type AppOwner } from "./app-mcp.ts";
import { arenaFailure, Arenas, planArena, type Contestant } from "./arena.ts";
import { BootstrapReviews } from "./bootstrap-reviews.ts";
import { BootstrapRequiredError, incompleteCheckout } from "./bootstrap.ts";
import { branchDiff, branchReview } from "./branch-review.ts";
import { type Classifier, envClassifier } from "./classify.ts";
import {
  DEFAULT_MCP_SERVERS,
  checkConfig,
  claudeDir,
  claudeDirs,
  expandHome,
  hostSettings,
  profileEnv,
  scrubbedPrefixes,
  withHostSettings,
} from "./config.ts";
import {
  canonicalPath,
  fileChanges,
  isInsideDir,
  listFiles,
  listFolder,
  previewFile,
} from "./files.ts";
import { withNotices } from "./followups.ts";
import { gitStatus } from "./git.ts";
import { AccountBoard, resultOf } from "./github.ts";
import {
  type AgyImageTarget,
  IMG_TIMEOUT_MS,
  agyImagePrompt,
  collectAgyImage,
  generateImages,
  imageFileName,
} from "./img.ts";
import { latestMessage, notice } from "./items.ts";
import { LiveSession } from "./live.ts";
import { createMcpRelays, type McpRelayService } from "./mcp-client.ts";
import { ModelCatalog } from "./model-catalog.ts";
import { WorkerNotifier } from "./notify.ts";
import {
  type WaitHost,
  type WaitRegistration,
  attachedDescendants,
  checkOrchestratorSpawn,
  defaultOrchestratorPolicy,
  handoffWorkerTargets,
  liveEntry,
  orchestratorRoot,
  resolveOrchestrate,
  transferredPolicy,
  validateAllowed,
  waitForSessions,
} from "./orchestrate.ts";
import { mapConcurrent, raceTimeout } from "./proc.ts";
import {
  type ContextSource,
  type HandoffWorker,
  consultPrompt,
  categoryPlan,
  type CategoryPlan,
  curatePrompt,
  curateState,
  deliveryMessage,
  enhancePrompt,
  gitSnapshot,
  handoffCompactPrompt,
  NO_CATEGORY,
  handoffPrompt,
  orchestratorInstructions,
  stripOrchestratorItem,
  withFiles,
} from "./prompts.ts";
import { PROVIDER_CLIS, providerVersion, updateOnHost } from "./provider-updates.ts";
import { PullRequestCache, pullRequestVersion } from "./pull-request-cache.ts";
import { checkDetail } from "./pull-request-checks.ts";
import { pullRequestChoices } from "./pull-request-choices.ts";
import { NewsBoard } from "./pull-request-news.ts";
import { startOn } from "./pull-request-start.ts";
import { PullRequestWriter } from "./pull-request-writes.ts";
import { pullRequest, pullRequestDiscussion, pullRequests } from "./pull-requests.ts";
import { planPush } from "./push-plan.ts";
import type { Workspace } from "./push-target.ts";
import { Pusher } from "./push.ts";
import { ReplyStyle } from "./reply-style.ts";
import {
  checkReviewed,
  loadReview,
  loadReviewVersion,
  reviewPatch,
  type ReviewHost,
} from "./review.ts";
import { searchTranscripts } from "./search.ts";
import { Shell } from "./shell.ts";
import { type Seen, type SessionMeta, Store, sweepStaleMcpConfigs } from "./store.ts";
import { UsageBoard } from "./usage.ts";
import { createWebService, WEB_RELAY_SERVERS, type WebService } from "./web.ts";
import {
  type Checkout,
  createWorktree,
  discardWorktree,
  fetchBase,
  previewPrune,
  pruneWorktrees,
  removeCleanWorktree,
  type KeepHead,
  restoreWorktree,
  rollbackCheckouts,
  setUpCheckouts,
  worktreeNotices,
  type WorktreeSpec,
} from "./worktree.ts";

const LIST_TTL_MS = 3000;
const DEFAULT_LIMIT = 200;
const EXITED_MAX = 100;
const INTERRUPT_TIMEOUT_MS = 5000;
const BRIDGE_PREFIX = "bridge:";
/** Asks and consults stay off the event stream except their prompts and usage. */
const EPHEMERAL_HIDDEN = new Set<PanEvent["type"]>([
  "item",
  "plan",
  "delta",
  "session",
  "turn",
  "commands",
  "models",
  "followups",
]);
const ASK_CANCELLED = "cancelled with the asking turn";

async function resolveDir({ path, base }: ResolveDirRequest) {
  const resolved = nodePath.resolve(base || homedir(), expandHome(path));
  let info;
  try {
    info = await stat(resolved);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      throw new Error(`no such directory: ${path}`, { cause: error });
    }
    throw error;
  }
  if (!info.isDirectory()) {
    throw new Error(`not a directory: ${path}`);
  }
  return resolved;
}

export interface PanOptions {
  config: Config;
  /** how a session reaches pan's MCP bridge; null disables it */
  bridge?: ((token: string) => McpBridge) | null;
  drivers?: Record<ProviderId, Driver>;
  amphetamine?: AwakeOps;
  /** answers `classify` and picks curate's categories; TypeSafe's when `TYPESAFE_API_KEY` is set, unless given */
  classifier?: Classifier | null;
  /** answers `webSearch` and `webReader`; Exa/Z.AI MCP clients by default */
  web?: WebService;
  /** configured upstream MCP server relays; built from `config.mcpServers` by default */
  mcpRelays?: McpRelayService;
}

export type OnOpening = (token: string, cwd: string) => void;

interface WorkerSlots {
  rootId: string;
  count: number;
  worktree: WorktreeMode;
}

interface OpenSpec extends Omit<OpenOptions, "bridge" | "appMcp"> {
  blind?: boolean;
  app?: AppBinding;
  onOpening?: OnOpening | undefined;
  slots?: WorkerSlots | undefined;
  groupId: string | null;
  parentId: string | null;
  orchestrator?: boolean;
  policy?: OrchestratorPolicy;
  /** what the native listing showed of a resumed session */
  known?: Known;
  /** an ephemeral session the provider saves anyway, so `keep` can list it */
  kept?: boolean;
  /** holds sends/commands until a migrated worker's handoff prompt has started */
  migrating?: Promise<unknown>;
}

function classifierOf({ classifier, config }: PanOptions) {
  return classifier === undefined ? envClassifier(config.classifierModel) : classifier;
}

interface MigrationGate {
  ready: Promise<unknown>;
  settle: (error?: unknown) => void;
}

function migrationGate(): MigrationGate {
  let settle!: (error?: unknown) => void;
  const ready = new Promise<unknown>((resolve) => {
    settle = resolve;
  });
  return { ready, settle };
}

interface MigratedWorker {
  old: LiveSession;
  next: LiveSession;
  prompt: string;
  gate: MigrationGate;
}

interface WorkerMigrationPlan {
  oldRootId: string;
  newRootId: string;
  target: Profile;
  permissions: PermissionMode | undefined;
}

function checkHandoffWorkers(workers: HandoffRequest["workers"]) {
  if (workers !== undefined && !isHandoffWorkers(workers)) {
    throw new Error(
      `unknown handoff workers mode "${String(workers)}" (${HANDOFF_WORKERS.join(", ")})`,
    );
  }
}

function asSignal(value: unknown) {
  return value instanceof AbortSignal ? value : undefined;
}

function removeMcpServer(next: Record<string, McpRelayConfig>, name: string) {
  const builtin = DEFAULT_MCP_SERVERS[name];
  if (builtin) {
    next[name] = builtin;
  } else {
    Reflect.deleteProperty(next, name);
  }
}

function patchedMcpServers(
  current: Record<string, McpRelayConfig>,
  patch: McpServersPatch,
): Record<string, McpRelayConfig> {
  const next: Record<string, McpRelayConfig> = { ...current };
  for (const [name, entry] of Object.entries(patch)) {
    if (entry === null) {
      removeMcpServer(next, name);
    } else {
      next[name] = unmaskRelay(entry, current[name]);
    }
  }
  return next;
}

const BUILTIN_ORDER = Object.keys(DEFAULT_MCP_SERVERS);

function mcpServerStatuses(
  servers: Record<string, McpRelayConfig>,
  relays: McpRelayService,
): McpServerStatus[] {
  const masked = maskedMcpServers(servers);
  const customNames = Object.keys(servers)
    .filter((name) => !Object.hasOwn(DEFAULT_MCP_SERVERS, name))
    .toSorted();
  const names = [...BUILTIN_ORDER.filter((name) => Object.hasOwn(servers, name)), ...customNames];
  return names.flatMap((name) => {
    const config = masked[name];
    const actual = servers[name];
    if (!config || !actual) {
      return [];
    }
    const builtin = DEFAULT_MCP_SERVERS[name];
    const custom = !builtin || JSON.stringify(actual) !== JSON.stringify(builtin);
    const oauth = relays.oauthStatus(name);
    return [
      {
        name,
        config,
        builtin: Boolean(builtin),
        custom,
        missingEnv: relays.missingEnv(name) ?? [],
        ...(oauth && { oauth }),
      },
    ];
  });
}

function driversOf({ drivers, config }: PanOptions): Record<ProviderId, Driver> {
  if (drivers) {
    return drivers;
  }
  const defaultAgy =
    config.profiles.find((p) => p.id === "agy") ??
    config.profiles.find((p) => p.provider === "agy");
  return {
    claude: claudeDriver(claudeDirs(config.profiles)),
    codex: codexDriver({ profiles: config.profiles.filter((p) => p.provider === "codex") }),
    agy: agyDriver(defaultAgy ? { profile: defaultAgy } : {}),
  };
}

/** What curate's category pick judges: the session, the categories it may join, and the handyman's new category. */
interface CategoryPick {
  session: SessionInfo;
  items: Item[];
  plan: CategoryPlan | null;
  proposed: string | null;
}

/** Who answers an ask, where, and whether its session is saved for `keep`. */
interface AskSpec {
  profileId: string;
  cwd: string;
  keep: boolean;
  systemPrompt?: string;
  /** handyman runs need no tools, so they stay read-only */
  readOnly?: boolean;
  model?: string;
  effort?: string;
}

type Known = Pick<
  SessionInfo,
  "title" | "name" | "lastMessage" | "model" | "effort" | "context" | "archived"
>;

const UNKNOWN: Known = {
  title: "",
  name: null,
  lastMessage: "",
  model: null,
  effort: null,
  context: null,
  archived: false,
};

const CURATE_CONCURRENCY = 4;

function collectDescendants(roots: string[], sessions: SessionInfo[]) {
  const children = Map.groupBy(sessions, (s) => s.parentId ?? "");
  const seen = new Set<string>();
  const queue = [...roots];
  while (queue.length > 0) {
    const id = queue.shift();
    if (id && !seen.has(id)) {
      seen.add(id);
      const next = (children.get(id) ?? []).filter((c) => !seen.has(c.id));
      queue.push(...next.map((c) => c.id));
    }
  }
  return [...seen];
}

const CATEGORY_LINE = /^category:\s*(?<name>.*)$/iu;

function unquoted(text: string) {
  return text.replace(/^["'`*_]+|["'`*_.]+$/gu, "").trim();
}

/**
 * The reply's first line is the name. Asked for a category (`categorized`), its last `category:` line (markdown and
 * quotes aside) names it and no `category:` line is the name.
 */
function parseCurated(raw: string, categorized: boolean) {
  const lines = raw
    .split("\n")
    .map((l) => unquoted(l.trim()))
    .filter(Boolean);
  if (!categorized) {
    return { name: lines[0] ?? "", category: null };
  }
  const category = lines.map((l) => CATEGORY_LINE.exec(l)?.groups?.["name"]).findLast(Boolean);
  const name = lines.find((l) => !CATEGORY_LINE.test(l)) ?? "";
  return { name, category: category ? unquoted(category) || null : null };
}

/** Names that mean no category rather than a new one. */
const NOT_CATEGORIES = [NO_CATEGORY, "none"];

/** The handyman's new category, unless it names an existing one or none. */
function newCategory(proposed: string | null, categories: string[]) {
  const taken = new Set([...categories, ...NOT_CATEGORIES].map((c) => c.toLowerCase()));
  return proposed && !taken.has(proposed.toLowerCase()) ? proposed : null;
}

function inputOf({ text, images }: Input): Input {
  return { text, ...(images ? { images } : {}) };
}

interface WorktreeSource extends Pick<WorktreeSpec, "cwd" | "permissions" | "pinned"> {
  /** starts the worktrees on it, whatever `cwd` has checked out */
  pull?: PullRequestHead | undefined;
}

/** Someone else's branch never runs in the user's own folder. */
function checkPullStart({ pr, worktree, appMcp }: StartRequest) {
  if (pr && (worktree === "none" || appMcp)) {
    throw new Error("a session on a pull request needs a worktree");
  }
}

/** A `WorktreeSpec` for every profile of one `start`: each new branch joins `reserved`. */
interface WorktreeBatch extends Omit<WorktreeSpec, "label" | "reserved"> {
  reserved: Set<string>;
}

async function addWorktree(batch: WorktreeBatch, profile: Profile) {
  const added = await createWorktree({
    ...batch,
    label: batch.pinned ? crypto.randomUUID().slice(0, 12) : profile.id,
  });
  if (!added && batch.pinned) {
    throw new Error("arena checkout failed");
  }
  if (added) {
    batch.reserved.add(added.tree.branch);
  }
  return added;
}

/** One worktree per profile, in order; when one fails, those made before it go too. */
async function createWorktrees(batch: WorktreeBatch, profiles: Profile[]) {
  const added: (Checkout | null)[] = [];
  try {
    for (const profile of profiles) {
      added.push(await addWorktree(batch, profile));
    }
  } catch (error) {
    const unapproved = added.length > 0 && error instanceof BootstrapRequiredError;
    const cause = unapproved ? new Error(error.message, { cause: error }) : error;
    await rollbackCheckouts(
      added.filter((checkout) => checkout !== null),
      cause,
    );
  }
  return added;
}

/** A failed close still ends pan's hold on the session; the failure becomes its exit error. */
async function closeQuietly(handle: Handle | null) {
  try {
    await handle?.close();
    return null;
  } catch (error) {
    return errorText(error);
  }
}

/** Rejects with the signal's reason once it aborts; never settles without a signal. */
async function abortOf(signal: AbortSignal | undefined): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    const stop = () => {
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", stop, { once: true });
    if (signal?.aborted) {
      stop();
    }
  });
}

function closeQueues(sessions: Iterable<LiveSession>) {
  for (const live of sessions) {
    live.followups.close();
  }
}

async function interruptOne(live: LiveSession) {
  const { handle } = live;
  if (!handle || live.preparing) {
    return;
  }
  live.app?.interrupt();
  try {
    await raceTimeout(
      handle.interrupt(),
      INTERRUPT_TIMEOUT_MS,
      `interrupt timed out after ${INTERRUPT_TIMEOUT_MS / 1000}s; press R (or run \`pan release\`) to reset the session`,
    );
  } catch (error) {
    throw live.app ? new Error("app MCP interrupt failed") : error;
  }
}

/** Sends the prompt and waits for the turn it starts; resolves to that turn's error. */
async function replyOf(live: LiveSession, input: Input) {
  const done = live.nextTurnEnd();
  await live.start(input);
  return done;
}

/** The reply to `input`; a failed turn's error follows what was said. */
async function answerOf(live: LiveSession, input: Input, signal?: AbortSignal) {
  const error = await Promise.race([replyOf(live, input), abortOf(signal)]);
  const text = live.lastReply();
  return { ok: !error, text: error ? `${text}\n\n[error: ${error}]`.trim() : text };
}

async function runAgyImg(live: LiveSession, spec: AgyImageTarget, text: string) {
  const startedAt = Date.now();
  const reply = await answerOf(live, { text }, AbortSignal.timeout(IMG_TIMEOUT_MS));
  if (!reply.ok) {
    return { model: spec.model, path: null, error: reply.text || "agy image turn failed" };
  }
  const outputs = live
    .timeline()
    .flatMap((i) => (i.kind === "tool" && i.action === "delegate" ? [i.output] : []));
  return collectAgyImage([reply.text, ...outputs], { ...spec, startedAt });
}

/** A kept ask's session id, failed asks' too, so it can still be kept or discarded. */
function keptId(spec: AskSpec, live: LiveSession | null) {
  return spec.keep && live ? { id: live.info.id } : {};
}

/** A provider CLI that is missing or fails lists (or replays) nothing rather than failing the caller. */
async function orEmpty<T>(load: () => Promise<T[]>): Promise<T[]> {
  try {
    return await load();
  } catch {
    return [];
  }
}

function splitId(id: string) {
  const at = id.indexOf(":");
  if (at === -1) {
    throw new Error(`bad session id ${id}`);
  }
  const provider = id.slice(0, at);
  if (!isProvider(provider)) {
    throw new Error(`bad session id ${id}`);
  }
  return { provider, nativeId: id.slice(at + 1) };
}

function matchesSearch(info: SessionInfo, raw: string | undefined) {
  const search = raw?.trim();
  if (!search) {
    return true;
  }
  const text = [info.name, info.title, info.cwd, info.profile].join(" ");
  return matchesPrefix(info, search) || text.toLowerCase().includes(search.toLowerCase());
}

function matches(info: SessionInfo, query: SessionQuery) {
  if (info.ephemeral) {
    return false;
  }
  if (query.provider && info.provider !== query.provider) {
    return false;
  }
  if (query.cwd && info.cwd !== query.cwd) {
    return false;
  }
  return matchesSearch(info, query.search);
}

type MetaFields = Pick<
  SessionMeta,
  "profile" | "groupId" | "parentId" | "ephemeral" | "permissions" | "orchestrator" | "policy"
>;

function allowedProfilesField(
  orchestrator: boolean | undefined,
  policy?: OrchestratorPolicy | null,
) {
  return orchestrator ? { allowedProfiles: policy?.allowedProfiles ?? null } : {};
}

function hasSessionSettings(settings: SessionSettings) {
  return Boolean(settings.model || settings.effort || settings.permissions);
}

function openStore(home: string, onLeaseLost: (id: string) => void) {
  const store = new Store(home, onLeaseLost);
  store.sweep();
  sweepStaleMcpConfigs(home);
  return store;
}

function appOpenFields(app: AppBinding | undefined) {
  return {
    ...(app ? { appMcp: app.endpoint } : {}),
    ...(app?.owner ? { appSignal: app.owner.signal } : {}),
  };
}

interface ListedSession extends NativeSession {
  profile?: string;
}

function metaOrDefault(profile: string, meta: MetaFields | undefined): MetaFields {
  return (
    meta ?? {
      profile,
      groupId: null,
      parentId: null,
      ephemeral: false,
      permissions: null,
      orchestrator: false,
    }
  );
}

/** What pan saw of sessions it ran or read, and the context window each model reported. */
interface Memory {
  seen: Map<string, Seen>;
  names: Map<string, string>;
  archived: Set<string>;
  windows: Map<string, number>;
}

/**
 * The listing's token count is the fresher; the window, which a claude transcript doesn't record, comes from what
 * pan saw of the session's model, else of the session.
 */
function knownContext(session: NativeSession, seen: Seen | undefined, memory: Memory) {
  const context = session.context ?? seen?.context ?? null;
  return (
    context && {
      ...context,
      windowTokens: context.windowTokens ?? knownWindow(session, seen, memory),
    }
  );
}

function knownWindow(session: NativeSession, seen: Seen | undefined, memory: Memory) {
  const modelWindow = session.model ? memory.windows.get(session.model) : undefined;
  return modelWindow ?? seen?.context?.windowTokens ?? null;
}

function knownModel(session: NativeSession, seen: Seen | undefined) {
  return {
    model: session.model ?? seen?.model ?? null,
    effort: session.effort ?? seen?.effort ?? null,
  };
}

function nativeLastMessage(session: NativeSession, meta: MetaFields, seen: Seen | undefined) {
  const native =
    meta.orchestrator && session.lastMessage.startsWith("<orchestrator>")
      ? ""
      : session.lastMessage;
  return native || (seen?.lastMessage ?? "");
}

function nativeInfo(
  provider: ProviderId,
  session: ListedSession,
  found: MetaFields | undefined,
  memory: Memory,
): SessionInfo {
  const meta = metaOrDefault(session.profile ?? provider, found);
  const id = `${provider}:${session.nativeId}`;
  const seen = memory.seen.get(id);
  return {
    id,
    provider,
    profile: meta.profile,
    nativeId: session.nativeId,
    title: stripBridgePreview(session.title),
    name: memory.names.get(id) ?? null,
    lastMessage: nativeLastMessage(session, meta, seen),
    cwd: session.cwd,
    updatedAt: session.updatedAt,
    state: "idle",
    attached: false,
    busyElsewhere: session.busyElsewhere,
    groupId: meta.groupId,
    parentId: meta.parentId ?? (session.parent ? `${provider}:${session.parent}` : null),
    ...knownModel(session, seen),
    context: knownContext(session, seen, memory),
    permissions: meta.permissions,
    ephemeral: meta.ephemeral,
    transcriptOnly: session.parent !== undefined,
    orchestrator: meta.orchestrator,
    ...allowedProfilesField(meta.orchestrator, meta.policy),
    archived: memory.archived.has(id),
    status: "",
  };
}

function writable(info: SessionInfo) {
  if (info.transcriptOnly) {
    throw new Error(`${info.id} is a sub-agent's transcript; it takes no messages`);
  }
  return info;
}

function newGroup(req: StartRequest): Group {
  return {
    id: crypto.randomUUID(),
    title: req.title ?? clip(req.text, 60),
    createdAt: Date.now(),
    sessionIds: [],
  };
}

function storedCwd(spec: OpenSpec) {
  return spec.blind || spec.profile.provider === "codex" ? spec.cwd : null;
}

function placeholder(spec: OpenSpec): SessionInfo {
  const known = spec.known ?? UNKNOWN;
  return {
    id: "",
    provider: spec.profile.provider,
    profile: spec.profile.id,
    nativeId: spec.resume ?? "",
    title: known.title,
    name: known.name,
    lastMessage: known.lastMessage,
    cwd: spec.cwd,
    updatedAt: Date.now(),
    state: "starting",
    attached: true,
    busyElsewhere: false,
    groupId: spec.groupId,
    parentId: spec.parentId,
    model: spec.model ?? spec.profile.model ?? known.model,
    effort: known.effort,
    context: known.context,
    permissions: spec.readOnly ? null : spec.permissions,
    ephemeral: spec.ephemeral,
    transcriptOnly: false,
    orchestrator: Boolean(spec.orchestrator),
    ...allowedProfilesField(spec.orchestrator, spec.policy),
    archived: known.archived,
    status: "",
  };
}

interface ActiveWait {
  ids: Set<string>;
  controller: AbortController;
}

/** What a settled worker event contributes to an orchestrator notification, or null if not a settlement. */
function settledEntry(live: LiveSession, event: PanEvent): WaitEntry | null {
  if (event.type === "turn" && event.phase === "ended") {
    return { ...liveEntry(live), state: event.error ? "error" : "idle", chain: live.chain() };
  }
  if (event.type === "prompt") {
    return { ...liveEntry(live), state: "waiting" };
  }
  if (event.type === "session" && !event.session.attached) {
    return liveEntry(live);
  }
  return null;
}

/** The folder `path` leads to now; a missing one stays as given for the caller's own error. */
function realFolder(path: string) {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

/** One restore of a worktree path, shared by every session opening in it until the last is adopted. */
interface Restore {
  users: number;
  tree: Promise<Worktree>;
}

interface NativeLoad {
  at: number;
  mode: NativeListMode;
  pending: boolean;
  list: Promise<NativeSession[]>;
}

/** A listing with fallback also answers a store-only request, never the reverse. */
function canReuse(load: NativeLoad, mode: NativeListMode) {
  const fresh = load.pending || Date.now() - load.at <= LIST_TTL_MS;
  return fresh && (load.mode === mode || load.mode === "withFallback");
}

/** A folder that sessions are being opened from: a nested worktree's setup and rollback run Git in it. */
interface OpeningSource {
  cwd: string;
}

interface StartPlan {
  groupId: string | null;
  worktreeMode: WorktreeMode;
  /** the real folder behind the request's `cwd` */
  source: string;
}

interface ActiveShell {
  cwd: string;
  cancel: () => void;
  done: Promise<unknown>;
}

function inProcessLatency() {
  return null;
}

/** The core service. Every UI talks to this, in-process or through the server. */
export class Pan implements PanClient, PeerParents {
  readonly config: Config;
  private readonly store: Store;
  private readonly runs: Arenas;
  private arenaCleanup?: Promise<void>;
  private arenaStartup?: Promise<void>;
  private readonly drivers: Record<ProviderId, ProfileDriver>;
  private readonly live = new Map<string, LiveSession>();
  private readonly opening = new Map<string, Promise<LiveSession>>();
  private readonly pendingOpens = new Set<Promise<unknown>>();
  private readonly releasing = new Set<string>();
  private readonly handingOff = new Map<string, number>();
  private readonly migrating = new Map<string, Promise<unknown>>();
  private readonly closing = new Map<string, Promise<void>>();
  private readonly byToken = new Map<string, LiveSession>();
  /** per orchestrator root: effective spawn policy (falls back to config on resume) */
  private readonly policies = new Map<string, OrchestratorPolicy>();
  /** per orchestrator root: worker slots reserved synchronously while `openAll` runs */
  private readonly pendingChildren = new Map<string, WorkerSlots>();
  /** serializes `git worktree add` across concurrent `start` calls */
  private worktreeLock: Promise<void> = Promise.resolve();
  /** last snapshot captured before a live session detached, for `wait` */
  private readonly exited = new Map<string, WaitEntry>();
  /** per session id: the queued messages lost each time its process died */
  private readonly unsent = new Map<string, NoticeItem[]>();
  /** per source session id: the consults its running turn waits on (`withTurn`) */
  private readonly turnConsults = new Map<string, Set<AbortController>>();
  /** per calling session id: in-flight `wait_sessions` calls (woken by `send`, suppress push dupes) */
  private readonly activeWaits = new Map<string, Set<ActiveWait>>();
  /** sockets of connected clients that can show a review */
  readonly desktops = new Set<object>();
  private readonly reviews = new BootstrapReviews();
  /** by worktree path */
  private readonly restoring = new Map<string, Restore>();
  private readonly notifier: WorkerNotifier;
  private readonly pullRequestCache: PullRequestCache;
  private readonly github = new AccountBoard((event) => this.emit(event));
  private readonly pullRequestWriter = new PullRequestWriter(this.github);
  private readonly pusher = new Pusher(this.github);
  private readonly newsBoard = new NewsBoard(() => this.store);
  private readonly peerWork: PeerWork[] = [];
  private readonly listeners = new Set<Listener>();
  private readonly shells = new Map<string, ActiveShell>();
  private readonly sources = new Set<OpeningSource>();
  private readonly board: UsageBoard;
  private readonly modelCatalog: ModelCatalog;
  private readonly shutdown = new AbortController();
  private readonly updatingProviders = new Map<ProviderId, Promise<ProviderStatus>>();
  private readonly awake: Amphetamine;
  private readonly bridge: ((token: string) => McpBridge) | null;
  private readonly classifier: Classifier | null;
  private readonly web: WebService;
  private readonly relays: McpRelayService;
  private readonly nativeLoads = new Map<ProviderId, NativeLoad>();
  private disposed = false;

  // oxlint-disable-next-line max-statements -- one for each part of the core
  constructor(options: PanOptions) {
    this.config = options.config;
    this.store = openStore(options.config.home, (id) => this.onLeaseLost(id));
    this.drivers = driversOf(options);
    this.board = new UsageBoard(options.config.profiles, this.drivers);
    this.modelCatalog = new ModelCatalog(options.config.home);
    this.pullRequestCache = new PullRequestCache(options.config.home);
    this.awake = new Amphetamine(
      (state) => this.emit({ type: "amphetamine", state }),
      options.amphetamine,
    );
    this.bridge = options.config.bridge ? (options.bridge ?? null) : null;
    this.classifier = classifierOf(options);
    this.relays =
      options.mcpRelays ??
      createMcpRelays(options.config.mcpServers, {
        home: options.config.home,
        hidden: WEB_RELAY_SERVERS,
      });
    this.web = options.web ?? createWebService(this.relays);
    this.notifier = new WorkerNotifier({
      delivered: (from, to) => this.hop("update", from, to),
      liveOf: (id) => this.live.get(id),
      peerNews: (id) => this.peerWork.flatMap((work) => work.news(id)),
      peerTold: (entries) => {
        for (const work of this.peerWork) {
          work.told(entries);
        }
      },
      isClosing: (id) => this.closing.has(id),
      isPaused: (id) => (this.handingOff.get(id) ?? 0) > 0,
      isWaitedBy: (rootId, workerId) => this.isWaitedBy(rootId, workerId),
      disposed: () => this.disposed,
    });
    this.runs = this.initArenas();
  }

  subscribe(listener: Listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private async allSessionInfos(provider?: ProviderId, mode?: NativeListMode) {
    await this.arenaStartup;
    const native = await this.nativeSessions(provider, mode);
    const merged = new Map(native.map((s) => [s.id, s]));
    for (const live of this.live.values()) {
      const title = live.info.title || (merged.get(live.info.id)?.title ?? "");
      merged.set(live.info.id, { ...live.info, title });
    }
    return [...merged.values()]
      .filter((s) => this.runs.visible(s))
      .toSorted((a, b) => b.updatedAt - a.updatedAt);
  }

  async sessions(query: SessionQuery = {}) {
    const all = await this.allSessionInfos(query.provider);
    const limit = query.limit ?? DEFAULT_LIMIT;
    return all
      .filter((s) => matches(s, query))
      .filter((s) => query.archived === undefined || s.archived === query.archived)
      .filter((s, i) => i < limit || s.id === query.keep);
  }

  async searchTranscripts(query: TranscriptQuery) {
    const all = await this.allSessionInfos(query.provider, "storeOnly");
    const sessions = all.filter((session) => matches(session, query));
    return searchTranscripts(
      {
        sessions,
        liveItems: (id) => this.live.get(id)?.timeline(),
        saved: async (from, search) => orEmpty(async () => this.drivers[from].search(search)),
      },
      query,
    );
  }

  async detail(id: string, owner?: AbortSignal): Promise<SessionDetail> {
    const resolved = this.resolveId(id);
    const opening = this.opening.get(resolved);
    if (opening) {
      await Promise.allSettled([opening]);
    }
    const live = this.live.get(resolved);
    if (live) {
      return this.liveDetail(live, owner);
    }
    const session = await this.findInfo(resolved);
    const items = await this.historyOf(session);
    this.store.putSeen(session.id, { lastMessage: latestMessage(items), context: null });
    const models = this.modelCatalog.get(session.profile);
    return { session, items, prompts: [], commands: [], models };
  }

  private async historyOf(session: SessionInfo) {
    const profile = this.config.profiles.find((p) => p.id === session.profile);
    const raw = await this.drivers[session.provider].history(
      session.nativeId,
      session.cwd,
      profile,
    );
    const id = `${session.provider}:${session.nativeId}`;
    const plan = session.provider === "codex" ? this.store.plan(id) : null;
    const clean = (plan ? applyPlan(raw, plan) : raw).map(stripBridgeNoteItem);
    const items = session.orchestrator ? stripOrchestratorItem(clean) : clean;
    return withNotices(items, this.unsent.get(id) ?? []);
  }

  private liveDetail(live: LiveSession, owner?: AbortSignal): SessionDetail {
    live.app?.checkOwner(owner);
    const offered = live.offeredModels();
    const models = offered.length > 0 ? offered : this.modelCatalog.get(live.info.profile);
    return {
      session: live.info,
      items: live.timeline(),
      followups: live.followups.snapshot(),
      prompts: live.pending(),
      commands: live.commands(),
      models,
    };
  }

  private initArenas() {
    const runs = new Arenas(this.store, async (entry, winner) =>
      this.finishContestant(entry, winner),
    );
    this.arenaStartup = this.syncArenas(runs);
    return runs;
  }

  private async syncArenas(runs: Arenas) {
    if (!this.config.experimental.arena && runs.hasWork()) {
      this.arenaCleanup = this.trackOpen(this.disableArenas(runs));
    }
    await this.arenaCleanup;
  }

  private requireArena() {
    this.refuseDisposed();
    if (!this.config.experimental.arena) {
      throw new Error("arena disabled");
    }
  }

  async arenas(callerId?: string) {
    this.requireArena();
    return Promise.resolve(this.runs.list(callerId && this.resolveId(callerId)));
  }

  async arena(req: ArenaRequest) {
    this.requireArena();
    if (req.action === "start") {
      try {
        return await this.trackOpen(this.runs.track(this.startArena(req)));
      } catch (error) {
        throw arenaFailure(error);
      }
    }
    const caller = req.callerId && this.resolveId(req.callerId);
    const result = await this.trackOpen(this.runs.decide(req, caller));
    if (req.action !== "read") {
      await this.publishContestants(result.entries.map((e) => e.identity?.sessionId));
    }
    return result;
  }

  private async disableArenas(runs: Arenas) {
    await this.publishContestants(await runs.disable());
  }

  private async publishContestants(ids: (string | null | undefined)[]) {
    this.invalidateListCache();
    await Promise.allSettled(ids.map(async (id) => this.publishContestant(id)));
  }

  private async publishContestant(id: string | null | undefined) {
    if (id) {
      this.emit({ type: "session", session: await this.findInfo(id) });
    }
  }

  private async finishContestant({ identity, tree }: Contestant, winner: boolean) {
    const id = identity.sessionId;
    const live = id && this.live.get(id);
    if (live && !winner && live.isInFlight()) {
      live.requestInterrupt();
      await Promise.allSettled([interruptOne(live)]);
    }
    if (live) {
      await this.releaseLive(live);
    }
    if (winner) {
      return;
    }
    await this.cleanContestant(tree, id);
  }

  private async cleanContestant(tree: Worktree, id: string | null) {
    const parent = id ? this.store.meta(id)?.parentId : null;
    const root = orchestratorRoot(parent ?? null, this.live, this.store);
    if (!(await this.cleanTree(tree, Boolean(root)))) {
      throw new Error("worktree removal refused");
    }
  }

  private async startArena(req: ArenaStart) {
    const { start, pinned } = await planArena(req);
    const profiles = start.agents.map((agent) => this.profile(agent.profile));
    const lineage = this.lineage(start);
    const root = orchestratorRoot(lineage.parentId, this.live, this.store);
    return this.withSource(req.cwd, async (cwd) => {
      const slots = root ? this.reserveSlots(root, profiles) : undefined;
      const spec = {
        ...lineage,
        cwd,
        slots,
        blind: true,
        resume: null,
        model: null,
        ephemeral: false,
        readOnly: false,
        groupId: null,
      };
      const source = { cwd, permissions: lineage.permissions, pinned };
      const checkouts = await this.openWorktrees(source, profiles, "worktree", slots);
      return this.runs.launch(
        { ...req, agents: start.agents, owner: lineage.parentId },
        {
          checkouts,
          open: async (checkout, agent) => {
            const profile = this.profile(agent.profile);
            const live = await this.openReserved({ ...spec, profile }, checkout);
            const sent = await this.sendFirst([live], { ...start, agents: [agent] });
            return sent.started.length === 1;
          },
        },
      );
    });
  }

  async start(
    request: StartRequest,
    onOpening?: OnOpening,
    owner?: AppOwner,
  ): Promise<StartResult> {
    this.refuseDisposed();
    checkPullStart(request);
    const req = { ...request, agents: expandAgents(request.agents) };
    if (req.appMcp !== undefined || req.systemPrompt !== undefined) {
      return this.trackOpen(this.startApp(req, new AppBinding(req, owner)));
    }
    const profiles = req.agents.map((a) => this.profile(a.profile));
    const { parentId } = this.lineage(req);
    const rootId = orchestratorRoot(parentId, this.live, this.store);
    const slots = rootId ? this.reserveSlots(rootId, profiles) : undefined;
    return this.trackOpen(this.startSessions(req, profiles, slots, onOpening));
  }

  private async startApp(req: StartRequest, app: AppBinding): Promise<StartResult> {
    const profile = this.profile(req.agents[0]?.profile ?? "");
    await app.probe();
    try {
      const live = await this.open({
        app,
        profile,
        cwd: req.cwd,
        resume: null,
        model: null,
        permissions: "ask",
        ephemeral: true,
        readOnly: true,
        groupId: null,
        parentId: null,
        ...(req.systemPrompt ? { systemPrompt: req.systemPrompt } : {}),
      });
      return await this.finishStart(req, null, [live], []);
    } catch {
      app.close();
      return {
        group: null,
        sessions: [],
        errors: [`${profile.id}: app MCP provider attachment failed`],
      };
    }
  }

  private async startSessions(
    req: StartRequest,
    profiles: Profile[],
    slots: WorkerSlots | undefined,
    onOpening?: OnOpening,
  ) {
    const usual = req.readOnly ? "none" : (slots?.worktree ?? this.config.worktree);
    const worktreeMode = req.pr ? "worktree" : (req.worktree ?? usual);
    const group = profiles.length > 1 ? newGroup(req) : null;
    const { lives, errors } = await this.withSource(req.cwd, async (source) =>
      this.openAll(
        req,
        profiles,
        { groupId: group?.id ?? null, worktreeMode, source },
        slots,
        onOpening,
      ),
    );
    return this.finishStart(req, group, lives, errors);
  }

  private async finishStart(
    req: StartRequest,
    group: Group | null,
    lives: LiveSession[],
    errors: string[],
  ): Promise<StartResult> {
    const first = await this.sendFirst(lives, req);
    const saved = group ? { ...group, sessionIds: first.started.map((l) => l.info.id) } : null;
    if (saved) {
      this.saveGroup(saved);
    }
    return {
      group: saved,
      sessions: first.started.map((l) => l.info),
      errors: [...errors, ...first.errors],
    };
  }

  async orchestrate(req: OrchestrateRequest, onOpening?: OnOpening): Promise<SessionInfo> {
    if (!this.bridge) {
      throw new Error("panchestrator requires bridge: true");
    }
    const spec = resolveOrchestrate(this.config, req, (id) => this.profile(id));
    const live = await this.open({
      onOpening,
      profile: spec.profile,
      cwd: req.cwd,
      resume: null,
      permissions: spec.permissions,
      model: spec.model,
      ephemeral: false,
      readOnly: false,
      groupId: null,
      parentId: null,
      orchestrator: true,
      policy: spec.policy,
    });
    return this.launchOrchestrator(live, req, spec);
  }

  async wait(req: WaitRequest, signal?: AbortSignal) {
    return waitForSessions(req, this.waitHost(), signal);
  }

  async send(req: SendRequest, owner?: AbortSignal) {
    const input = inputOf(req);
    const callerId = req.callerId ? this.resolveId(req.callerId) : null;
    const results = await Promise.allSettled(
      req.ids.map(async (id) => {
        const live = await this.ensureLive(id, owner);
        if (this.migrating.has(live.info.id)) {
          await this.waitMigrating(live.info.id);
        }
        const steer = req.delivery === "steer" && live.canSteer();
        if (req.delivery && !steer) {
          live.app?.checkText(input.text);
          await live.followups.submit(input, async (message, steered) =>
            this.deliver(live, message, callerId, req.agentOutput, steered),
          );
        } else {
          await this.deliver(live, input, callerId, req.agentOutput, steer);
        }
        this.wakeWaits(live.info.id);
      }),
    );
    const failed = results.flatMap((r, i) =>
      r.status === "rejected" ? [`${req.ids[i]}: ${errorText(r.reason)}`] : [],
    );
    if (failed.length > 0) {
      throw new Error(failed.join("\n"));
    }
  }

  async updateQueue(req: QueueUpdate, owner?: AbortSignal) {
    const live = this.requireLive(req.id, owner);
    if (req.action === "edit") {
      live.app?.checkText(req.text);
    }
    await live.followups.update(req);
  }

  private async deliver(
    live: LiveSession,
    input: Input,
    callerId: string | null,
    output: AgentOutput | undefined,
    steer = false,
  ) {
    if (live.app) {
      await this.checkFollowup(live, live.app, input);
    }
    if (this.migrating.has(live.info.id)) {
      await this.waitMigrating(live.info.id);
    }
    await live.whenCompacted();
    this.markSender(live, callerId);
    await live.send(input, steer, output);
    this.hop(steer ? "steer" : "send", callerId, live.info.id);
  }

  private async checkFollowup(live: LiveSession, app: AppBinding, input: Input) {
    app.checkText(input.text);
    try {
      await app.probe();
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") {
        throw new Error("app MCP turn interrupted", { cause: error });
      }
      await this.releaseLive(live);
      throw error;
    }
  }

  async interrupt(id: string, options?: InterruptOptions, owner?: AbortSignal) {
    const live = this.requireLive(id, owner);
    live.requestInterrupt();
    this.cancelTurn(live.info.id);
    const descendants =
      live.info.orchestrator && options?.cascade ? this.interruptibleDescendants(live.info.id) : [];
    for (const child of descendants) {
      child.requestInterrupt();
      this.cancelTurn(child.info.id);
    }
    try {
      await interruptOne(live);
    } finally {
      if (descendants.length > 0) {
        await Promise.allSettled(descendants.map(async (child) => interruptOne(child)));
      }
    }
  }

  private interruptibleDescendants(rootId: string) {
    return attachedDescendants(rootId, this.live, this.store).filter(
      (child) => child.isInFlight() || child.info.state === "waiting",
    );
  }

  private async updateAllowedProfiles(resolved: string, allowedProfiles: string[]) {
    const live = this.live.get(resolved);
    const meta = this.store.meta(resolved);
    if (!live?.info.orchestrator && !meta?.orchestrator) {
      throw new Error(`session ${resolved} is not an orchestrator`);
    }
    const validated = validateAllowed(allowedProfiles, this.config.profiles);
    const next = { ...this.policyOf(resolved), allowedProfiles: validated };
    this.policies.set(resolved, next);
    this.store.setPolicy(resolved, next);
    if (live) {
      live.setAllowedProfiles(validated);
    } else {
      this.emit({ type: "session", session: await this.findInfo(resolved) });
    }
  }

  /** A changed permission mode is stored too, so a later resume keeps it. */
  async configure({ id, allowedProfiles, ...settings }: ConfigureRequest) {
    const resolved = this.resolveId(id);
    if (settings.permissions && this.store.meta(resolved)?.readOnly) {
      throw new Error(`cannot change permissions of read-only session ${resolved}`);
    }
    if (allowedProfiles !== undefined) {
      await this.updateAllowedProfiles(resolved, allowedProfiles);
    }
    if (!hasSessionSettings(settings)) {
      return;
    }
    const live = await this.ensureLive(resolved);
    await live.handle?.configure(settings);
    if (settings.permissions) {
      this.store.setPermissions(live.info.id, settings.permissions);
    }
  }

  /** Lists show the name instead of the session's title; an empty name clears it. */
  async rename(req: RenameRequest) {
    const id = this.resolveId(req.id);
    const name = req.name.trim();
    this.store.setName(id, name);
    const live = this.live.get(id);
    if (live) {
      live.rename(name || null);
    } else {
      this.emit({ type: "session", session: await this.findInfo(id) });
    }
  }

  /** Archive or unarchive sessions and all of their descendants. */
  async archive(req: ArchiveRequest) {
    const roots = req.ids.map((id) => this.resolveId(id));
    const all = await this.allSessionInfos();
    const byId = new Map(all.map((s) => [s.id, s]));
    const affected = collectDescendants(roots, all);
    await this.setArchived(affected, req.archived, byId);
    if (req.archived && this.config.worktreeCleanup.archive) {
      for (const root of roots) {
        await this.cleanArchived(collectDescendants([root], all));
      }
    }
    return affected;
  }

  /** Releases a session and its descendants, unless one of them is busy, then removes the clean worktrees nobody uses. */
  private async cleanArchived(ids: string[]) {
    const attached = ids.flatMap((id) => this.live.get(id) ?? []);
    if (!attached.some((live) => live.isBusy())) {
      for (const live of attached) {
        await this.releaseOne(live);
      }
    }
    for (const id of ids) {
      const tree = this.store.worktree(id);
      if (tree && !this.keepTree(tree)) {
        await this.cleanTree(tree, true);
      }
    }
  }

  private async setArchived(ids: string[], archived: boolean, byId: Map<string, SessionInfo>) {
    this.store.setArchived(ids, archived);
    for (const id of ids) {
      await this.emitArchived(id, archived, byId);
    }
    this.invalidateListCache();
  }

  private async emitArchived(id: string, archived: boolean, byId: Map<string, SessionInfo>) {
    const live = this.live.get(id);
    if (live) {
      live.setArchived(archived);
      return;
    }
    const info = byId.get(id) ?? (await this.findInfo(id));
    this.emit({ type: "session", session: { ...info, archived } });
  }

  async curate(req: CurateRequest): Promise<CurateResult> {
    const raw = req.filter.trim();
    if (!raw && !req.ids) {
      throw new Error("usage: curate <filter|all>");
    }
    const listed = await this.allSessionInfos();
    const all = listed.filter((s) => !s.ephemeral && !s.archived && !s.transcriptOnly);
    const matched = req.ids
      ? all.filter((s) => req.ids?.includes(s.id))
      : this.matchCurate(raw, all);
    const plan =
      this.classifier && req.categories ? categoryPlan(this.config, req.categories) : null;
    const skip = new Set(req.skipCategoryIds);
    const entries = await mapConcurrent(matched, CURATE_CONCURRENCY, async (s) =>
      this.curateOne(s, skip.has(s.id) ? null : plan),
    );
    return { entries };
  }

  async enhance(req: EnhanceRequest) {
    const draft = req.draft.trim();
    if (!draft) {
      return "";
    }
    return this.runHandyman(enhancePrompt(this.config.instructions, draft), req.cwd);
  }

  private matchCurate(raw: string, all: SessionInfo[]) {
    if (raw === "all") {
      return all;
    }
    const known = knownSources(
      all,
      this.config.profiles.map((p) => p.id),
    );
    const parsed = parseFilter(raw, known);
    const now = Date.now();
    const hits = all.filter((s) => sessionMatches(parsed, s, now));
    return parsed.limit === null ? hits : newestTrees(hits, parsed.limit);
  }

  private async curateOne(session: SessionInfo, plan: CategoryPlan | null): Promise<CurateEntry> {
    const failed = { id: session.id, name: null, category: null };
    try {
      const { items } = await this.detail(session.id);
      const categoryPrompt = plan?.prompt ?? null;
      const prompt = curatePrompt({
        session,
        items,
        instructions: this.config.instructions.curator,
        categoryPrompt,
      });
      const reply = await this.runHandyman(prompt, homedir());
      const { name, category: proposed } = parseCurated(reply, categoryPrompt !== null);
      if (!name) {
        return { ...failed, error: "empty name from handyman" };
      }
      await this.rename({ id: session.id, name });
      return await this.categorized({ session: { ...session, name }, items, plan, proposed });
    } catch (error) {
      return { ...failed, error: errorText(error) };
    }
  }

  /** A named session's entry: a failed category pick keeps the name and says why. */
  private async categorized(pick: CategoryPick): Promise<CurateEntry> {
    const entry = { id: pick.session.id, name: pick.session.name };
    try {
      return { ...entry, category: await this.pickCategory(pick), error: null };
    } catch (error) {
      return { ...entry, category: null, error: `category: ${errorText(error)}` };
    }
  }

  private async pickCategory({ session, items, plan, proposed }: CategoryPick) {
    if (!this.classifier || !plan?.names.length) {
      return newCategory(proposed, []);
    }
    const { answers } = await this.classifier.classify({
      state: curateState(session, items),
      questions: { category: plan.question },
    });
    const answer = answers["category"];
    if (answer?.type === "choice" && plan.names.includes(answer.choice)) {
      return answer.choice;
    }
    return plan.prompt === null ? "others" : newCategory(proposed, plan.names);
  }

  async classify(req: ClassifyRequest) {
    if (!this.classifier) {
      throw new Error("classify needs TYPESAFE_API_KEY");
    }
    if (req.state === undefined) {
      throw new Error("classify needs a state");
    }
    return this.classifier.classify({ ...req, questions: questionsOf(req.questions) });
  }

  async webSearch(req: WebSearchRequest, signal?: AbortSignal) {
    this.refuseDisposed();
    return this.web.search(req, this.config.web.provider, asSignal(signal));
  }

  async webReader(req: WebReaderRequest, signal?: AbortSignal) {
    this.refuseDisposed();
    return this.web.read(req, this.config.web.provider, asSignal(signal));
  }

  async mcpTools(signal?: AbortSignal) {
    this.refuseDisposed();
    return this.relays.listTools(asSignal(signal));
  }

  async mcpCall(req: McpRelayCallRequest, signal?: AbortSignal) {
    this.refuseDisposed();
    return this.relays.callTool(req, asSignal(signal));
  }

  async mcpServers(patch?: McpServersPatch) {
    this.refuseDisposed();
    if (patch && Object.keys(patch).length > 0) {
      const next = patchedMcpServers(this.config.mcpServers, patch);
      checkConfig({ mcpServers: next });
      const closing = this.relays.replace(next);
      this.config.mcpServers = next;
      await Promise.allSettled(closing);
    }
    return mcpServerStatuses(this.config.mcpServers, this.relays);
  }

  async mcpOAuth(input: McpOAuthRequest) {
    this.refuseDisposed();
    return await this.relays.authorize(input);
  }

  private async runHandyman(prompt: string, cwd: string) {
    const { profile, model, effort } = this.config.handyman;
    const spec: AskSpec = {
      profileId: profile,
      cwd,
      keep: false,
      readOnly: true,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
    };
    const result = await this.askOne(spec, { text: prompt });
    if (!result.ok) {
      throw new Error(result.text || "handyman request failed");
    }
    return result.text.trim();
  }

  async runCommand(req: CommandRequest) {
    const live = await this.ensureLive(req.id);
    if (this.migrating.has(live.info.id)) {
      await this.waitMigrating(live.info.id);
    }
    await live.whenCompacted();
    this.markSender(live, null);
    await live.runCommand(req.name, req.args ?? "");
  }

  async answer(req: AnswerRequest, owner?: AbortSignal) {
    const live = this.requireLive(req.sessionId, owner);
    live.app?.checkText(req.text ?? "");
    try {
      await live.answer(req);
    } catch (error) {
      throw live.app ? new Error("app MCP answer failed") : error;
    }
  }

  /** With `worktreeCleanup.release`, the session's worktree goes too unless it has changes. */
  async release(id: string, owner?: AbortSignal) {
    const live = this.requireLive(id, owner);
    await this.releaseTree(live);
    if (!live.info.ephemeral && !this.disposed) {
      await this.trackOpen(this.archiveReleased(live.info.id));
    }
  }

  private async releaseTree(live: LiveSession) {
    const { id: rootId, orchestrator } = live.info;
    if (orchestrator) {
      this.releasing.add(rootId);
      this.pendingChildren.delete(rootId);
      closeQueues(attachedDescendants(rootId, this.live, this.store));
    }
    try {
      this.cancelTurn(rootId);
      await this.releaseOne(live);
      if (orchestrator) {
        await this.releaseWorkers(rootId);
      }
    } finally {
      this.releasing.delete(rootId);
    }
  }

  /** What still runs, or was resumed meanwhile, stays listed with all below it. */
  private async archiveReleased(id: string) {
    const all = await this.allSessionInfos();
    const released = all.filter((s) => !this.live.has(s.id) && !this.opening.has(s.id));
    if (released.some((s) => s.id === id)) {
      const ids = collectDescendants([id], released);
      await this.setArchived(ids, true, new Map(all.map((s) => [s.id, s])));
    }
  }

  private async releaseWorkers(rootId: string) {
    const descendants = attachedDescendants(rootId, this.live, this.store);
    for (const child of descendants) {
      this.cancelTurn(child.info.id);
    }
    await Promise.allSettled(descendants.map(async (child) => this.releaseOne(child)));
  }

  private async releaseOne(live: LiveSession, forceClean = false) {
    const rootId = orchestratorRoot(live.info.parentId, this.live, this.store);
    this.clearUpdates(live);
    await this.releaseLive(live);
    const tree = this.store.worktree(live.info.id);
    if (tree && (forceClean || !this.keepTree(tree))) {
      await this.cleanTree(tree, forceClean || rootId !== null);
    }
  }

  private async cleanTree(tree: Worktree, forceClean: boolean) {
    if ((forceClean || this.config.worktreeCleanup.release) && !this.inUse(tree)) {
      return this.withWorktreeLock(async () =>
        removeCleanWorktree(tree, (used) => this.inUse(used), this.keepHead),
      );
    }
    return true;
  }

  /** A live, opening or restoring session (a handoff's, say) or a shell command still needs the worktree. */
  private inUse(tree: Worktree) {
    const root = canonicalPath(tree.path);
    const folders = [
      ...[...this.live.values()].map((live) => canonicalPath(live.info.cwd)),
      ...[...this.shells.values(), ...this.sources].map((user) => user.cwd),
    ];
    return (
      this.restoring.has(tree.path) ||
      incompleteCheckout(this.config.home, tree.path) ||
      folders.some((cwd) => isInsideDir(root, cwd))
    );
  }

  async handoff(req: HandoffRequest) {
    checkHandoffWorkers(req.workers);
    const source = await this.contextOf(req.from, this.config.handoffChars);
    const target = this.profile(req.to);
    const next = source.session.orchestrator
      ? await this.trackOpen(this.handoffOrchestrator(source, target, req))
      : await this.startHandoffSession(source, target, req);
    this.hop("handoff", source.session.id, next.id);
    return next;
  }

  private async startHandoffSession(source: ContextSource, target: Profile, req: HandoffRequest) {
    const live = await this.openHandoffReserved(source, target, req.permissions);
    try {
      const [git, summary] = await this.handoffExtras(source);
      live.owesParent = live.info.parentId !== null;
      await live.start(
        {
          text: handoffPrompt(
            this.config.instructions,
            { ...source, git, summary },
            target.id,
            req.instruction,
          ),
        },
        req.agentOutput,
      );
      return live.info;
    } catch (error) {
      await this.releaseOne(live);
      throw error;
    }
  }

  private async handoffExtras(source: ContextSource) {
    return Promise.all([gitSnapshot(source.session.cwd), this.compactOmitted(source)]);
  }

  private async compactOmitted(source: ContextSource) {
    const { omitted } = splitTranscript(source.items, source.budget);
    if (!omitted) {
      return null;
    }
    try {
      const prompt = handoffCompactPrompt(this.config.instructions, omitted);
      const summary = await this.runHandyman(prompt, tmpdir());
      return summary || null;
    } catch (error) {
      process.stderr.write(
        `pan: handoff summary failed, omitting earlier conversation: ${errorText(error)}\n`,
      );
      return null;
    }
  }

  private async waitMigrating(id: string) {
    const pending = this.migrating.get(id);
    const error = pending ? await pending : undefined;
    if (error !== undefined) {
      throw error;
    }
  }

  private pauseHandoff(fromId: string) {
    this.handingOff.set(fromId, (this.handingOff.get(fromId) ?? 0) + 1);
  }

  private resumeHandoff(fromId: string, flush: boolean) {
    const left = (this.handingOff.get(fromId) ?? 0) - 1;
    if (left > 0) {
      this.handingOff.set(fromId, left);
      return;
    }
    this.handingOff.delete(fromId);
    if (flush) {
      this.notifier.onNews(fromId);
    }
  }

  private async handoffOrchestrator(source: ContextSource, target: Profile, req: HandoffRequest) {
    if (!this.bridge) {
      throw new Error("panchestrator requires bridge: true");
    }
    const policy = transferredPolicy(
      this.policyOf(source.session.id),
      source.session.profile,
      target.id,
      req.workers ?? "none",
    );
    this.pauseHandoff(source.session.id);
    let live: LiveSession;
    try {
      live = await this.openOrchestratorHandoff(source, target, policy, req);
    } catch (error) {
      this.resumeHandoff(source.session.id, true);
      throw error;
    }
    return this.launchOrchestratorHandoff(live, source, target, policy, req);
  }

  private async openOrchestratorHandoff(
    source: ContextSource,
    target: Profile,
    policy: OrchestratorPolicy,
    req: HandoffRequest,
  ) {
    return this.open({
      profile: target,
      cwd: source.session.cwd,
      resume: null,
      permissions: req.permissions ?? source.session.permissions ?? this.config.permissions,
      model: null,
      ephemeral: false,
      readOnly: false,
      groupId: null,
      parentId: null,
      orchestrator: true,
      policy,
    });
  }

  private async launchOrchestratorHandoff(
    live: LiveSession,
    source: ContextSource,
    target: Profile,
    policy: OrchestratorPolicy,
    req: HandoffRequest,
  ) {
    const fromId = source.session.id;
    this.initOrchestratorHandoffMeta(live, source.session, policy);
    const migrated: MigratedWorker[] = [];
    try {
      await this.commitOrchestratorHandoff(live, source, target, req, migrated);
      await this.finalizeOrchestratorHandoff(fromId, live.info.id, migrated);
      return live.info;
    } catch (error) {
      await this.rollbackOrchestratorHandoff(fromId, live, migrated);
      throw error;
    }
  }

  private async commitOrchestratorHandoff(
    live: LiveSession,
    source: ContextSource,
    target: Profile,
    req: HandoffRequest,
    migrated: MigratedWorker[],
  ) {
    const attached = attachedDescendants(source.session.id, this.live, this.store).filter(
      (l) => !this.runs.hidden(l.info.id),
    );
    const targets = this.orchestratorMigrationTargets(attached, source.session, target.id, req);
    await this.openMigratedWorkers(migrated, targets, {
      oldRootId: source.session.id,
      newRootId: live.info.id,
      target,
      permissions: req.permissions,
    });
    const extras = await this.handoffExtras(source);
    await this.pruneExitedMigrations(migrated, live.info.id);
    const prompt = this.orchestratorHandoffPrompt(
      live,
      source,
      attached,
      migrated,
      req.instruction,
      extras,
    );
    await live.start({ text: prompt }, req.agentOutput);
  }

  private finishMigrating(migrated: MigratedWorker[], error?: unknown) {
    for (const { next, gate } of migrated) {
      this.migrating.delete(next.info.id);
      gate.settle(error);
    }
  }

  private async pruneExitedMigrations(migrated: MigratedWorker[], newRootId: string) {
    const alive: MigratedWorker[] = [];
    const pruned = new Set<string>();
    for (const entry of migrated) {
      if (this.live.get(entry.old.info.id) === entry.old) {
        alive.push(entry);
      } else {
        pruned.add(entry.next.info.id);
        await this.rollbackMigratedWorker(entry.next, entry.gate);
      }
    }
    migrated.splice(0, migrated.length, ...alive);
    this.reparentPrunedSurvivors(migrated, pruned, newRootId);
  }

  private reparentPrunedSurvivors(
    migrated: MigratedWorker[],
    pruned: ReadonlySet<string>,
    newRootId: string,
  ) {
    for (const { next } of migrated) {
      if (next.info.parentId && pruned.has(next.info.parentId)) {
        this.store.reparentChildren(next.info.parentId, newRootId, []);
        next.setParent(newRootId);
      }
    }
  }

  private orchestratorMigrationTargets(
    attached: LiveSession[],
    source: SessionInfo,
    toProfile: string,
    req: HandoffRequest,
  ) {
    return handoffWorkerTargets({
      attached,
      rootId: source.id,
      live: this.live,
      store: this.store,
      fromProfile: source.profile,
      toProfile,
      workers: req.workers ?? "none",
    });
  }

  private async rollbackOrchestratorHandoff(
    fromId: string,
    live: LiveSession,
    migrated: MigratedWorker[],
  ) {
    await this.rollbackMigratedWorkers(migrated);
    this.policies.delete(live.info.id);
    await this.releaseLive(live);
    this.store.dropMeta(live.info.id);
    this.store.setName(live.info.id, "");
    this.invalidateListCache();
    this.resumeHandoff(fromId, true);
  }

  private initOrchestratorHandoffMeta(
    live: LiveSession,
    source: SessionInfo,
    policy: OrchestratorPolicy,
  ) {
    if (source.name) {
      this.store.setName(live.info.id, source.name);
      live.rename(source.name);
    }
    this.policies.set(live.info.id, policy);
    this.store.setPolicy(live.info.id, policy);
    live.setAllowedProfiles(policy.allowedProfiles);
  }

  private async openMigratedWorkers(
    migrated: MigratedWorker[],
    targets: LiveSession[],
    plan: WorkerMigrationPlan,
  ) {
    const replaced = new Map<string, string>();
    for (const old of targets) {
      const entry = await this.prepareMigratedWorker(old, plan, replaced);
      if (entry) {
        replaced.set(old.info.id, entry.next.info.id);
        migrated.push(entry);
      }
    }
  }

  private async prepareMigratedWorker(
    old: LiveSession,
    plan: WorkerMigrationPlan,
    replaced: Map<string, string>,
  ): Promise<MigratedWorker | null> {
    if (this.live.get(old.info.id) !== old) {
      return null;
    }
    const workerSource = await this.contextOf(old.info.id, this.config.handoffChars);
    const [git, summary] = await this.handoffExtras(workerSource);
    if (this.live.get(old.info.id) !== old) {
      return null;
    }
    const gate = migrationGate();
    const next = await this.openPreparedWorker(old, workerSource, plan, replaced, gate);
    if (this.live.get(old.info.id) !== old) {
      await this.rollbackMigratedWorker(next, gate);
      return null;
    }
    return {
      old,
      next,
      gate,
      prompt: handoffPrompt(
        this.config.instructions,
        { ...workerSource, git, summary },
        plan.target.id,
        "",
      ),
    };
  }

  private async openPreparedWorker(
    old: LiveSession,
    workerSource: ContextSource,
    plan: WorkerMigrationPlan,
    replaced: Map<string, string>,
    gate: MigrationGate,
  ) {
    const oldParent = old.info.parentId ?? plan.oldRootId;
    const parentId =
      oldParent === plan.oldRootId ? plan.newRootId : (replaced.get(oldParent) ?? oldParent);
    return this.withRestored(old.info.id, plan.permissions, async (tree) =>
      this.openMigratedWorker(workerSource, plan, parentId, tree, gate),
    );
  }

  private async openMigratedWorker(
    source: ContextSource,
    plan: WorkerMigrationPlan,
    parentId: string,
    tree: Worktree | undefined,
    gate: MigrationGate,
  ) {
    const live = await this.open({
      profile: plan.target,
      cwd: tree?.cwd ?? source.session.cwd,
      resume: null,
      permissions: plan.permissions ?? source.session.permissions ?? this.config.permissions,
      model: null,
      ephemeral: false,
      readOnly: Boolean(this.store.meta(source.session.id)?.readOnly),
      groupId: null,
      parentId,
      migrating: gate.ready,
    });
    if (source.session.name) {
      this.store.setName(live.info.id, source.session.name);
      live.rename(source.session.name);
    }
    if (tree) {
      this.store.putWorktree(live.info.id, tree);
    }
    return live;
  }

  private async rollbackMigratedWorker(next: LiveSession, gate: MigrationGate) {
    this.migrating.delete(next.info.id);
    gate.settle(new Error("session migration cancelled"));
    await this.releaseLive(next);
    this.store.dropWorktree(next.info.id);
    this.store.dropMeta(next.info.id);
    this.store.setName(next.info.id, "");
  }

  private async rollbackMigratedWorkers(migrated: MigratedWorker[]) {
    for (const { next, gate } of migrated) {
      await this.rollbackMigratedWorker(next, gate);
    }
  }

  private async finalizeOrchestratorHandoff(
    fromId: string,
    toId: string,
    migrated: MigratedWorker[],
  ) {
    const replaced = new Map(migrated.map((m) => [m.old.info.id, m.next.info.id]));
    for (const { old } of migrated) {
      this.cancelTurn(old.info.id);
      this.clearUpdates(old);
    }
    this.transferWorkers(fromId, toId, replaced);
    this.resumeHandoff(fromId, false);
    try {
      await Promise.allSettled(migrated.map(async ({ old }) => this.releaseLive(old)));
      await Promise.allSettled(migrated.map(async (worker) => this.startMigratedWorker(worker)));
    } finally {
      this.finishMigrating(migrated);
    }
  }

  private async startMigratedWorker({ old, next, prompt }: MigratedWorker) {
    try {
      next.owesParent = true;
      await next.start({ text: prompt });
      this.hop("handoff", old.info.id, next.info.id);
    } catch (error) {
      await this.releaseLive(next);
      const entry = {
        id: next.info.id,
        profile: next.info.profile,
        state: "error" as const,
        attached: false,
        reply: "",
        error: errorText(error),
        prompt: null,
      };
      for (const id of this.updateTargets(next, true)) {
        this.notifier.enqueue(id, entry);
      }
    }
  }

  private orchestratorHandoffPrompt(
    live: LiveSession,
    source: ContextSource,
    attached: LiveSession[],
    migrated: MigratedWorker[],
    instruction: string,
    [git, summary]: readonly [string | null, string | null],
  ) {
    const migratedIds = new Set(migrated.map((m) => m.old.info.id));
    const workers: HandoffWorker[] = [
      ...attached
        .filter((w) => !migratedIds.has(w.info.id) && this.live.get(w.info.id) === w)
        .map((w) => ({ session: w.info })),
      ...migrated.map(({ old, next }) => ({ session: next.info, replacedId: old.info.id })),
    ];
    return handoffPrompt(
      this.config.instructions,
      { ...source, git, workers, summary },
      live.info.profile,
      instruction,
    );
  }

  private transferWorkers(fromId: string, toId: string, replaced = new Map<string, string>()) {
    const excluded = [...replaced.keys()];
    this.store.reparentChildren(fromId, toId, excluded);
    for (const [oldId, newId] of replaced) {
      this.store.reparentChildren(oldId, newId, excluded);
      this.notifier.transfer(oldId, newId);
    }
    this.reparentLiveChildren(fromId, toId, replaced);
    this.notifier.transfer(fromId, toId);
  }

  private reparentLiveChildren(fromId: string, toId: string, replaced: Map<string, string>) {
    for (const session of this.live.values()) {
      const parent = session.info.parentId;
      const nextParent = parent === fromId ? toId : parent && replaced.get(parent);
      if (nextParent && !replaced.has(session.info.id)) {
        session.setParent(nextParent);
      }
    }
  }

  /**
   * Runs `fn` with the session's worktree checked out, safe from cleanup until `fn` settles. `permissions` is the mode
   * of the session about to open there, by default the saved one's.
   */
  private async withRestored<T>(
    id: string,
    permissions: PermissionMode | undefined,
    fn: (tree: Worktree | undefined) => Promise<T>,
  ) {
    const existing = this.store.worktree(id);
    if (!existing) {
      return fn(undefined);
    }
    const meta = this.store.meta(id);
    const mode = permissions ?? meta?.permissions ?? this.config.permissions;
    const restore = this.joinRestore(existing, meta?.readOnly ? "ask" : mode);
    try {
      return await this.withSource(existing.repo, async () => fn(await restore.tree));
    } finally {
      restore.users -= 1;
      if (restore.users === 0) {
        this.restoring.delete(existing.path);
      }
    }
  }

  private async withSource<T>(folder: string, run: (cwd: string) => Promise<T>) {
    const source = { cwd: realFolder(folder) };
    this.sources.add(source);
    try {
      return await run(source.cwd);
    } finally {
      this.sources.delete(source);
    }
  }

  private joinRestore(tree: Worktree, permissions: PermissionMode) {
    const restore = this.restoring.get(tree.path) ?? {
      users: 0,
      tree: this.restoredWorktree(tree, permissions),
    };
    restore.users += 1;
    this.restoring.set(tree.path, restore);
    return restore;
  }

  private async openHandoffReserved(
    source: ContextSource,
    target: Profile,
    permissions: PermissionMode | undefined,
  ) {
    const rootId = orchestratorRoot(source.session.parentId, this.live, this.store);
    const slots = rootId ? this.reserveSlots(rootId, [target]) : undefined;
    try {
      const opening = this.withRestored(source.session.id, permissions, async (tree) =>
        this.openHandoff(source, target, permissions, tree, slots),
      );
      return await this.trackOpen(opening);
    } finally {
      this.releaseSlots(slots, 1);
    }
  }

  private async openHandoff(
    source: ContextSource,
    target: Profile,
    permissions: PermissionMode | undefined,
    tree: Worktree | undefined,
    slots: WorkerSlots | undefined,
  ) {
    const live = await this.open({
      slots,
      profile: target,
      cwd: source.session.cwd,
      resume: null,
      permissions: permissions ?? source.session.permissions ?? this.config.permissions,
      model: null,
      ephemeral: false,
      readOnly: this.isReadOnlySession(source.session.id),
      groupId: null,
      parentId: source.session.parentId,
    });
    this.syncHandoffParent(source.session.id, live);
    if (tree) {
      this.store.putWorktree(live.info.id, tree);
    }
    return live;
  }

  private isReadOnlySession(id: string) {
    return Boolean(this.store.meta(id)?.readOnly);
  }

  private syncHandoffParent(sourceId: string, live: LiveSession) {
    const current = this.live.get(sourceId)?.info ?? this.store.meta(sourceId);
    if (current && current.parentId !== live.info.parentId) {
      this.store.setParent(live.info.id, current.parentId);
      live.setParent(current.parentId);
    }
  }

  async consult(req: ConsultRequest) {
    const profiles = this.consulted(req.profiles);
    const source = await this.contextOf(req.id, this.config.consultChars);
    const { id, cwd } = source.session;
    const text =
      req.context === false
        ? req.question
        : consultPrompt(this.config.instructions, source, req.question);
    const turn = req.withTurn ? this.joinTurn(id) : null;
    try {
      const results = await Promise.all(
        profiles.map(async (p) => this.askOne(this.askSpec(p, cwd), { text }, turn?.signal)),
      );
      if (req.deliver) {
        await this.send({ ids: [id], text: deliveryMessage(req.question, results) });
      }
      return results;
    } finally {
      if (turn) {
        this.leaveTurn(id, turn);
      }
    }
  }

  async ask(req: AskRequest) {
    const text = await withFiles(req.text, req.files ?? []);
    const spec = this.askSpec(req.profile ?? this.config.askProfile, req.cwd, req.keep);
    return this.askOne(spec, { text, ...(req.images ? { images: req.images } : {}) });
  }

  async keep(id: string) {
    this.store.putMeta({ ...this.keptAsk(id), ephemeral: false });
    this.invalidateListCache();
    return Promise.resolve();
  }

  /** Deletes a kept ask's session; one its provider can't delete stays saved and unlisted. */
  async discard(id: string) {
    const meta = this.keptAsk(id);
    const { provider, nativeId } = splitId(id);
    const driver = this.drivers[provider];
    if (!driver.remove) {
      return;
    }
    const native = await driver.list();
    if (native.some((s) => s.nativeId === nativeId && s.busyElsewhere)) {
      throw new Error(`${id} is open in its CLI`);
    }
    await driver.remove(nativeId, this.profile(meta.profile));
    this.store.dropMeta(id);
    this.invalidateListCache();
  }

  /** Only an ask's saved session, never one the user had listed, may be kept or discarded. */
  private keptAsk(id: string) {
    const meta = this.store.meta(id);
    if (!meta?.ephemeral || meta.appBound) {
      throw new Error(`${id} is not a kept answer`);
    }
    return meta;
  }

  async img(req: ImgRequest) {
    const provider = req.provider ?? this.config.img.provider;
    if (provider === "agy") {
      return [await this.imgWithAgy(req)];
    }
    if (provider === "openrouter") {
      return generateImages(this.config.img, req);
    }
    throw new Error(`unknown img provider "${String(provider)}" (openrouter, agy)`);
  }

  async usage(refresh = false) {
    return this.board.all(refresh);
  }

  private async readProvider(provider: ProviderId): Promise<ProviderStatus> {
    this.refuseDisposed();
    const bin = Bun.which(provider);
    const version = bin ? await providerVersion(bin) : null;
    const profiles = this.config.profiles
      .filter((profile) => profile.provider === provider)
      .map(({ id }) => ({ id, models: this.modelCatalog.get(id) }));
    return { provider, installed: Boolean(bin), version, profiles };
  }

  async providerStatus() {
    this.refuseDisposed();
    return Promise.all(PROVIDER_CLIS.map(async (provider) => this.readProvider(provider)));
  }

  async updateProvider(provider: ProviderId) {
    this.refuseDisposed();
    if (!isProvider(provider)) {
      throw new Error("invalid provider");
    }
    if (this.updatingProviders.has(provider)) {
      throw new Error(`${provider} update already running`);
    }
    const update = this.runProviderUpdate(provider);
    this.updatingProviders.set(provider, update);
    try {
      return await update;
    } finally {
      this.updatingProviders.delete(provider);
    }
  }

  private async runProviderUpdate(provider: ProviderId) {
    await updateOnHost(provider, this.shutdown.signal);
    return this.readProvider(provider);
  }

  async profiles() {
    return Promise.resolve(this.config.profiles.map(maskedProfile));
  }

  async groups() {
    return Promise.resolve(this.store.groups());
  }

  async amphetamine(active?: boolean) {
    if (active === undefined) {
      return this.awake.state();
    }
    const { state, changed } = await this.awake.set(active);
    if (changed) {
      this.emit({ type: "amphetamine", state });
    }
    return state;
  }

  readonly latencyMs = inProcessLatency;
  readonly listFiles = listFiles;
  readonly listFolder = listFolder;
  readonly fileChanges = fileChanges;
  readonly gitStatus = gitStatus;
  readonly resolveDir = resolveDir;

  async previewFile(req: PreviewRequest) {
    return previewFile(req, this.forkAt(req.cwd));
  }

  /** Keeps a deleted branch reviewable by the sessions that worked on it. */
  private readonly keepHead: KeepHead = (tree, head) => {
    this.store.updateWorktreeHead(tree.repo, tree.branch, head);
  };

  async branchReview(id: string) {
    const resolved = this.resolveId(id);
    const tree = this.store.worktree(resolved);
    return tree ? branchReview({ tree, kept: this.store.worktreeHead(resolved) }) : null;
  }

  async branchDiff(req: BranchDiffRequest) {
    const resolved = this.resolveId(req.id);
    const tree = this.store.worktree(resolved);
    if (!tree) {
      throw new Error(`no worktree: ${req.id}`);
    }
    return branchDiff({ tree, kept: this.store.worktreeHead(resolved) }, req);
  }

  private readonly reviewHost: ReviewHost = {
    worktrees: () => this.store.allWorktrees(),
    turn: async (sessionId) => {
      const live = this.liveOf(sessionId);
      if (!live) {
        throw new Error(`no snapshot of a turn in session ${sessionId}: it is not running`);
      }
      return { cwd: live.info.cwd, start: await live.turnStart };
    },
    pullRequest: async (source) => this.pullRequestCache.compare(source),
    pullRequestVersion,
  };

  async reviewPatch(request: ReviewPatchRequest) {
    await this.pullRequestCache.checkPatch(request);
    return reviewPatch(request);
  }

  async review(source: ReviewSource) {
    return loadReview(source, this.reviewHost);
  }

  async reviewVersion(source: ReviewSource) {
    return loadReviewVersion(source, this.reviewHost);
  }

  /** Uncommitted changes, else the branch's; what couldn't be read is named either way. */
  private async defaultReview(cwd: string) {
    const uncommitted = await this.review({ kind: "uncommitted", cwd });
    const { files, unreadable } = uncommitted;
    if (files.length > 0) {
      return uncommitted;
    }
    try {
      return { ...(await this.review({ kind: "branch", cwd })), unreadable };
    } catch (error) {
      if (unreadable.length > 0) {
        return uncommitted;
      }
      throw error;
    }
  }

  async showReview({ sessionId, source, files, notes }: ShowReviewRequest) {
    const { id, cwd } = this.requireLive(sessionId).info;
    const review = await (source ? this.review(source) : this.defaultReview(cwd));
    const paths = [...new Set(files)];
    if (review.files.length === 0) {
      return { files: 0, unreadable: review.unreadable, shown: false };
    }
    await checkReviewed(review, paths, notes);
    const shown = this.desktops.size > 0;
    if (shown) {
      this.emit({ type: "review", sessionId: id, source: review.source, files: paths, notes });
    }
    return { files: paths.length || review.files.length, unreadable: review.unreadable, shown };
  }

  async githubAccounts() {
    return this.github.accounts();
  }

  async switchGitHub(login: string) {
    return this.github.switchTo(login);
  }

  readonly pullRequests = pullRequests;
  readonly pullRequest = pullRequest;
  readonly pullRequestDiscussion = pullRequestDiscussion;

  async writePullRequest(write: PullRequestWrite) {
    return this.pullRequestWriter.write(write);
  }

  readonly checkDetail = checkDetail;
  readonly pullRequestChoices = pullRequestChoices;

  async pushPlan({ sessionId, login }: PushPlanRequest) {
    const workspace = this.workspace(sessionId);
    return resultOf(async () => planPush(login, workspace));
  }

  async pushBranch({ sessionId, target }: PushRequest) {
    return this.pusher.push(target, this.workspace(sessionId));
  }

  async createPullRequest(request: CreatePullRequest) {
    return this.pusher.create(request);
  }

  async pullRequestNews(login: string) {
    return this.newsBoard.news(login);
  }

  async seePullRequest(seen: SeenPullRequest) {
    this.newsBoard.see(seen);
  }

  private cwdOf(id: string) {
    const session = this.live.get(id)?.info ?? this.store.meta(id);
    return session?.cwd;
  }

  private workspace(sessionId: string): Workspace {
    const id = this.resolveId(sessionId);
    const tree = this.store.worktree(id) ?? null;
    const cwd = this.cwdOf(id) ?? tree?.cwd ?? "";
    if (!existsSync(cwd)) {
      throw new Error("the session's folder no longer exists");
    }
    return { cwd, tree, isFork: Boolean(this.forkAt(cwd)) };
  }

  async shell(req: ShellRequest) {
    this.refuseDisposed();
    const id = req.id || crypto.randomUUID();
    if (this.shells.has(id)) {
      throw new Error(`shell already running: ${id}`);
    }
    const cwd = realFolder(req.cwd);
    const shell = new Shell({ ...req, cwd }, (chunk) => this.emit({ type: "shell", id, chunk }));
    const done = shell.run();
    this.shells.set(id, {
      cwd,
      cancel: () => shell.cancel(),
      done,
    });
    try {
      return { ...(await done), cwd: req.cwd };
    } finally {
      this.shells.delete(id);
    }
  }

  async cancelShell(id: string) {
    const shell = this.shells.get(id);
    shell?.cancel();
    return shell !== undefined;
  }

  async hostInfo(): Promise<HostInfo> {
    const { permissions, panchestrator, experimental } = this.config;
    return {
      protocol: HOST_PROTOCOL,
      capabilities: [
        "files",
        "appMcp",
        "branchReview",
        "review",
        "github",
        "followups",
        "bootstrap",
        "transcriptSearch",
        "providerUpdates",
      ],
      homeDir: homedir(),
      username: userInfo().username,
      permissions,
      panchestrator,
      experimental,
    };
  }

  // oxlint-disable-next-line class-methods-use-this -- PanApi method; the version is this process's
  async version() {
    return Promise.resolve(VERSION);
  }

  /** Only the host's keys are read from `patch`: it may come over the wire. */
  async settings(patch: Partial<HostSettings> = {}) {
    const next = withHostSettings(this.config, { ...hostSettings(this.config), ...patch });
    checkConfig(next);
    for (const id of [
      patch.askProfile,
      patch["panchestrator.profile"],
      patch["handyman.profile"],
    ]) {
      if (id !== undefined) {
        this.profile(id);
      }
    }
    Object.assign(this.config, next);
    if (Object.keys(patch).some((key) => key.startsWith("experimental."))) {
      this.emit({ type: "experimental", values: next.experimental });
    }
    if (patch["experimental.arena"] !== undefined) {
      await this.syncArenas(this.runs);
    }
    return Promise.resolve(hostSettings(this.config));
  }

  async catalog() {
    return Promise.resolve(this.modelCatalog.all());
  }

  async bootstrap(input: BootstrapRequest, owner?: AppOwner) {
    return await this.reviews.handle(this.config.home, input, owner);
  }

  private readonly keepTree = (tree: Worktree) => this.runs.protectedTree(tree) || this.inUse(tree);

  async previewPrune(): Promise<PruneResult> {
    return this.withWorktreeLock(async () =>
      previewPrune(this.store.allWorktrees(), this.keepTree),
    );
  }

  async pruneWorktrees(): Promise<PruneResult> {
    return this.withWorktreeLock(async () =>
      pruneWorktrees(this.store.allWorktrees(), this.keepTree, this.keepHead),
    );
  }

  async pending() {
    return Promise.resolve(
      [...this.live.values()].flatMap((l) =>
        l.app || this.runs.hidden(l.info.id) ? [] : l.pending(),
      ),
    );
  }

  /** The native CLI command to continue a session; releases pan's process first so only one drives it. */
  async terminal(id: string): Promise<TerminalCommand> {
    const info = writable(await this.findInfo(id));
    return this.trackOpen(
      this.withRestored(info.id, undefined, async () => this.openTerminal(info)),
    );
  }

  private async openTerminal(info: SessionInfo): Promise<TerminalCommand> {
    const live = this.live.get(info.id);
    if (live) {
      this.clearUpdates(live);
      await this.releaseLive(live);
    }
    this.refuseDisposed();
    const profile = this.profile(info.profile);
    const argv = this.drivers[info.provider].terminal(info.nativeId, profile);
    return {
      argv,
      cwd: info.cwd,
      env: profileEnv(profile),
      clearPrefixes: scrubbedPrefixes(profile),
    };
  }

  close() {
    void this.dispose();
  }

  async dispose() {
    this.disposed = true;
    closeQueues(this.live.values());
    this.reviews.cancel();
    this.shutdown.abort(new Error("pan is shutting down"));
    await Promise.all([this.stopShells(), Promise.allSettled(this.updatingProviders.values())]);
    this.notifier.dispose();
    await Promise.allSettled([
      this.awake.disable(),
      this.web.dispose(),
      this.relays.dispose(),
      this.pullRequestCache.pruned,
    ]);
    await Promise.allSettled([...this.live.values()].map(async (l) => this.releaseLive(l)));
    await Promise.allSettled([...this.pendingOpens, ...this.opening.values()]);
    await Promise.allSettled(Object.values(this.drivers).map(async (d) => d.dispose()));
    this.store.unclaimAll();
    this.store.close();
  }

  private async stopShells() {
    for (const shell of this.shells.values()) {
      shell.cancel();
    }
    await Promise.allSettled([...this.shells.values()].map(async (shell) => shell.done));
  }

  private hop(kind: SwarmHop["kind"], from: string | null, to: string) {
    if (this.config.experimental.swarmMap && from && from !== to && !this.runs.hidden(to)) {
      this.emit({ type: "swarm", kind, from, to });
    }
  }

  private emit(event: PanEvent) {
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  /** The profiles a consult asks, every one of them known, before anything is asked or delivered. */
  private consulted(names: string[]) {
    const profiles = expandAll(names);
    if (profiles.length === 0) {
      throw new Error("consult needs at least one profile to ask");
    }
    return profiles.map((p) => this.profile(p).id);
  }

  private profile(id: string) {
    const profile = this.config.profiles.find((p) => p.id === id);
    if (!profile) {
      throw new Error(
        `unknown profile "${id}" (have: ${this.config.profiles.map((p) => p.id).join(", ")})`,
      );
    }
    return profile;
  }

  private saveGroup(group: Group) {
    this.store.putGroup(group);
    this.emit({ type: "group", group });
  }

  private invalidateListCache() {
    this.nativeLoads.clear();
  }

  /** Providers' saved sessions, cached briefly, with what pan knows of them now. */
  private async nativeSessions(provider?: ProviderId, mode: NativeListMode = "withFallback") {
    const drivers = provider ? [this.drivers[provider]] : Object.values(this.drivers);
    const lists = await Promise.all(
      drivers.map(async (driver) => ({
        driver,
        sessions: await orEmpty(async () => this.providerSessions(driver, mode)),
      })),
    );
    const meta = this.store.allMeta();
    const memory = this.memory();
    return lists.flatMap(({ driver, sessions }) =>
      sessions.map((s) => {
        const found = meta.get(`${driver.provider}:${s.nativeId}`) ?? this.ownerMeta(s);
        return nativeInfo(driver.provider, s, found, memory);
      }),
    );
  }

  private async providerSessions(driver: Driver, mode: NativeListMode) {
    const cached = this.nativeLoads.get(driver.provider);
    if (cached && canReuse(cached, mode)) {
      return cached.list;
    }
    const load: NativeLoad = { at: Date.now(), mode, pending: true, list: driver.list(mode) };
    this.nativeLoads.set(driver.provider, load);
    try {
      return await load.list;
    } catch (error) {
      if (this.nativeLoads.get(driver.provider) === load) {
        this.nativeLoads.delete(driver.provider);
      }
      throw error;
    } finally {
      load.pending = false;
    }
  }

  /** A session found in a claude profile's config dir belongs to that profile even if pan didn't start it. */
  private ownerMeta(session: NativeSession): MetaFields | undefined {
    const profile = this.config.profiles.find(
      (p) => p.provider === "claude" && session.configDir === claudeDir(p),
    );
    return profile
      ? {
          profile: profile.id,
          groupId: null,
          parentId: null,
          ephemeral: false,
          permissions: null,
          orchestrator: false,
        }
      : undefined;
  }

  /** A session started from another (start_sessions) records it as parent and runs in its mode by default. */
  private lineage(req: Pick<StartRequest, "parentId" | "permissions">) {
    const parentId = req.parentId ? this.resolveId(req.parentId) : null;
    const parent = parentId ? this.store.meta(parentId) : null;
    if (parent?.appBound) {
      throw new Error("app MCP sessions cannot start workers");
    }
    const inherited = parent?.permissions;
    return { parentId, permissions: req.permissions ?? inherited ?? this.config.permissions };
  }

  tokenInfo(token: string): SessionInfo | null {
    return this.byToken.get(token)?.info ?? null;
  }

  private resolveId(id: string) {
    if (this.runs.hidden(id)) {
      throw new Error("session unavailable");
    }
    if (!id.startsWith(BRIDGE_PREFIX)) {
      return id;
    }
    const live = this.byToken.get(id.slice(BRIDGE_PREFIX.length));
    if (!live) {
      throw new Error("the calling session is no longer attached to pan");
    }
    return live.info.id;
  }

  private liveOf(id: string) {
    return this.live.get(this.resolveId(id));
  }

  private requireLive(id: string, owner?: AbortSignal) {
    const live = this.liveOf(id);
    if (!live) {
      throw new Error(`session ${id} is not attached`);
    }
    live.app?.checkOwner(owner);
    return live;
  }

  private async findInfo(id: string): Promise<SessionInfo> {
    const resolved = this.resolveId(id);
    if (this.store.meta(resolved)?.appBound) {
      throw new Error("app MCP sessions cannot resume, start a new session");
    }
    const live = this.live.get(resolved);
    if (live) {
      return live.info;
    }
    return this.savedInfo(resolved);
  }

  /** An id missing from a cached listing may be newer than it, so the provider is read again. */
  private async findNative(provider: ProviderId, id: string) {
    const cached = this.nativeLoads.get(provider);
    const native = await this.nativeSessions(provider);
    const found = native.find((s) => s.id === id);
    if (found || !cached) {
      return found;
    }
    if (this.nativeLoads.get(provider) === cached) {
      this.nativeLoads.delete(provider);
    }
    const reread = await this.nativeSessions(provider);
    return reread.find((s) => s.id === id);
  }

  private async savedInfo(resolved: string) {
    const { provider, nativeId } = splitId(resolved);
    const found = await this.findNative(provider, resolved);
    if (found) {
      return found;
    }
    const meta = this.store.meta(resolved);
    return nativeInfo(
      provider,
      {
        nativeId,
        title: "",
        lastMessage: "",
        cwd: meta?.cwd ?? "",
        updatedAt: 0,
        model: null,
        effort: null,
        context: null,
        busyElsewhere: false,
      },
      meta,
      this.memory(),
    );
  }

  private memory(): Memory {
    return {
      seen: this.store.allSeen(),
      names: this.store.allNames(),
      archived: this.store.allArchived(),
      windows: this.store.allWindows(),
    };
  }

  private async ensureLive(id: string, owner?: AbortSignal) {
    const resolved = this.resolveId(id);
    await this.closing.get(resolved);
    this.refuseDisposed();
    const live = this.live.get(resolved);
    if (live?.handle) {
      live.app?.checkOwner(owner);
      return live;
    }
    const opening = this.opening.get(resolved) ?? this.resume(resolved);
    this.opening.set(resolved, opening);
    try {
      return await opening;
    } finally {
      this.opening.delete(resolved);
    }
  }

  private async resume(id: string) {
    const info = writable(await this.findInfo(id));
    if (!info.cwd) {
      throw new Error(`unknown session ${id}`);
    }
    const profile = this.profile(info.profile);
    const rootId = orchestratorRoot(info.parentId, this.live, this.store);
    const slots = rootId ? this.reserveSlots(rootId, [profile]) : undefined;
    try {
      const live = await this.withRestored(info.id, undefined, async () =>
        this.openResume(info, profile, slots),
      );
      this.unarchive(live);
      return live;
    } finally {
      this.releaseSlots(slots, 1);
    }
  }

  private unarchive(live: LiveSession) {
    if (live.info.archived) {
      this.store.setArchived([live.info.id], false);
      live.setArchived(false);
    }
  }

  private async openResume(info: SessionInfo, profile: Profile, slots?: WorkerSlots) {
    return this.open({
      slots,
      profile,
      cwd: info.cwd,
      resume: info.nativeId,
      permissions: this.store.meta(info.id)?.permissions ?? this.config.permissions,
      model: null,
      ephemeral: false,
      readOnly: Boolean(this.store.meta(info.id)?.readOnly),
      groupId: info.groupId,
      parentId: info.parentId,
      orchestrator: info.orchestrator,
      ...(info.orchestrator ? { policy: this.policyOf(info.id) } : {}),
      known: info,
    });
  }

  /** The sessions `start` opens, one per profile; those that failed to open become errors. */
  private async openAll(
    req: StartRequest,
    profiles: Profile[],
    { groupId, worktreeMode, source }: StartPlan,
    slots: WorkerSlots | undefined,
    onOpening?: OnOpening,
  ) {
    const spec = {
      slots,
      onOpening,
      cwd: req.cwd,
      resume: null,
      model: null,
      ...this.lineage(req),
    };
    const readOnly = Boolean(req.readOnly);
    const trees = await this.openWorktrees(
      { cwd: source, permissions: readOnly ? "ask" : spec.permissions, pull: req.pr },
      profiles,
      worktreeMode,
      slots,
    );
    const opened = await Promise.allSettled(
      profiles.map(async (profile, i) =>
        this.openReserved(
          { ...spec, profile, ephemeral: false, readOnly, groupId },
          trees[i] ?? null,
        ),
      ),
    );
    const lives = opened.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
    const errors = opened.flatMap((r, i) =>
      r.status === "rejected" ? [`${profiles[i]?.id}: ${errorText(r.reason)}`] : [],
    );
    return { lives, errors };
  }

  private async openWorktrees(
    source: WorktreeSource,
    profiles: Profile[],
    mode: WorktreeMode,
    slots: WorkerSlots | undefined,
  ) {
    try {
      return await this.newWorktrees(source, profiles, mode);
    } catch (error) {
      this.releaseSlots(slots, profiles.length);
      throw error;
    }
  }

  private async openReserved(spec: OpenSpec, checkout: Checkout | null) {
    try {
      return await this.openNew(spec, checkout);
    } finally {
      this.releaseSlots(spec.slots, 1);
    }
  }

  /** The worktree, checked out again if `release` removed it. */
  private async restoredWorktree(tree: Worktree, permissions: PermissionMode) {
    const [restored] = await this.checkOut(async () => [
      await restoreWorktree(tree, { home: this.config.home, permissions }),
    ]);
    const updated = restored?.tree ?? tree;
    this.store.updateWorktreeBase(tree.repo, tree.branch, updated.baseCommit);
    return updated;
  }

  /** Whose code the session's worktree around `cwd` holds, if that is a fork's. */
  private forkAt(cwd: string) {
    const folder = canonicalPath(cwd);
    const around = this.store
      .allWorktrees()
      .find(({ path, fork }) => fork && isInsideDir(canonicalPath(path), folder));
    return around?.fork;
  }

  /** One worktree per new session in `worktree` mode. */
  private async newWorktrees(source: WorktreeSource, profiles: Profile[], mode: WorktreeMode) {
    if (mode !== "worktree") {
      return [];
    }
    const { pull: on, ...from } = source;
    const fork = this.forkAt(source.cwd);
    const pull = on && (await startOn(on, { cwd: source.cwd, fork }));
    const baseFetch = pull ? undefined : fetchBase(source.cwd, fork);
    const checkouts = await this.checkOut(async () =>
      createWorktrees(
        {
          ...from,
          ...(pull && { pull }),
          ...(fork && { fork }),
          home: this.config.home,
          at: new Date(),
          reserved: this.store.worktreeBranches(),
        },
        profiles,
      ),
    );
    for (const checkout of checkouts) {
      if (checkout && baseFetch) {
        checkout.baseFetch = baseFetch;
      }
    }
    return checkouts;
  }

  /** Adds checkouts under the lock so parallel calls don't race git, and runs their setup outside it. */
  private async checkOut(add: () => Promise<(Checkout | null)[]>) {
    const added = await this.reviews.checkout(this.config.home, async () =>
      this.withWorktreeLock(async () => {
        this.refuseDisposed();
        return add();
      }),
    );
    const checkouts = added.filter((checkout) => checkout !== null);
    try {
      await setUpCheckouts(checkouts, this.shutdown.signal);
    } catch (error) {
      await this.withWorktreeLock(async () => rollbackCheckouts(checkouts, error));
    }
    return added;
  }

  private async withWorktreeLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.worktreeLock;
    let release: (() => void) | undefined;
    this.worktreeLock = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release?.();
    }
  }

  /** A new session, in `checkout` when there is one: recorded with it, or, when it fails to open, without it. */
  private async openNew(spec: OpenSpec, checkout: Checkout | null) {
    if (!checkout) {
      return this.open(spec);
    }
    let live: LiveSession;
    try {
      live = await this.open({ ...spec, cwd: checkout.tree.cwd });
      this.store.putWorktree(live.info.id, checkout.tree);
    } catch (error) {
      throw await this.discardOpened(checkout, error);
    }
    void this.emitWorktreeNotices(live, checkout);
    return live;
  }

  private async emitWorktreeNotices(live: LiveSession, { tree, baseFetch }: Checkout) {
    try {
      await baseFetch;
      if (this.disposed || !live.handle) {
        return;
      }
      const notices = await worktreeNotices(tree);
      if (this.disposed || !live.handle) {
        return;
      }
      for (const text of notices) {
        live.apply({ type: "item", item: notice(text) });
      }
    } catch {
      return;
    }
  }

  private async discardOpened(checkout: Checkout, cause: unknown) {
    try {
      await this.withWorktreeLock(async () => discardWorktree(checkout, this.keepHead));
      return cause;
    } catch (error) {
      return new Error(`${errorText(cause)}. ${errorText(error)}`, { cause });
    }
  }

  private refuseDisposed() {
    if (this.disposed) {
      throw new Error("pan is shutting down");
    }
  }

  private hasStepsTool(spec: OpenSpec) {
    return (
      spec.profile.provider === "agy" ||
      (Boolean(this.bridge) && !spec.app && !spec.blind && !spec.ephemeral && !spec.readOnly)
    );
  }

  private newLive(spec: OpenSpec) {
    const live = new LiveSession(
      placeholder(spec),
      (event) => this.fromLive(live, event),
      () => this.config.compactAt,
      new ReplyStyle(this.store, () => ({
        compact: this.config.instructions.compact,
        taskList: this.hasStepsTool(spec) ? this.config.instructions.taskList : "",
      })),
      spec.app,
    );
    return live;
  }

  private connectDriver(live: LiveSession, spec: OpenSpec) {
    if (spec.blind) {
      return { bridge: null, sink: live.apply.bind(live) };
    }
    if (!spec.app) {
      this.byToken.set(live.token, live);
    }
    live.usageHandler((event) => {
      const usage = this.board.merge(event.usage);
      if (usage) {
        this.emit({ type: "usage", usage });
      }
    });
    const sink: DriverSink = (event) => {
      if (event.type === "models") {
        this.modelCatalog.update(spec.profile.id, event.models);
      }
      live.apply(event);
    };
    const bridge = spec.ephemeral || spec.readOnly ? null : this.bridge?.(live.token);
    return { bridge, sink };
  }

  private leaseResume({ resume, profile }: OpenSpec) {
    if (!resume) {
      return null;
    }
    const id = `${profile.provider}:${resume}`;
    this.lease(id);
    return id;
  }

  private async trackOpen<T>(opening: Promise<T>) {
    this.pendingOpens.add(opening);
    try {
      return await opening;
    } finally {
      this.pendingOpens.delete(opening);
    }
  }

  private checkOpening({ slots }: OpenSpec) {
    this.refuseDisposed();
    if (slots && this.pendingChildren.get(slots.rootId) !== slots) {
      throw new Error(`orchestrator ${slots.rootId} was released`);
    }
  }

  private async open(spec: OpenSpec) {
    this.checkOpening(spec);
    return this.trackOpen(this.openSession(spec));
  }

  private async openSession(spec: OpenSpec) {
    const live = this.newLive(spec);
    const leaseId = this.leaseResume(spec);
    try {
      await this.withSource(spec.cwd, async () => this.attach(live, spec));
    } catch (error) {
      this.byToken.delete(live.token);
      if (leaseId) {
        this.store.unclaim(leaseId);
      }
      throw error;
    }
    return live;
  }

  private providerOptions(mcp: McpBridge | null | undefined, spec: OpenSpec): OpenOptions {
    const { cwd, profile, resume, permissions, readOnly, model } = spec;
    const systemPrompt = [mcp?.instructions, this.sessionInstructions(spec)]
      .filter(Boolean)
      .join("\n\n");
    return {
      cwd,
      profile,
      resume,
      permissions,
      readOnly,
      model,
      ephemeral: spec.ephemeral && !spec.kept,
      worker: Boolean(spec.parentId),
      ...appOpenFields(spec.app),
      bridge: mcp ? { url: mcp.url, headers: mcp.headers } : null,
      ...(systemPrompt ? { systemPrompt } : {}),
    };
  }

  private sessionInstructions(spec: OpenSpec) {
    if (!spec.orchestrator) {
      return spec.parentId ? this.config.instructions.worker : spec.systemPrompt;
    }
    const policy = spec.policy ?? defaultOrchestratorPolicy(this.config);
    return orchestratorInstructions(this.config.instructions, {
      maxAgents: policy.maxAgents,
      profiles: policy.allowedProfiles ?? this.config.profiles.map((p) => p.id),
      worktree: policy.worktree,
    });
  }

  private async attach(live: LiveSession, spec: OpenSpec) {
    const { bridge, sink } = this.connectDriver(live, spec);
    spec.onOpening?.(live.token, spec.cwd);
    const driver = this.drivers[spec.profile.provider];
    const opts = this.providerOptions(bridge, spec);
    const seed = spec.resume ? await orEmpty(async () => this.historyOf(live.info)) : [];
    this.checkOpening(spec);
    const { app } = spec;
    const handle = await driver.open(opts, app ? (event) => app.forward(event, sink) : sink);
    try {
      this.adopt(live, spec, handle, seed);
    } catch (error) {
      await closeQuietly(handle);
      throw error;
    }
  }

  private claimHandle(spec: OpenSpec, id: string) {
    if (spec.resume && !this.store.hasLease(id)) {
      throw new Error(`session ${id} lost its lease while opening`);
    }
    this.lease(id);
  }

  /** Cross-process guard: the daemon and an in-process CLI run must not both drive one session. */
  private lease(id: string) {
    const holder = this.store.claim(id);
    if (holder !== null) {
      throw new Error(`session ${id} is open in another pan process (pid ${holder})`);
    }
  }

  private onLeaseLost(id: string) {
    const live = this.live.get(id);
    if (!live || this.closing.has(id)) {
      return;
    }
    this.byToken.delete(live.token);
    void this.releaseLive(live);
    live.apply({ type: "exit", error: `session ${id} lost its lease` });
  }

  private registerLive(id: string, live: LiveSession, spec: OpenSpec) {
    if (spec.migrating) {
      this.migrating.set(id, spec.migrating);
    }
    this.live.set(id, live);
    this.exited.delete(id);
    this.invalidateListCache();
  }

  private adopt(live: LiveSession, spec: OpenSpec, handle: Handle, seed: Item[]) {
    this.checkOpening(spec);
    spec.app?.checkLive();
    const id = `${spec.profile.provider}:${handle.nativeId}`;
    if (!spec.ephemeral) {
      this.claimHandle(spec, id);
    }
    if (spec.blind) {
      this.runs.attach(spec.cwd, id);
    }
    this.registerLive(id, live, spec);
    live.activate(handle, seed);
    spec.app?.onDisconnect(() => {
      void this.releaseLive(live);
    });
    this.saveMeta(live, spec);
  }

  private saveMeta(live: LiveSession, spec: OpenSpec) {
    if (spec.ephemeral && !spec.kept && !spec.app && spec.profile.provider !== "agy") {
      return;
    }
    this.store.putMeta({
      id: live.info.id,
      profile: spec.profile.id,
      cwd: storedCwd(spec),
      groupId: spec.groupId,
      parentId: spec.parentId,
      ephemeral: spec.ephemeral,
      createdAt: Date.now(),
      // an ask's full permissions are for its one answer; kept, it resumes on the configured mode
      permissions: spec.readOnly || spec.ephemeral ? null : spec.permissions,
      orchestrator: Boolean(spec.orchestrator),
      readOnly: spec.readOnly,
      appBound: Boolean(spec.app),
    });
  }

  private fromLive(live: LiveSession, event: PanEvent) {
    if (this.live.get(live.info.id) !== live) {
      return;
    }
    if (event.type === "session" && !this.disposed) {
      this.onSession(live, event.session);
    }
    if (event.type === "turn" && event.phase === "ended") {
      this.cancelTurn(event.sessionId);
    }
    if (this.runs.capture(live, event, this.closing.has(live.info.id))) {
      if (event.type === "prompt") {
        void this.releaseLive(live);
      }
      return;
    }
    this.notifyParents(live, event);
    this.publishLive(live, event);
  }

  private recordPlan(live: LiveSession, event: PanEvent) {
    if (event.type === "plan" && live.info.provider === "codex" && !live.info.ephemeral) {
      this.store.savePlan(event);
    }
  }

  private publishLive(live: LiveSession, event: PanEvent) {
    if (event.type === "session") {
      this.rememberWindow(event.session);
    }
    this.recordPlan(live, event);
    if (live.app?.owner) {
      live.app.owner.emit(event);
    } else if (live.app || !live.info.ephemeral || !EPHEMERAL_HIDDEN.has(event.type)) {
      this.emit(event);
    }
  }

  private notifyParents(live: LiveSession, event: PanEvent) {
    if (this.disposed || live.info.ephemeral) {
      return;
    }
    if (
      event.type === "session" &&
      (event.session.state === "idle" || event.session.state === "error")
    ) {
      this.notifier.onNews(live.info.id);
    }
    this.enqueueWorkerUpdate(live, event);
  }

  private enqueueWorkerUpdate(live: LiveSession, event: PanEvent) {
    if (this.closing.has(live.info.id) || (event.type === "turn" && live.compacting)) {
      return;
    }
    const entry = settledEntry(live, event);
    if (!entry) {
      return;
    }
    for (const id of this.updateTargets(live, live.owesParent)) {
      this.notifier.enqueue(id, entry);
    }
  }

  /** A user message joining work the parent asked for leaves its result owed. */
  private markSender(live: LiveSession, callerId: string | null) {
    const byParent = callerId !== null && callerId === live.info.parentId;
    live.owesParent = byParent || (live.owesParent && this.isWorking(live));
  }

  /** In a turn, or idle until a child it asked for work reports back. */
  private isWorking(live: LiveSession): boolean {
    return (
      live.isInFlight() ||
      this.notifier.hasPending(live.info.id) ||
      this.peerWork.some((work) => work.owes(live.info.id)) ||
      [...this.live.values()].some(
        (child) =>
          child.info.parentId === live.info.id && child.owesParent && this.isWorking(child),
      )
    );
  }

  /** A panchestrator hears of every descendant; an ordinary parent only of work it asked for. */
  private updateTargets(live: LiveSession, owed: boolean) {
    const { parentId } = live.info;
    const rootId = orchestratorRoot(parentId, this.live, this.store);
    return new Set([rootId, owed ? parentId : null].filter((id) => id !== null));
  }

  private clearUpdates(live: LiveSession) {
    for (const id of this.updateTargets(live, true)) {
      this.notifier.clearFor(id, [live.info.id]);
    }
  }

  /** What a listing can't tell is kept; a session no longer attached is let go. */
  private onSession(live: LiveSession, session: SessionInfo) {
    if (!session.ephemeral && !this.store.hasLease(session.id)) {
      return;
    }
    if (!session.ephemeral) {
      this.store.putSeen(session.id, session);
    }
    if (!session.attached) {
      this.detach(live);
    }
  }

  private rememberWindow(session: SessionInfo) {
    if (session.model && session.context?.windowTokens) {
      this.store.putWindow(session.model, session.context.windowTokens);
    }
  }

  /** The session's process exited or was released: forget it and drop its bridge token and lease. */
  private detach(live: LiveSession) {
    const { id } = live.info;
    if (this.closing.has(id)) {
      return;
    }
    if (this.live.get(id) === live) {
      this.evictLive(live);
    }
    this.byToken.delete(live.token);
    // A reopen of the same session in flight already holds (or is taking) the lease: keep it.
    if (!this.disposed && !live.info.ephemeral && !this.live.has(id) && !this.opening.has(id)) {
      this.store.unclaim(id);
    }
  }

  private evictLive(live: LiveSession) {
    const { id } = live.info;
    live.app?.close();
    if (live.unsent && !live.app) {
      this.unsent.set(id, [...(this.unsent.get(id) ?? []), live.unsent]);
    }
    this.rememberExited(live);
    this.live.delete(id);
    this.invalidateListCache();
    this.policies.delete(id);
    this.notifier.drop(id);
    for (const work of this.peerWork) {
      work.dropParent(id);
    }
    this.cancelTurn(id);
  }

  /** The session stays listed (and leased) until its process is closed; a send meanwhile waits, then resumes it. */
  private async releaseLive(live: LiveSession) {
    live.followups.close();
    live.app?.close();
    const { id } = live.info;
    const closing = this.closing.get(id) ?? this.closeLive(live);
    this.closing.set(id, closing);
    await closing;
  }

  private async firstTurn(live: LiveSession, req: StartRequest) {
    const { model, effort } = req.agents.find((a) => a.profile === live.info.profile) ?? {};
    if (model || effort) {
      await live.handle?.configure({ ...(model ? { model } : {}), ...(effort ? { effort } : {}) });
    }
    this.checkRoot(orchestratorRoot(live.info.parentId, this.live, this.store));
    live.owesParent = live.info.parentId !== null;
    await live.start(inputOf(req), req.agentOutput);
    this.hop("spawn", live.info.parentId, live.info.id);
  }

  /** Start = open + first turn: a session whose first turn failed is released and reported as an error. */
  private async sendFirst(lives: LiveSession[], req: StartRequest) {
    const sent = await Promise.allSettled(lives.map(async (l) => this.firstTurn(l, req)));
    const failed = lives.filter((_, i) => sent[i]?.status === "rejected");
    await Promise.allSettled(failed.map(async (l) => this.releaseOne(l, true)));
    if (req.appMcp && failed.length) {
      return { started: [], errors: ["app MCP first turn failed"] };
    }
    const errors = sent.flatMap((r, i) =>
      r.status === "rejected" ? [`${lives[i]?.info.profile}: ${errorText(r.reason)}`] : [],
    );
    return { started: lives.filter((l) => !failed.includes(l)), errors };
  }

  private async closeLive(live: LiveSession) {
    const error = await closeQuietly(live.handle);
    live.apply({ type: "exit", error: live.app && error ? live.app.redact(error) : error });
    this.closing.delete(live.info.id);
    this.detach(live);
  }

  private async contextOf(id: string, budget: number): Promise<ContextSource> {
    const detail = await this.detail(id);
    return { session: detail.session, items: detail.items, budget };
  }

  private joinTurn(id: string) {
    const controller = new AbortController();
    const consults = this.turnConsults.get(id) ?? new Set();
    consults.add(controller);
    this.turnConsults.set(id, consults);
    return controller;
  }

  private leaveTurn(id: string, controller: AbortController) {
    const consults = this.turnConsults.get(id);
    consults?.delete(controller);
    if (consults?.size === 0) {
      this.turnConsults.delete(id);
    }
  }

  /** The session's turn ended or it detached: the consults that turn waited on stop. */
  private cancelTurn(id: string) {
    const consults = this.turnConsults.get(id) ?? new Set();
    this.turnConsults.delete(id);
    for (const controller of consults) {
      controller.abort(new Error(ASK_CANCELLED));
    }
  }

  /** Ask and consult have full permissions. Only the initial answer gets the no-edit guidance. */
  private askSpec(profileId: string, cwd: string, keep = false): AskSpec {
    return { profileId, cwd, keep, systemPrompt: this.config.instructions.ask };
  }

  private async openAsk({ profileId, cwd, keep, model, readOnly = false, systemPrompt }: AskSpec) {
    return this.open({
      profile: this.profile(profileId),
      cwd,
      kept: keep,
      ...(systemPrompt ? { systemPrompt } : {}),
      resume: null,
      permissions: "full",
      model: model ?? null,
      ephemeral: true,
      readOnly,
      groupId: null,
      parentId: null,
    });
  }

  /** An abort releases the session even if the provider is still sending or waiting for the turn. */
  private async askOne(spec: AskSpec, input: Input, signal?: AbortSignal): Promise<AskResult> {
    let live: LiveSession | null = null;
    try {
      signal?.throwIfAborted();
      live = await this.openAsk(spec);
      signal?.throwIfAborted();
      if (spec.effort) {
        await live.handle?.configure({ effort: spec.effort });
      }
      return {
        profile: spec.profileId,
        ...(await answerOf(live, input, signal)),
        ...keptId(spec, live),
      };
    } catch (error) {
      return { profile: spec.profileId, ok: false, text: errorText(error), ...keptId(spec, live) };
    } finally {
      if (live?.handle) {
        await this.releaseLive(live);
      }
    }
  }

  private agyProfile() {
    const profile =
      this.config.profiles.find((p) => p.id === "agy") ??
      this.config.profiles.find((p) => p.provider === "agy");
    if (!profile) {
      throw new Error("no agy profile configured");
    }
    return profile;
  }

  private async openAgyImg(profile: Profile, cwd: string) {
    return this.open({
      profile,
      cwd,
      resume: null,
      permissions: "full",
      model: null,
      ephemeral: true,
      readOnly: false,
      groupId: null,
      parentId: null,
    });
  }

  private async imgWithAgy(req: ImgRequest): Promise<ImgResult> {
    const profile = this.agyProfile();
    const dir = req.dir ?? this.config.img.dir;
    const spec = {
      target: nodePath.join(dir, imageFileName(profile.id, req.prompt, "png")),
      dir,
      prompt: req.prompt,
      model: profile.id,
    };
    let live: LiveSession | null = null;
    try {
      await mkdir(dir, { recursive: true });
      live = await this.openAgyImg(profile, dir);
      const text = agyImagePrompt(
        this.config.instructions.image,
        spec,
        req.aspectRatio ?? this.config.img.aspectRatio,
      );
      return await runAgyImg(live, spec, text);
    } catch (error) {
      return { model: profile.id, path: null, error: errorText(error) };
    } finally {
      if (live?.handle) {
        await this.releaseLive(live);
      }
    }
  }

  private rememberExited(live: LiveSession) {
    if (live.info.ephemeral) {
      return;
    }
    const { id } = live.info;
    this.exited.delete(id);
    this.exited.set(id, liveEntry(live));
    if (this.exited.size > EXITED_MAX) {
      const oldest = this.exited.keys().next().value;
      if (oldest !== undefined) {
        this.exited.delete(oldest);
      }
    }
  }

  private policyOf(rootId: string): OrchestratorPolicy {
    return (
      this.policies.get(rootId) ??
      this.store.meta(rootId)?.policy ??
      defaultOrchestratorPolicy(this.config)
    );
  }

  private checkRoot(rootId: string | null) {
    this.refuseDisposed();
    if (rootId && this.releasing.has(rootId)) {
      throw new Error(`orchestrator ${rootId} is being released`);
    }
  }

  private reserveSlots(rootId: string, profiles: Profile[]) {
    this.checkRoot(rootId);
    const policy = this.policyOf(rootId);
    const slots = this.pendingChildren.get(rootId) ?? {
      rootId,
      count: 0,
      worktree: policy.worktree,
    };
    const active = attachedDescendants(rootId, this.live, this.store);
    checkOrchestratorSpawn(profiles, policy, active, slots.count, (id) => this.runs.hidden(id));
    slots.count += profiles.length;
    this.pendingChildren.set(rootId, slots);
    return slots;
  }

  private releaseSlots(slots: WorkerSlots | undefined, count: number) {
    if (!slots || this.pendingChildren.get(slots.rootId) !== slots) {
      return;
    }
    slots.count -= count;
    if (slots.count === 0) {
      this.pendingChildren.delete(slots.rootId);
    }
  }

  private initOrchestratorMeta(
    live: LiveSession,
    req: OrchestrateRequest,
    policy: OrchestratorPolicy,
  ) {
    const label = clip(req.text, 80);
    this.store.setName(live.info.id, label);
    live.rename(label);
    this.policies.set(live.info.id, policy);
    this.store.setPolicy(live.info.id, policy);
    live.setAllowedProfiles(policy.allowedProfiles);
  }

  private async launchOrchestrator(
    live: LiveSession,
    req: OrchestrateRequest,
    spec: ReturnType<typeof resolveOrchestrate>,
  ) {
    this.initOrchestratorMeta(live, req, spec.policy);
    try {
      if (spec.effort) {
        await live.handle?.configure({ effort: spec.effort });
      }
      await live.start(inputOf(req), req.agentOutput);
      return live.info;
    } catch (error) {
      this.policies.delete(live.info.id);
      await this.releaseLive(live);
      throw error;
    }
  }

  private isWaitedBy(callerId: string, workerId: string) {
    const waits = this.activeWaits.get(callerId);
    return waits ? [...waits].some((w) => w.ids.has(workerId)) : false;
  }

  private registerWait(callerId: string, ids: string[]): WaitRegistration {
    const entry: ActiveWait = { ids: new Set(ids), controller: new AbortController() };
    const waits = this.activeWaits.get(callerId) ?? new Set();
    waits.add(entry);
    this.activeWaits.set(callerId, waits);
    return {
      wake: entry.controller.signal,
      leave: (deliveredIds?: string[]) => {
        waits.delete(entry);
        if (waits.size === 0) {
          this.activeWaits.delete(callerId);
        }
        if (deliveredIds && deliveredIds.length > 0) {
          this.notifier.clearFor(callerId, deliveredIds);
        }
      },
    };
  }

  trackPeers(work: PeerWork) {
    this.peerWork.push(work);
  }

  /** A panchestrator's limits can't be enforced on another machine, so nothing in its tree may use one. */
  peerParent(callerId: string): PeerParent {
    const { id } = this.requireLive(callerId).info;
    if (orchestratorRoot(id, this.live, this.store)) {
      throw new Error("a panchestrator and its workers cannot give work to other machines");
    }
    return { id, permissions: this.lineage({ parentId: id }).permissions };
  }

  peerWait(id: string): PeerWait {
    const turn = this.joinTurn(id);
    const { wake, leave } = this.registerWait(id, []);
    return {
      turn: turn.signal,
      wake,
      leave: () => {
        this.leaveTurn(id, turn);
        leave();
      },
    };
  }

  peerNews(parentId: string) {
    this.notifier.onNews(parentId);
  }

  private wakeWaits(callerId: string) {
    const waits = this.activeWaits.get(callerId);
    if (!waits) {
      return;
    }
    for (const wait of waits) {
      wait.controller.abort();
    }
  }

  private requireWaitable(id: string) {
    const live = this.live.get(id);
    if (live?.app?.owner) {
      throw new Error("watch app MCP turns on the opening connection");
    }
    return live;
  }

  private waitHost(): WaitHost {
    return {
      resolveId: (id) => this.resolveId(id),
      liveOf: (id) => this.requireWaitable(id),
      exitedOf: (id) => this.exited.get(id),
      isOpening: (id) => this.opening.has(id),
      fallbackEntry: async (id) => this.detachedEntry(id),
      subscribe: (listener) => this.subscribe(listener),
      joinTurn: (callerId) => {
        const controller = this.joinTurn(callerId);
        return { signal: controller.signal, leave: () => this.leaveTurn(callerId, controller) };
      },
      registerWait: (callerId, ids) => this.registerWait(callerId, ids),
    };
  }

  private async detachedEntry(id: string): Promise<WaitEntry> {
    const detail = await this.detail(id);
    const { session, items } = detail;
    return {
      id: session.id,
      profile: session.profile,
      state: session.state,
      attached: session.attached,
      reply: lastReply(items),
      error: null,
      prompt: null,
    };
  }
}
