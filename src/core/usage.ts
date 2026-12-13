import { openRouterUsage, failedReport, zaiUsage } from "../providers/keyed.ts";
import type { Driver, Profile, ProviderId, UsageReport } from "../types.ts";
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

interface InflightFetch {
  promise: Promise<UsageReport>;
  refresh: boolean;
}

/** Usage per source: one per provider, per claude config dir and per key. Cached briefly. */
export class UsageBoard {
  private readonly cache = new Map<string, UsageReport>();
  private readonly fetchers = new Map<string, Fetcher>();
  private readonly inflight = new Map<string, InflightFetch>();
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
      windows: [...windows.values()],
      fetchedAt: report.fetchedAt,
      error: null,
    };
    this.cache.set(source, merged);
    return merged;
  }

  private freshCache(source: string, refresh: boolean) {
    const cached = this.cache.get(source);
    return cached && !cached.error && !refresh && Date.now() - cached.fetchedAt < TTL_MS
      ? cached
      : null;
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
    const promise = this.load(source, fetcher, refresh, () => {
      if (this.inflight.get(source)?.promise === promise) {
        this.inflight.delete(source);
      }
    });
    this.inflight.set(source, { promise, refresh });
    return promise;
  }

  private keepWindowsOnError(source: string, report: UsageReport) {
    const prev = this.cache.get(source);
    if (!report.error || !prev || prev.windows.length === 0) {
      return report;
    }
    return { ...prev, error: report.error };
  }

  private async load(source: string, fetcher: Fetcher, refresh: boolean, clear: () => void) {
    try {
      const report = this.keepWindowsOnError(source, await fetchReport(source, fetcher, refresh));
      this.cache.set(source, report);
      return report;
    } finally {
      clear();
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
