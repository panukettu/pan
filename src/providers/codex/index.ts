import { profileEnv } from "../../core/config.ts";
import type { Driver, NativeSession, Profile, UsageReport, UsageWindow } from "../../types.ts";
import { CodexHost } from "./host.ts";
import { threadItems, threadTitle } from "./items.ts";
import type { GetAccountRateLimitsResponse } from "./protocol/v2/GetAccountRateLimitsResponse.ts";
import type { RateLimitWindow } from "./protocol/v2/RateLimitWindow.ts";
import type { Thread } from "./protocol/v2/Thread.ts";
import type { ThreadDeleteResponse } from "./protocol/v2/ThreadDeleteResponse.ts";
import type { ThreadListResponse } from "./protocol/v2/ThreadListResponse.ts";
import type { ThreadReadResponse } from "./protocol/v2/ThreadReadResponse.ts";
import type { ThreadSourceKind } from "./protocol/v2/ThreadSourceKind.ts";
import { CodexSession } from "./session.ts";
import { codexHome, listStoredThreads } from "./store.ts";

const PAGE_SIZE = 200;
/** Safety stop for `thread/list` pagination (PAGE_SIZE × MAX_PAGES threads). */
const MAX_PAGES = 50;
const SOURCE_KINDS: ThreadSourceKind[] = ["cli", "vscode", "exec", "appServer"];
const MINUTES_PER_HOUR = 60;
const MINUTES_PER_DAY = 1440;

function windowLabel(minutes: number | null) {
  if (!minutes) {
    return "window";
  }
  if (minutes >= MINUTES_PER_DAY) {
    return `${Math.round(minutes / MINUTES_PER_DAY)}d`;
  }
  return `${Math.round(minutes / MINUTES_PER_HOUR)}h`;
}

function toWindow(window: RateLimitWindow | null): UsageWindow[] {
  if (!window) {
    return [];
  }
  return [
    {
      label: windowLabel(window.windowDurationMins),
      usedPercent: window.usedPercent,
      resetsAt: window.resetsAt ? window.resetsAt * 1000 : null,
    },
  ];
}

function usageReport(response: GetAccountRateLimitsResponse): UsageReport {
  const limits = response.rateLimits;
  const { credits } = limits;
  const balance = credits?.hasCredits ? `credits ${credits.balance}` : null;
  return {
    source: "codex",
    label: "Codex",
    windows: [...toWindow(limits.primary), ...toWindow(limits.secondary)],
    note: [limits.planType, balance].filter(Boolean).join(" · ") || null,
    error: null,
    fetchedAt: Date.now(),
  };
}

export type ListHost = Pick<CodexHost, "request">;

function nativeOf(thread: Thread): NativeSession {
  return {
    nativeId: thread.id,
    title: threadTitle(thread),
    lastMessage: "",
    cwd: thread.cwd,
    updatedAt: thread.updatedAt * 1000,
    model: thread.model,
    effort: thread.reasoningEffort,
    context: null,
    busyElsewhere: false,
  };
}

async function listPage(host: ListHost, cursor: string | null) {
  return host.request<ThreadListResponse>("thread/list", {
    limit: PAGE_SIZE,
    sortKey: "updated_at",
    sourceKinds: SOURCE_KINDS,
    cursor,
  });
}

/** Every thread, following `nextCursor`, so threads past the first page can be listed and resumed. */
export async function listThreads(host: ListHost): Promise<NativeSession[]> {
  const sessions: NativeSession[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const response: ThreadListResponse = await listPage(host, cursor);
    sessions.push(...response.data.map(nativeOf));
    if (!response.nextCursor || seen.has(response.nextCursor)) {
      break;
    }
    seen.add(response.nextCursor);
    cursor = response.nextCursor;
  }
  return sessions;
}

async function readThread(host: CodexHost, threadId: string) {
  const response = await host.request<ThreadReadResponse>("thread/read", {
    threadId,
    includeTurns: true,
  });
  return threadItems(response.thread);
}

async function readUsage(host: CodexHost) {
  const response = await host.request<GetAccountRateLimitsResponse>(
    "account/rateLimits/read",
    undefined,
  );
  return usageReport(response);
}

export interface CodexDriverOptions {
  /** builds the host for an env; tests pass a fake */
  host?: (env: Record<string, string>) => CodexHost;
  /** codex home directory holding `state_*.sqlite` */
  codexHome?: string;
  /** configured default codex profile so its env applies to the default host */
  profile?: Profile;
}

function usageExpired(report: UsageReport) {
  const now = Date.now();
  return report.windows.some((w) => w.resetsAt !== null && w.resetsAt <= now);
}

async function readCachedUsage(
  host: CodexHost,
  profileId: string,
  cache: Map<string, UsageReport>,
  refresh: boolean,
) {
  const cached = cache.get(profileId);
  if (!refresh && !host.isRunning() && cached && !cached.error && !usageExpired(cached)) {
    return cached;
  }
  const report = await readUsage(host);
  cache.set(profileId, report);
  return report;
}

export function codexDriver(options: CodexDriverOptions = {}): Driver {
  const makeHost = options.host ?? ((env) => new CodexHost(env));
  const hosts = new Map<string, CodexHost>();
  const cachedUsage = new Map<string, UsageReport>();
  const hostFor = (profile: Profile) => {
    const host = hosts.get(profile.id) ?? makeHost(profileEnv(profile));
    hosts.set(profile.id, host);
    return host;
  };
  const defaultProfile = options.profile ?? { id: "codex", provider: "codex" };
  const defaultHost = hostFor(defaultProfile);
  const storeHome = options.codexHome ?? codexHome(profileEnv(defaultProfile));
  return {
    provider: "codex",
    list: async () => listStoredThreads(storeHome) ?? listThreads(defaultHost),
    history: async (nativeId) => readThread(defaultHost, nativeId),
    open: async (opts, sink) => {
      const session = new CodexSession(hostFor(opts.profile), sink);
      await session.open(opts);
      return session;
    },
    usage: async (profile, refresh = false) =>
      readCachedUsage(hostFor(profile), profile.id, cachedUsage, refresh),
    remove: async (nativeId, profile) => {
      await hostFor(profile).request<ThreadDeleteResponse>("thread/delete", { threadId: nativeId });
    },
    terminal: (nativeId, profile) => ["codex", "resume", nativeId, ...(profile.args ?? [])],
    dispose: async () => {
      await Promise.all([...hosts.values()].map(async (h) => h.dispose()));
    },
  };
}
