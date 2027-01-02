import { expandAll } from "../shared/modes.ts";
import type {
  Config,
  HandoffWorkers,
  Listener,
  OrchestrateRequest,
  OrchestratorPolicy,
  PanEvent,
  PermissionMode,
  Profile,
  WaitEntry,
  WaitMode,
  WaitRequest,
  WaitResult,
} from "../types.ts";
import type { LiveSession } from "./live.ts";
import type { Store } from "./store.ts";

export interface ResolvedOrchestrate {
  profile: Profile;
  model: string | null;
  effort: string | null;
  permissions: PermissionMode;
  policy: OrchestratorPolicy;
}

export interface WaitRegistration {
  wake: AbortSignal;
  leave: (deliveredIds?: string[]) => void;
}

export interface WaitHost {
  resolveId: (id: string) => string;
  liveOf: (id: string) => LiveSession | undefined;
  exitedOf: (id: string) => WaitEntry | undefined;
  isOpening: (id: string) => boolean;
  fallbackEntry: (id: string) => Promise<WaitEntry>;
  subscribe: (listener: Listener) => () => void;
  joinTurn?: (callerId: string) => { signal: AbortSignal; leave: () => void };
  registerWait?: (callerId: string, ids: string[]) => WaitRegistration;
}

const DEFAULT_WAIT_SEC = 300;
const MAX_WAIT_SEC = 600;

function requireMaxAgents(value: number) {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`maxAgents must be an integer >= 1, got ${value}`);
  }
  return value;
}

export function validateAllowed(allowed: string[] | undefined, profiles: Profile[]) {
  if (!allowed) {
    return null;
  }
  const known = new Set(profiles.map((p) => p.id));
  const expanded = expandAll(allowed);
  if (expanded.length === 0) {
    throw new Error("allowedProfiles must name at least one profile");
  }
  const bad = expanded.filter((p) => !known.has(p));
  if (bad.length > 0) {
    throw new Error(`unknown allowedProfiles: ${bad.join(", ")}`);
  }
  return expanded;
}

export function defaultOrchestratorPolicy(config: Config): OrchestratorPolicy {
  const { maxAgents, allowedProfiles, worktree } = config.panchestrator;
  return {
    maxAgents,
    allowedProfiles: allowedProfiles ? expandAll(allowedProfiles) : null,
    worktree,
  };
}

function inheritedSetting(
  explicit: string | null | undefined,
  fallback: string | undefined,
  sameProfile: boolean,
) {
  if (explicit !== undefined) {
    return explicit;
  }
  return sameProfile ? (fallback ?? null) : null;
}

/** Resolve orchestrator profile/model/effort/permissions/policy; overriding profile drops default model & effort. */
export function resolveOrchestrate(
  config: Config,
  req: OrchestrateRequest,
  lookup: (id: string) => Profile,
): ResolvedOrchestrate {
  const base = config.panchestrator;
  const profile = lookup(req.profile ?? base.profile);
  const same = profile.id === base.profile;
  const maxAgents = requireMaxAgents(req.maxAgents ?? base.maxAgents);
  const allowedProfiles = validateAllowed(
    req.allowedProfiles ?? base.allowedProfiles,
    config.profiles,
  );
  return {
    profile,
    model: inheritedSetting(req.model, base.model, same),
    effort: inheritedSetting(req.effort, base.effort, same),
    permissions: req.permissions ?? base.permissions ?? config.permissions,
    policy: { maxAgents, allowedProfiles, worktree: base.worktree },
  };
}

/** Walk `parentId` ancestors (cycle-safe) to find the governing orchestrator session id, or null. */
export function orchestratorRoot(
  startId: string | null,
  live: Map<string, LiveSession>,
  store: Store,
): string | null {
  const seen = new Set<string>();
  let current = startId;
  while (current && !seen.has(current)) {
    seen.add(current);
    const liveInfo = live.get(current)?.info;
    const meta = liveInfo ?? store.meta(current);
    if (!meta) {
      return null;
    }
    if (meta.orchestrator) {
      return current;
    }
    current = meta.parentId;
  }
  return null;
}

/** Every attached live session whose ancestor chain includes `rootId`. */
export function attachedDescendants(
  rootId: string,
  live: Map<string, LiveSession>,
  store: Store,
): LiveSession[] {
  const result: LiveSession[] = [];
  for (const session of live.values()) {
    const parent = session.info.parentId;
    if (parent && orchestratorRoot(parent, live, store) === rootId) {
      result.push(session);
    }
  }
  return result;
}

export function transferredPolicy(
  policy: OrchestratorPolicy,
  fromProfile: string,
  toProfile: string,
  workers: HandoffWorkers,
): OrchestratorPolicy {
  if (workers === "none" || !policy.allowedProfiles) {
    return policy;
  }
  const swapped = policy.allowedProfiles.map((p) => (p === fromProfile ? toProfile : p));
  if (!swapped.includes(toProfile)) {
    swapped.push(toProfile);
  }
  return { ...policy, allowedProfiles: [...new Set(swapped)] };
}

function depthFrom(
  id: string,
  rootId: string,
  live: Map<string, LiveSession>,
  store: Store,
): number {
  const seen = new Set<string>();
  let current: string | null = id;
  let depth = 0;
  while (current && current !== rootId && !seen.has(current)) {
    seen.add(current);
    depth += 1;
    current = (live.get(current)?.info ?? store.meta(current))?.parentId ?? null;
  }
  return depth;
}

export interface HandoffTargetSpec {
  attached: LiveSession[];
  rootId: string;
  live: Map<string, LiveSession>;
  store: Store;
  fromProfile: string;
  toProfile: string;
  workers: HandoffWorkers;
}

export function handoffWorkerTargets(spec: HandoffTargetSpec): LiveSession[] {
  const { attached, rootId, live, store, fromProfile, toProfile, workers } = spec;
  if (workers === "none") {
    return [];
  }
  return attached
    .filter((w) => {
      if (w.info.transcriptOnly || w.info.profile === toProfile) {
        return false;
      }
      return workers === "all" || w.info.profile === fromProfile;
    })
    .toSorted(
      (a, b) =>
        depthFrom(a.info.id, rootId, live, store) - depthFrom(b.info.id, rootId, live, store),
    );
}

/** Validate `profiles` against an orchestrator's `allowedProfiles` and `maxAgents` (incl. in-flight reservations). */
export function checkOrchestratorSpawn(
  profiles: Profile[],
  policy: OrchestratorPolicy,
  active: LiveSession[],
  reserved: number,
  hidden: (id: string) => boolean,
) {
  if (policy.allowedProfiles) {
    const allowed = new Set(policy.allowedProfiles);
    const forbidden = profiles.filter((p) => !allowed.has(p.id)).map((p) => p.id);
    if (forbidden.length > 0) {
      throw new Error(
        `profile(s) not in allowedProfiles (${policy.allowedProfiles.join(", ")}): ${forbidden.join(", ")}`,
      );
    }
  }
  if (active.length + reserved + profiles.length > policy.maxAgents) {
    const ids = active
      .filter((l) => !hidden(l.info.id))
      .map((l) => `${l.info.id} (${l.info.state})`)
      .join(", ");
    throw new Error(
      `maxAgents limit (${policy.maxAgents}) reached (${active.length + reserved} active: ${ids || "starting"}); release finished workers with release_session first`,
    );
  }
}

export function liveEntry(live: LiveSession): WaitEntry {
  return {
    id: live.info.id,
    profile: live.info.profile,
    state: live.info.state,
    attached: live.info.attached,
    reply: live.lastReply(),
    error: live.lastError(),
    prompt: live.pendingSummary(),
  };
}

function isSettled(id: string, host: WaitHost, initiallyWaiting: Set<string>) {
  if (host.isOpening(id)) {
    return false;
  }
  const live = host.liveOf(id);
  if (!live) {
    return true;
  }
  const { state } = live.info;
  if (state === "waiting") {
    return !initiallyWaiting.has(id) && live.pendingSummary() !== null;
  }
  return !live.isInFlight() && state !== "starting" && state !== "running";
}

function isDone(ids: string[], mode: WaitMode, host: WaitHost, initiallyWaiting: Set<string>) {
  return mode === "any"
    ? ids.some((id) => isSettled(id, host, initiallyWaiting))
    : ids.every((id) => isSettled(id, host, initiallyWaiting));
}

async function entryFor(id: string, host: WaitHost): Promise<WaitEntry> {
  const live = host.liveOf(id);
  if (live) {
    return liveEntry(live);
  }
  return host.exitedOf(id) ?? host.fallbackEntry(id);
}

function clampTimeoutMs(timeoutSec: number | undefined) {
  const sec = timeoutSec ?? DEFAULT_WAIT_SEC;
  if (!Number.isFinite(sec) || sec <= 0) {
    throw new Error(`timeoutSec must be a positive number, got ${String(timeoutSec)}`);
  }
  return Math.min(sec, MAX_WAIT_SEC) * 1000;
}

function clearWaitingIfChanged(event: PanEvent, initiallyWaiting: Set<string>) {
  if (event.type === "session" && event.session.state !== "waiting") {
    initiallyWaiting.delete(event.session.id);
  }
  if (event.type === "turn" && event.phase === "ended") {
    initiallyWaiting.delete(event.sessionId);
  }
}

interface WaitOutcome {
  timedOut: boolean;
  interrupted: boolean;
  aborted: Error | null;
}

interface WaitSignals {
  abort: AbortSignal | undefined;
  wake: AbortSignal | undefined;
}

interface WaitSpec {
  ids: string[];
  mode: WaitMode;
  timeoutMs: number;
  initiallyWaiting: Set<string>;
}

function abortError(reason: unknown): Error {
  if (reason instanceof Error) {
    return reason;
  }
  return new Error(typeof reason === "string" ? reason : "aborted");
}

function bindSignal(signal: AbortSignal | undefined, onFire: () => void) {
  if (!signal) {
    return null;
  }
  if (signal.aborted) {
    onFire();
    return null;
  }
  signal.addEventListener("abort", onFire, { once: true });
  return () => signal.removeEventListener("abort", onFire);
}

const DONE_OUTCOME: WaitOutcome = { timedOut: false, interrupted: false, aborted: null };
const TIMEOUT_OUTCOME: WaitOutcome = { timedOut: true, interrupted: false, aborted: null };
const WAKE_OUTCOME: WaitOutcome = { timedOut: false, interrupted: true, aborted: null };

function abortedOutcome(reason: unknown): WaitOutcome {
  return { timedOut: false, interrupted: false, aborted: abortError(reason) };
}

function bindWait(
  spec: WaitSpec,
  host: WaitHost,
  signals: WaitSignals,
  resolve: (outcome: WaitOutcome) => void,
) {
  let finished = false;
  let unbindAbort: (() => void) | null = null;
  let unbindWake: (() => void) | null = null;
  const finish = (outcome: WaitOutcome) => {
    if (finished) {
      return;
    }
    finished = true;
    clearTimeout(timer);
    off();
    unbindAbort?.();
    unbindWake?.();
    resolve(outcome);
  };
  const off = host.subscribe((event) => {
    clearWaitingIfChanged(event, spec.initiallyWaiting);
    if (isDone(spec.ids, spec.mode, host, spec.initiallyWaiting)) {
      finish(DONE_OUTCOME);
    }
  });
  const timer = setTimeout(() => finish(TIMEOUT_OUTCOME), spec.timeoutMs);
  unbindAbort = bindSignal(signals.abort, () => finish(abortedOutcome(signals.abort?.reason)));
  if (!finished) {
    unbindWake = bindSignal(signals.wake, () => finish(WAKE_OUTCOME));
  }
}

async function awaitCondition(
  spec: WaitSpec,
  host: WaitHost,
  signals: WaitSignals,
): Promise<WaitOutcome> {
  if (isDone(spec.ids, spec.mode, host, spec.initiallyWaiting)) {
    return DONE_OUTCOME;
  }
  return new Promise<WaitOutcome>((resolve) => {
    bindWait(spec, host, signals, resolve);
  });
}

function combineSignals(a: AbortSignal | undefined, b: unknown) {
  const external = b instanceof AbortSignal ? b : undefined;
  if (a && external) {
    return AbortSignal.any([a, external]);
  }
  return a ?? external;
}

function resolvedIds(raw: string[], callerId: string | null, host: WaitHost) {
  if (raw.length === 0) {
    throw new Error("wait requires at least one session id");
  }
  const ids = [...new Set(raw.map((id) => host.resolveId(id)))];
  if (callerId && ids.includes(callerId)) {
    throw new Error(`cannot wait on your own session (${callerId})`);
  }
  return ids;
}

function makeWaitResult(entries: WaitEntry[], outcome: WaitOutcome): WaitResult {
  return {
    entries,
    timedOut: outcome.timedOut,
    ...(outcome.interrupted ? { interrupted: true } : {}),
  };
}

function buildWaitSpec(req: WaitRequest, ids: string[], host: WaitHost): WaitSpec {
  return {
    ids,
    mode: req.mode ?? "all",
    timeoutMs: clampTimeoutMs(req.timeoutSec),
    initiallyWaiting: new Set(ids.filter((id) => host.liveOf(id)?.info.state === "waiting")),
  };
}

function attachCaller(caller: string | null, ids: string[], host: WaitHost) {
  const turn = caller ? host.joinTurn?.(caller) : undefined;
  const reg = caller ? host.registerWait?.(caller, ids) : undefined;
  let left = false;
  return {
    turnSignal: turn?.signal,
    wakeSignal: reg?.wake,
    leave: (deliveredIds?: string[]) => {
      if (left) {
        return;
      }
      left = true;
      reg?.leave(deliveredIds);
      turn?.leave();
    },
  };
}

export async function waitForSessions(
  req: WaitRequest,
  host: WaitHost,
  signal?: AbortSignal,
): Promise<WaitResult> {
  const caller = req.callerId ? host.resolveId(req.callerId) : null;
  const ids = resolvedIds(req.ids, caller, host);
  const spec = buildWaitSpec(req, ids, host);
  const handle = attachCaller(caller, ids, host);
  try {
    const signals: WaitSignals = {
      abort: combineSignals(handle.turnSignal, signal),
      wake: handle.wakeSignal,
    };
    const outcome = await awaitCondition(spec, host, signals);
    if (outcome.aborted) {
      throw outcome.aborted;
    }
    handle.leave(ids.filter((id) => isSettled(id, host, spec.initiallyWaiting)));
    return makeWaitResult(await Promise.all(ids.map(async (id) => entryFor(id, host))), outcome);
  } finally {
    handle.leave();
  }
}
