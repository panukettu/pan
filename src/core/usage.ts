import { openRouterUsage, failedReport, zaiUsage } from "../providers/keyed.ts";
import type { Driver, Profile, ProviderId, UsageReport, UsageWindow } from "../types.ts";
import { expandEnv, isIsolated, ownClaudeDir } from "./config.ts";

const TTL_MS = 60_000;

type Fetcher = (refresh: boolean) => Promise<UsageReport>;

async function fetchReport(source: string, fetcher: Fetcher, refresh: boolean) {
  try {
    return await fetcher(refresh);
  } catch (error) {
    return failedReport(source, source, error);
  }
}

/** Live windows that arrived while a fetch ran; they are newer than what it returns. */
interface LiveWindows {
  windows: Map<string, UsageWindow>;
  at: number;
}

interface InflightFetch {
  promise: Promise<UsageReport>;
  refresh: boolean;
  gen: number;
  live: LiveWindows;
}

interface LoadSpec {
  source: string;
  fetcher: Fetcher;
  refresh: boolean;
  gen: number;
  live: LiveWindows;
}

function windowRank(label: string) {
  if (label === "7d") {
    return 0;
  }
  if (label === "5h") {
    return 1;
  }
  if (label.endsWith("· 7d")) {
    return 2;
  }
  if (label.endsWith("· 5h")) {
    return 3;
  }
  return 4;
}

function orderUsageWindows(windows: UsageWindow[]) {
  return windows.toSorted((a, b) => windowRank(a.label) - windowRank(b.label));
}

function ordered(report: UsageReport): UsageReport {
  return { ...report, windows: orderUsageWindows(report.windows) };
}

function overlayWindows(report: UsageReport, live: LiveWindows) {
  if (live.windows.size === 0 || report.error) {
    return ordered(report);
  }
  const windows = new Map(report.windows.map((w) => [w.label, w]));
  for (const [label, window] of live.windows) {
    windows.set(label, window);
  }
  return {
    ...report,
    windows: orderUsageWindows([...windows.values()]),
    fetchedAt: Math.max(report.fetchedAt, live.at),
  };
}

/** Usage per source: one per provider, per claude config dir and per key. Cached briefly. */
export class UsageBoard {
  private readonly cache = new Map<string, UsageReport>();
  /** when each source was last fetched whole; live snapshots update the cache without counting as a fetch */
  private readonly fetchedAt = new Map<string, number>();
  private readonly fetchers = new Map<string, Fetcher>();
  private readonly inflight = new Map<string, InflightFetch>();
  private readonly generations = new Map<string, number>();
  /** profiles on an Anthropic account by id: their live snapshots update their account's source */
  private readonly accounts = new Map<string, Profile>();

  constructor(profiles: Profile[], drivers: Record<ProviderId, Driver>) {
    for (const profile of profiles) {
      const fetcher = fetcherFor(profile, drivers[profile.provider]);
      const source = sourceOf(profile);
      if (fetcher && !this.fetchers.has(source)) {
        this.fetchers.set(source, fetcher);
      }
      if (onClaudeAccount(profile)) {
        this.accounts.set(profile.id, profile);
      }
    }
  }

  async all(refresh: boolean) {
    const sources = [...this.fetchers.keys()];
    return Promise.all(sources.map(async (source) => this.get(source, refresh)));
  }

  /** Merge a live snapshot tagged with its profile id (Claude Code's rate-limit event) into its account's source. */
  merge(report: UsageReport) {
    const profile = this.accounts.get(report.source);
    if (!profile) {
      return null;
    }
    const source = sourceOf(profile);
    const current = this.cache.get(source);
    const windows = new Map((current?.windows ?? []).map((w) => [w.label, w]));
    for (const window of report.windows) {
      windows.set(window.label, window);
    }
    const merged = {
      ...(current ?? report),
      source,
      label: current?.label ?? source,
      windows: orderUsageWindows([...windows.values()]),
      fetchedAt: report.fetchedAt,
      error: null,
    };
    this.recordMerged(source, report);
    this.cache.set(source, merged);
    return merged;
  }

  private recordMerged(source: string, report: UsageReport) {
    const running = this.inflight.get(source);
    if (!running) {
      return;
    }
    for (const window of report.windows) {
      running.live.windows.set(window.label, window);
    }
    running.live.at = Math.max(running.live.at, report.fetchedAt);
  }

  private nextGen(source: string) {
    const gen = (this.generations.get(source) ?? 0) + 1;
    this.generations.set(source, gen);
    return gen;
  }

  private freshCache(source: string, refresh: boolean) {
    const cached = this.cache.get(source);
    const age = Date.now() - (this.fetchedAt.get(source) ?? 0);
    return cached && !cached.error && !refresh && age < TTL_MS ? cached : null;
  }

  private async get(source: string, refresh: boolean) {
    const cached = this.freshCache(source, refresh);
    if (cached) {
      return cached;
    }
    const running = this.inflight.get(source);
    if (running && (!refresh || running.refresh)) {
      return running.promise;
    }
    const fetcher = this.fetchers.get(source);
    if (!fetcher) {
      throw new Error(`no usage source ${source}`);
    }
    return this.startLoad(source, fetcher, refresh);
  }

  private async startLoad(source: string, fetcher: Fetcher, refresh: boolean) {
    const gen = this.nextGen(source);
    const live = { windows: new Map<string, UsageWindow>(), at: 0 };
    const promise = this.load({ source, fetcher, refresh, gen, live });
    this.inflight.set(source, { promise, refresh, gen, live });
    return promise;
  }

  private keepWindowsOnError(source: string, report: UsageReport) {
    const prev = this.cache.get(source);
    if (!report.error || !prev || prev.windows.length === 0) {
      return report;
    }
    return { ...prev, error: report.error };
  }

  private async load(spec: LoadSpec) {
    try {
      const fetched = await fetchReport(spec.source, spec.fetcher, spec.refresh);
      const report = overlayWindows(this.keepWindowsOnError(spec.source, fetched), spec.live);
      if (this.generations.get(spec.source) === spec.gen) {
        this.cache.set(spec.source, report);
        this.fetchedAt.set(spec.source, fetched.error ? 0 : fetched.fetchedAt);
      }
      return report;
    } finally {
      if (this.inflight.get(spec.source)?.gen === spec.gen) {
        this.inflight.delete(spec.source);
      }
    }
  }
}

/** A claude profile signed in to an Anthropic account, the one its config dir holds. */
function onClaudeAccount(profile: Profile) {
  return profile.provider === "claude" && !isIsolated(profile);
}

/** The default claude config dir's account is `claude`, whichever profiles use it; any other source is its profile's. */
function sourceOf(profile: Profile) {
  return onClaudeAccount(profile) && !ownClaudeDir(profile) ? "claude" : profile.id;
}

function keyOf(profile: Profile) {
  return expandEnv(profile.env?.["ANTHROPIC_AUTH_TOKEN"] ?? "");
}

function fetcherFor(profile: Profile, driver: Driver): Fetcher | null {
  const base = profile.env?.["ANTHROPIC_BASE_URL"] ?? "";
  if (base.includes("z.ai")) {
    return async () => zaiUsage(keyOf(profile));
  }
  if (base.includes("openrouter.ai")) {
    return async () => openRouterUsage(keyOf(profile));
  }
  if (onClaudeAccount(profile)) {
    const source = sourceOf(profile);
    return async (refresh) => ({
      ...(await driver.usage(profile, refresh)),
      source,
      label: source,
    });
  }
  if (profile.id !== profile.provider) {
    return null;
  }
  return async (refresh) => driver.usage(profile, refresh);
}
