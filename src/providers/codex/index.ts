import { profileEnv } from "../../core/config.ts";
import type {
  Driver,
  Item,
  NativeListMode,
  NativeSearch,
  NativeSession,
  Profile,
  UsageReport,
  UsageWindow,
} from "../../types.ts";
import { CodexHost } from "./host.ts";
import { threadItems, threadTitle } from "./items.ts";
import type { GetAccountRateLimitsResponse } from "./protocol/v2/GetAccountRateLimitsResponse.ts";
import type { RateLimitWindow } from "./protocol/v2/RateLimitWindow.ts";
import type { Thread } from "./protocol/v2/Thread.ts";
import type { ThreadDeleteResponse } from "./protocol/v2/ThreadDeleteResponse.ts";
import type { ThreadListResponse } from "./protocol/v2/ThreadListResponse.ts";
import type { ThreadReadResponse } from "./protocol/v2/ThreadReadResponse.ts";
import type { ThreadSourceKind } from "./protocol/v2/ThreadSourceKind.ts";
import { searchStoredThreads } from "./search.ts";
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
  profiles?: Profile[];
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

export interface ProfileDriver extends Driver {
  history: (nativeId: string, cwd: string, profile?: Profile) => Promise<Item[]>;
}

class CodexHosts {
  private readonly hosts = new Map<string, CodexHost>();
  private readonly homes = new Map<string, Profile>();
  private readonly makeHost: (env: Record<string, string>) => CodexHost;
  private readonly primary: Profile;
  private readonly owners = new Map<string, Profile>();

  constructor(options: CodexDriverOptions) {
    this.makeHost = options.host ?? ((env) => new CodexHost(env));
    const profiles = options.profiles ?? [];
    this.primary = profiles.find((p) => p.id === "codex") ??
      profiles[0] ?? { id: "codex", provider: "codex" };
    this.homes.set(options.codexHome ?? codexHome(profileEnv(this.primary)), this.primary);
    this.addHomes(profiles);
  }

  private addHomes(profiles: Profile[]) {
    for (const profile of profiles) {
      const home = codexHome(profileEnv(profile));
      if (profile !== this.primary && !this.homes.has(home)) {
        this.homes.set(home, profile);
      }
    }
  }

  hostFor(profile: Profile, isolated = false) {
    if (isolated) {
      return this.makeHost(profileEnv(profile));
    }
    const host = this.hosts.get(profile.id) ?? this.makeHost(profileEnv(profile));
    this.hosts.set(profile.id, host);
    return host;
  }

  private async listHome(home: string, profile: Profile, mode: NativeListMode) {
    const threads =
      listStoredThreads(home) ??
      (mode === "storeOnly" ? [] : await listThreads(this.hostFor(profile)));
    return { threads, profile };
  }

  async list(mode: NativeListMode = "withFallback") {
    const lists = await Promise.allSettled(
      [...this.homes].map(async ([home, profile]) => this.listHome(home, profile, mode)),
    );
    this.owners.clear();
    return lists.flatMap((list) => {
      if (list.status === "rejected") {
        return [];
      }
      const { threads, profile } = list.value;
      return threads.map((thread) => {
        this.owners.set(thread.nativeId, profile);
        return profile.id === "codex" ? thread : { ...thread, profile: profile.id };
      });
    });
  }

  async history(nativeId: string, profile?: Profile) {
    const owner = profile ?? this.owners.get(nativeId) ?? this.primary;
    return readThread(this.hostFor(owner), nativeId);
  }

  async search(search: NativeSearch) {
    const lists = await Promise.all(
      [...this.homes].map(async ([home, profile]) => {
        const nativeIds = search.nativeIds.filter(
          (id) => (this.owners.get(id) ?? profile) === profile,
        );
        return searchStoredThreads(home, { ...search, nativeIds });
      }),
    );
    return lists.flat();
  }

  async dispose() {
    await Promise.all([...this.hosts.values()].map(async (h) => h.dispose()));
  }
}

export function codexDriver(options: CodexDriverOptions = {}): ProfileDriver {
  const hosts = new CodexHosts(options);
  const cachedUsage = new Map<string, UsageReport>();
  return {
    provider: "codex",
    list: async (mode) => hosts.list(mode),
    history: async (nativeId, _cwd, profile) => hosts.history(nativeId, profile),
    search: async (search) => hosts.search(search),
    open: async (opts, sink) => {
      const session = new CodexSession(hosts.hostFor(opts.profile, Boolean(opts.appMcp)), sink);
      await session.open(opts);
      return session;
    },
    usage: async (profile, refresh = false) =>
      readCachedUsage(hosts.hostFor(profile), profile.id, cachedUsage, refresh),
    remove: async (nativeId, profile) => {
      await hosts
        .hostFor(profile)
        .request<ThreadDeleteResponse>("thread/delete", { threadId: nativeId });
    },
    terminal: (nativeId, profile) => ["codex", "resume", nativeId, ...(profile.args ?? [])],
    dispose: async () => hosts.dispose(),
  };
}
