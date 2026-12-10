import { mkdir } from "node:fs/promises";
import nodePath from "node:path";

import { agyDriver } from "../providers/agy/index.ts";
import { claudeDriver } from "../providers/claude/index.ts";
import { codexDriver } from "../providers/codex/index.ts";
import { expandAll, isProvider } from "../shared/modes.ts";
import { clip } from "../shared/text.ts";
import { VERSION } from "../shared/version.ts";
import type {
  AnswerRequest,
  AskRequest,
  AskResult,
  CommandRequest,
  Config,
  ConfigureRequest,
  RenameRequest,
  ConsultRequest,
  Driver,
  Group,
  Handle,
  HandoffRequest,
  ImgRequest,
  ImgResult,
  Input,
  Listener,
  McpBridge,
  NativeSession,
  PanClient,
  PanEvent,
  PermissionMode,
  Profile,
  ProviderId,
  SendRequest,
  SessionDetail,
  SessionInfo,
  SessionQuery,
  StartRequest,
  StartResult,
  TerminalCommand,
  Worktree,
} from "../types.ts";
import { Amphetamine, type AwakeOps } from "./amphetamine.ts";
import { claudeDir, claudeDirs, profileEnv, scrubbedPrefixes } from "./config.ts";
import {
  type AgyImageTarget,
  IMG_TIMEOUT_MS,
  agyImagePrompt,
  collectAgyImage,
  generateImages,
  imageFileName,
} from "./img.ts";
import { latestMessage } from "./items.ts";
import { LiveSession } from "./live.ts";
import {
  type ContextSource,
  consultPrompt,
  deliveryMessage,
  gitSnapshot,
  handoffPrompt,
  withFiles,
} from "./prompts.ts";
import { type Seen, type SessionMeta, Store } from "./store.ts";
import { UsageBoard } from "./usage.ts";
import {
  createWorktree,
  removeCleanWorktree,
  removeWorktree,
  restoreWorktree,
} from "./worktree.ts";

const LIST_TTL_MS = 3000;
const DEFAULT_LIMIT = 200;
const INTERRUPT_TIMEOUT_MS = 5000;
const BRIDGE_PREFIX = "bridge:";
/** Asks and consults stay off the event stream except their prompts and usage. */
const EPHEMERAL_HIDDEN = new Set<PanEvent["type"]>([
  "item",
  "delta",
  "session",
  "turn",
  "commands",
  "models",
]);
const ASK_CANCELLED = "cancelled with the asking turn";

export interface PanOptions {
  config: Config;
  /** how a session reaches pan's MCP bridge; null disables it */
  bridge?: ((token: string) => McpBridge) | null;
  drivers?: Record<ProviderId, Driver>;
  amphetamine?: AwakeOps;
}

interface OpenSpec {
  profile: Profile;
  cwd: string;
  resume: string | null;
  permissions: PermissionMode;
  model: string | null;
  ephemeral: boolean;
  readOnly: boolean;
  groupId: string | null;
  parentId: string | null;
  /** what the native listing showed of a resumed session */
  known?: Known;
  /** an ephemeral session the provider saves anyway, so `keep` can list it */
  kept?: boolean;
}

/** Who answers an ask, where, and whether its session is saved for `keep`. */
interface AskSpec {
  profileId: string;
  cwd: string;
  keep: boolean;
}

type Known = Pick<SessionInfo, "title" | "name" | "lastMessage" | "model" | "effort" | "context">;

const UNKNOWN: Known = {
  title: "",
  name: null,
  lastMessage: "",
  model: null,
  effort: null,
  context: null,
};

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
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

async function withTimeout<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** Sends the prompt and waits for the turn it starts; resolves to that turn's error. */
async function replyOf(live: LiveSession, input: Input) {
  const done = live.nextTurnEnd();
  await live.handle?.send(input);
  return done;
}

/** The reply to `input`; a failed turn's error follows what was said. */
async function answerOf(live: LiveSession, input: Input, signal?: AbortSignal) {
  const error = await Promise.race([replyOf(live, input), abortOf(signal)]);
  const text = live.lastReply();
  return { ok: !error, text: error ? `${text}\n\n[error: ${error}]`.trim() : text };
}

async function runAgyImg(live: LiveSession, spec: AgyImageTarget, aspectRatio?: string) {
  const startedAt = Date.now();
  const text = agyImagePrompt(spec.prompt, spec.target, aspectRatio);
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
  const search = query.search?.toLowerCase();
  const text = [info.name, info.title, info.cwd, info.profile].join(" ");
  return !search || text.toLowerCase().includes(search);
}

type MetaFields = Pick<
  SessionMeta,
  "profile" | "groupId" | "parentId" | "ephemeral" | "permissions"
>;

function metaOrDefault(provider: ProviderId, meta: MetaFields | undefined): MetaFields {
  return (
    meta ?? {
      profile: provider,
      groupId: null,
      parentId: null,
      ephemeral: false,
      permissions: null,
    }
  );
}

/** What pan saw of sessions it ran or read, and the context window each model reported. */
interface Memory {
  seen: Map<string, Seen>;
  names: Map<string, string>;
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

function nativeInfo(
  provider: ProviderId,
  session: NativeSession,
  found: MetaFields | undefined,
  memory: Memory,
): SessionInfo {
  const meta = metaOrDefault(provider, found);
  const id = `${provider}:${session.nativeId}`;
  const seen = memory.seen.get(id);
  return {
    id,
    provider,
    profile: meta.profile,
    nativeId: session.nativeId,
    title: session.title,
    name: memory.names.get(id) ?? null,
    lastMessage: session.lastMessage || (seen?.lastMessage ?? ""),
    cwd: session.cwd,
    updatedAt: session.updatedAt,
    state: "idle",
    attached: false,
    busyElsewhere: session.busyElsewhere,
    groupId: meta.groupId,
    parentId: meta.parentId ?? (session.parent ? `${provider}:${session.parent}` : null),
    model: session.model,
    effort: session.effort,
    context: knownContext(session, seen, memory),
    permissions: meta.permissions,
    ephemeral: meta.ephemeral,
    transcriptOnly: session.parent !== undefined,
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
  };
}

/** The core service. Every UI talks to this, in-process or through the server. */
export class Pan implements PanClient {
  readonly config: Config;
  private readonly store: Store;
  private readonly drivers: Record<ProviderId, Driver>;
  private readonly live = new Map<string, LiveSession>();
  private readonly opening = new Map<string, Promise<LiveSession>>();
  private readonly closing = new Map<string, Promise<void>>();
  private readonly byToken = new Map<string, LiveSession>();
  /** per source session id: the consults its running turn waits on (`withTurn`) */
  private readonly turnConsults = new Map<string, Set<AbortController>>();
  private readonly listeners = new Set<Listener>();
  private readonly board: UsageBoard;
  private readonly awake: Amphetamine;
  private readonly bridge: ((token: string) => McpBridge) | null;
  private listCache: { at: number; list: Promise<SessionInfo[]> } | null = null;
  private disposed = false;

  constructor(options: PanOptions) {
    this.config = options.config;
    this.store = new Store(options.config.home);
    const defaultAgy =
      options.config.profiles.find((p) => p.id === "agy") ??
      options.config.profiles.find((p) => p.provider === "agy");
    this.drivers = options.drivers ?? {
      claude: claudeDriver(claudeDirs(options.config.profiles)),
      codex: codexDriver(),
      agy: agyDriver(defaultAgy ? { profile: defaultAgy } : {}),
    };
    this.board = new UsageBoard(options.config.profiles, this.drivers);
    this.awake = new Amphetamine(
      (state) => this.emit({ type: "amphetamine", state }),
      options.amphetamine,
    );
    this.bridge = options.config.bridge ? (options.bridge ?? null) : null;
  }

  subscribe(listener: Listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async sessions(query: SessionQuery = {}) {
    const native = await this.nativeSessions();
    const merged = new Map(native.map((s) => [s.id, s]));
    for (const live of this.live.values()) {
      const title = live.info.title || (merged.get(live.info.id)?.title ?? "");
      merged.set(live.info.id, { ...live.info, title });
    }
    return [...merged.values()]
      .filter((s) => matches(s, query))
      .toSorted((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, query.limit ?? DEFAULT_LIMIT);
  }

  async detail(id: string): Promise<SessionDetail> {
    const resolved = this.resolveId(id);
    const opening = this.opening.get(resolved);
    if (opening) {
      await Promise.allSettled([opening]);
    }
    const live = this.live.get(resolved);
    if (live) {
      const offers = { commands: live.commands(), models: live.offeredModels() };
      return { session: live.info, items: live.timeline(), prompts: live.pending(), ...offers };
    }
    const session = await this.findInfo(resolved);
    const items = await this.drivers[session.provider].history(session.nativeId, session.cwd);
    this.store.putSeen(session.id, { lastMessage: latestMessage(items), context: null });
    return { session, items, prompts: [], commands: [], models: [] };
  }

  async start(req: StartRequest): Promise<StartResult> {
    const profiles = expandAll(req.profiles).map((p) => this.profile(p));
    const group = profiles.length > 1 ? newGroup(req) : null;
    const { lives, errors } = await this.openAll(req, profiles, group?.id ?? null);
    const first = await this.sendFirst(lives, req);
    const saved = group ? { ...group, sessionIds: first.started.map((l) => l.info.id) } : null;
    if (saved) {
      this.saveGroup(saved);
    }
    const sessions = first.started.map((l) => l.info);
    return { group: saved, sessions, errors: [...errors, ...first.errors] };
  }

  async send(req: SendRequest) {
    const input: Input = { text: req.text, ...(req.images ? { images: req.images } : {}) };
    const results = await Promise.allSettled(
      req.ids.map(async (id) => {
        const live = await this.ensureLive(id);
        await live.handle?.send(input);
      }),
    );
    const failed = results.flatMap((r, i) =>
      r.status === "rejected" ? [`${req.ids[i]}: ${errorText(r.reason)}`] : [],
    );
    if (failed.length > 0) {
      throw new Error(failed.join("\n"));
    }
  }

  async interrupt(id: string) {
    const { handle } = this.requireLive(id);
    if (!handle) {
      return;
    }
    await withTimeout(
      handle.interrupt(),
      INTERRUPT_TIMEOUT_MS,
      `interrupt timed out after ${INTERRUPT_TIMEOUT_MS / 1000}s; press R (or run \`pan release\`) to reset the session`,
    );
  }

  /** A changed permission mode is stored too, so a later resume keeps it. */
  async configure({ id, ...settings }: ConfigureRequest) {
    const live = await this.ensureLive(id);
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
      this.emit({ type: "session", session: { ...(await this.findInfo(id)), name: name || null } });
    }
    this.listCache = null;
  }

  async runCommand(req: CommandRequest) {
    const live = await this.ensureLive(req.id);
    await live.handle?.runCommand(req.name, req.args ?? "");
  }

  async answer(req: AnswerRequest) {
    await this.requireLive(req.sessionId).handle?.answer(req.promptId, req.optionId, req.text);
  }

  /** With `worktreeCleanup: "delete"`, the session's worktree goes too unless it has changes. */
  async release(id: string) {
    const live = this.requireLive(id);
    await this.releaseLive(live);
    const tree = this.store.worktree(live.info.id);
    if (tree && this.config.worktreeCleanup === "delete" && !this.inUse(tree)) {
      await removeCleanWorktree(tree);
    }
  }

  /** A live session (a handoff's, say) still works in the worktree. */
  private inUse(tree: Worktree) {
    return [...this.live.values()].some((l) => l.info.cwd.startsWith(tree.path));
  }

  async handoff(req: HandoffRequest) {
    const source = await this.contextOf(req.from);
    const tree = await this.restoredWorktree(source.session.id);
    const git = await gitSnapshot(source.session.cwd);
    const target = this.profile(req.to);
    const live = await this.open({
      profile: target,
      cwd: source.session.cwd,
      resume: null,
      permissions: req.permissions ?? source.session.permissions ?? this.config.permissions,
      model: null,
      ephemeral: false,
      readOnly: false,
      groupId: null,
      parentId: source.session.id,
    });
    if (tree) {
      this.store.putWorktree(live.info.id, tree);
    }
    await live.handle?.send({
      text: handoffPrompt({ ...source, git }, target.label, req.instruction),
    });
    return live.info;
  }

  async consult(req: ConsultRequest) {
    const profiles = this.consulted(req.profiles);
    const source = await this.contextOf(req.id);
    const { id, cwd } = source.session;
    const text = req.context === false ? req.question : consultPrompt(source, req.question);
    const turn = req.withTurn ? this.joinTurn(id) : null;
    try {
      const results = await Promise.all(
        profiles.map(async (p) =>
          this.askOne({ profileId: p, cwd, keep: false }, { text }, turn?.signal),
        ),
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
    const spec = {
      profileId: req.profile ?? this.config.askProfile,
      cwd: req.cwd,
      keep: req.keep ?? false,
    };
    return this.askOne(spec, { text, ...(req.images ? { images: req.images } : {}) });
  }

  async keep(id: string) {
    this.store.putMeta({ ...this.keptAsk(id), ephemeral: false });
    this.listCache = null;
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
    this.listCache = null;
  }

  /** Only an ask's saved session, never one the user had listed, may be kept or discarded. */
  private keptAsk(id: string) {
    const meta = this.store.meta(id);
    if (!meta?.ephemeral) {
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

  async profiles() {
    return Promise.resolve(this.config.profiles);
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

  // oxlint-disable-next-line class-methods-use-this -- PanApi method; the version is this process's
  async version() {
    return Promise.resolve(VERSION);
  }

  async pending() {
    return Promise.resolve([...this.live.values()].flatMap((l) => l.pending()));
  }

  /** The native CLI command to continue a session; releases pan's process first so only one drives it. */
  async terminal(id: string): Promise<TerminalCommand> {
    const info = writable(await this.findInfo(id));
    if (this.live.has(info.id)) {
      await this.release(info.id);
    }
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
    await Promise.allSettled([this.awake.disable()]);
    await Promise.allSettled([...this.live.values()].map(async (l) => this.releaseLive(l)));
    await Promise.allSettled(Object.values(this.drivers).map(async (d) => d.dispose()));
    this.store.unclaimAll();
    this.store.close();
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

  private async nativeSessions() {
    if (!this.listCache || Date.now() - this.listCache.at > LIST_TTL_MS) {
      this.listCache = { at: Date.now(), list: this.loadNative() };
    }
    return this.listCache.list;
  }

  private async loadNative() {
    const meta = this.store.allMeta();
    const memory = this.memory();
    const lists = await Promise.all(
      Object.values(this.drivers).map(async (driver) => {
        const sessions = await orEmpty(async () => driver.list());
        return sessions.map((s) => {
          const found = meta.get(`${driver.provider}:${s.nativeId}`) ?? this.ownerMeta(s);
          return nativeInfo(driver.provider, s, found, memory);
        });
      }),
    );
    return lists.flat();
  }

  /** A session found in a claude profile's config dir belongs to that profile even if pan didn't start it. */
  private ownerMeta(session: NativeSession): MetaFields | undefined {
    const profile = this.config.profiles.find(
      (p) => p.provider === "claude" && session.configDir === claudeDir(p),
    );
    return profile
      ? { profile: profile.id, groupId: null, parentId: null, ephemeral: false, permissions: null }
      : undefined;
  }

  /** A session started from another (start_sessions) records it as parent and runs in its mode by default. */
  private lineage(req: StartRequest) {
    const parentId = req.parentId ? this.resolveId(req.parentId) : null;
    const inherited = parentId ? this.store.meta(parentId)?.permissions : null;
    return { parentId, permissions: req.permissions ?? inherited ?? this.config.permissions };
  }

  private resolveId(id: string) {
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

  private requireLive(id: string) {
    const live = this.liveOf(id);
    if (!live) {
      throw new Error(`session ${id} is not attached`);
    }
    return live;
  }

  private async findInfo(id: string): Promise<SessionInfo> {
    const resolved = this.resolveId(id);
    const live = this.live.get(resolved);
    if (live) {
      return live.info;
    }
    const native = await this.nativeSessions();
    const found = native.find((s) => s.id === resolved);
    if (found) {
      return found;
    }
    const { provider, nativeId } = splitId(resolved);
    const meta = this.store.allMeta().get(resolved);
    return nativeInfo(
      provider,
      {
        nativeId,
        title: "",
        lastMessage: "",
        cwd: "",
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
      windows: this.store.allWindows(),
    };
  }

  private async ensureLive(id: string) {
    const resolved = this.resolveId(id);
    await this.closing.get(resolved);
    this.refuseDisposed();
    const live = this.live.get(resolved);
    if (live?.handle) {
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
    await this.restoredWorktree(info.id);
    return this.open({
      profile: this.profile(info.profile),
      cwd: info.cwd,
      resume: info.nativeId,
      permissions: this.store.meta(id)?.permissions ?? this.config.permissions,
      model: null,
      ephemeral: false,
      readOnly: false,
      groupId: info.groupId,
      parentId: info.parentId,
      known: info,
    });
  }

  /** The sessions `start` opens, one per profile; those that failed to open become errors. */
  private async openAll(req: StartRequest, profiles: Profile[], groupId: string | null) {
    const spec = { cwd: req.cwd, resume: null, model: req.model ?? null, ...this.lineage(req) };
    const trees = await this.newWorktrees(req.cwd, profiles);
    const opened = await Promise.allSettled(
      profiles.map(async (profile, i) =>
        this.openNew(
          { ...spec, profile, ephemeral: false, readOnly: false, groupId },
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

  /** The session's worktree, checked out again if `release` removed it. */
  private async restoredWorktree(id: string) {
    const tree = this.store.worktree(id);
    if (tree) {
      await restoreWorktree(tree);
    }
    return tree;
  }

  /** One worktree per new session in `worktree` mode, made one after another so git isn't raced; else none. */
  private async newWorktrees(cwd: string, profiles: Profile[]) {
    const trees: (Worktree | null)[] = [];
    if (this.config.worktree !== "worktree") {
      return trees;
    }
    const at = new Date();
    for (const profile of profiles) {
      trees.push(await createWorktree({ cwd, home: this.config.home, label: profile.id, at }));
    }
    return trees;
  }

  /** A new session, in `tree` when there is one: recorded with it, or, when it fails to open, without it. */
  private async openNew(spec: OpenSpec, tree: Worktree | null) {
    if (!tree) {
      return this.open(spec);
    }
    try {
      const live = await this.open({ ...spec, cwd: tree.cwd });
      this.store.putWorktree(live.info.id, tree);
      return live;
    } catch (error) {
      await removeWorktree(tree);
      throw error;
    }
  }

  private refuseDisposed() {
    if (this.disposed) {
      throw new Error("pan is shutting down");
    }
  }

  private newLive(spec: OpenSpec) {
    const live = new LiveSession(placeholder(spec), (event) => this.fromLive(live, event));
    live.usageHandler((event) => {
      const usage = this.board.merge(event.usage);
      if (usage) {
        this.emit({ type: "usage", usage });
      }
    });
    return live;
  }

  private async open(spec: OpenSpec) {
    this.refuseDisposed();
    const live = this.newLive(spec);
    const leaseId = spec.resume ? `${spec.profile.provider}:${spec.resume}` : null;
    if (leaseId) {
      this.lease(leaseId);
    }
    try {
      await this.attach(live, spec);
    } catch (error) {
      if (leaseId) {
        this.store.unclaim(leaseId);
      }
      throw error;
    }
    this.adopt(live, spec);
    return live;
  }

  private async attach(live: LiveSession, spec: OpenSpec) {
    const driver = this.drivers[spec.profile.provider];
    const bridge = this.bridge && !spec.ephemeral ? this.bridge(live.token) : null;
    const { resume } = spec;
    const seed = resume ? await orEmpty(async () => driver.history(resume, spec.cwd)) : [];
    const ephemeral = spec.ephemeral && !spec.kept;
    const handle = await driver.open({ ...spec, ephemeral, bridge }, (event) => live.apply(event));
    live.activate(handle, seed);
  }

  /** Cross-process guard: the daemon and an in-process CLI run must not both drive one session. */
  private lease(id: string) {
    const holder = this.store.claim(id);
    if (holder !== null) {
      throw new Error(`session ${id} is open in another pan process (pid ${holder})`);
    }
  }

  private adopt(live: LiveSession, spec: OpenSpec) {
    this.live.set(live.info.id, live);
    this.byToken.set(live.token, live);
    this.listCache = null;
    if (!spec.ephemeral) {
      this.store.claim(live.info.id);
    }
    this.store.putMeta({
      id: live.info.id,
      profile: spec.profile.id,
      groupId: spec.groupId,
      parentId: spec.parentId,
      ephemeral: spec.ephemeral,
      createdAt: Date.now(),
      permissions: spec.readOnly ? null : spec.permissions,
    });
  }

  private fromLive(live: LiveSession, event: PanEvent) {
    if (event.type === "session") {
      this.onSession(live, event.session);
    }
    if (event.type === "turn" && event.phase === "ended") {
      this.cancelTurn(event.sessionId);
    }
    if (!live.info.ephemeral || !EPHEMERAL_HIDDEN.has(event.type)) {
      this.emit(event);
    }
  }

  /** What a listing can't tell is kept; a session no longer attached is let go. */
  private onSession(live: LiveSession, session: SessionInfo) {
    if (!session.ephemeral) {
      this.store.putSeen(session.id, session);
    }
    if (session.model && session.context?.windowTokens) {
      this.store.putWindow(session.model, session.context.windowTokens);
    }
    if (!session.attached) {
      this.detach(live);
    }
  }

  /** The session's process exited or was released: forget it and drop its bridge token and lease. */
  private detach(live: LiveSession) {
    const { id } = live.info;
    if (this.closing.has(id)) {
      return;
    }
    if (this.live.get(id) === live) {
      this.live.delete(id);
      this.cancelTurn(id);
    }
    this.byToken.delete(live.token);
    // A reopen of the same session in flight already holds (or is taking) the lease: keep it.
    if (!this.disposed && !live.info.ephemeral && !this.live.has(id) && !this.opening.has(id)) {
      this.store.unclaim(id);
    }
  }

  /** The session stays listed (and leased) until its process is closed; a send meanwhile waits, then resumes it. */
  private async releaseLive(live: LiveSession) {
    const { id } = live.info;
    const closing = this.closing.get(id) ?? this.closeLive(live);
    this.closing.set(id, closing);
    await closing;
  }

  /** Start = open + first message: a session whose first message failed is released and reported as an error. */
  private async sendFirst(lives: LiveSession[], input: Input) {
    const sent = await Promise.allSettled(lives.map(async (l) => l.handle?.send(input)));
    const failed = lives.filter((_, i) => sent[i]?.status === "rejected");
    await Promise.allSettled(failed.map(async (l) => this.releaseLive(l)));
    const errors = sent.flatMap((r, i) =>
      r.status === "rejected" ? [`${lives[i]?.info.profile}: ${errorText(r.reason)}`] : [],
    );
    return { started: lives.filter((l) => !failed.includes(l)), errors };
  }

  private async closeLive(live: LiveSession) {
    const error = await closeQuietly(live.handle);
    live.apply({ type: "exit", error });
    this.closing.delete(live.info.id);
    this.detach(live);
  }

  private async contextOf(id: string): Promise<ContextSource> {
    const detail = await this.detail(id);
    return { session: detail.session, items: detail.items, budget: this.config.handoffChars };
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

  private async openAsk({ profileId, cwd, keep }: AskSpec) {
    return this.open({
      profile: this.profile(profileId),
      cwd,
      kept: keep,
      resume: null,
      permissions: "auto",
      model: null,
      ephemeral: true,
      readOnly: true,
      groupId: null,
      parentId: null,
    });
  }

  /** An abort releases the ephemeral session at once: the race keeps a send or turn wait in flight from holding it. */
  private async askOne(spec: AskSpec, input: Input, signal?: AbortSignal): Promise<AskResult> {
    let live: LiveSession | null = null;
    try {
      signal?.throwIfAborted();
      live = await this.openAsk(spec);
      signal?.throwIfAborted();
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
      return await runAgyImg(live, spec, req.aspectRatio ?? this.config.img.aspectRatio);
    } catch (error) {
      return { model: profile.id, path: null, error: errorText(error) };
    } finally {
      if (live?.handle) {
        await this.releaseLive(live);
      }
    }
  }
}
