import { openRouterUsage, failedReport, zaiUsage } from "../providers/keyed.ts";
import type { Driver, Profile, ProviderId, UsageReport } from "../types.ts";
import { expandEnv } from "./config.ts";

const TTL_MS = 60_000;
/** The report Claude Code's live rate-limit events update. */
const LIVE_SOURCE: ProviderId = "claude";

type Fetcher = () => Promise<UsageReport>;

async function fetchReport(source: string, fetcher: Fetcher) {
  try {
    return await fetcher();
  } catch (error) {
    return failedReport(source, source, error);
  }
}

/** Usage per source; one source per provider plus the key-based ones. Cached briefly. */
export class UsageBoard {
  private readonly cache = new Map<string, UsageReport>();
  private readonly fetchers = new Map<string, Fetcher>();
  private readonly inflight = new Map<string, Promise<UsageReport>>();
  /** ids of the profiles whose live snapshots update LIVE_SOURCE: those on the default account */
  private readonly liveProfiles = new Set<string>();

  constructor(profiles: Profile[], drivers: Record<ProviderId, Driver>) {
    for (const profile of profiles) {
      const fetcher = fetcherFor(profile, drivers[profile.provider]);
      const source = profile.id === profile.provider ? profile.provider : profile.id;
      if (fetcher && !this.fetchers.has(source)) {
        this.fetchers.set(source, fetcher);
      }
      if (onDefaultClaudeAccount(profile)) {
        this.liveProfiles.add(profile.id);
      }
    }
  }

  async all(refresh: boolean) {
    const sources = [...this.fetchers.keys()];
    return Promise.all(sources.map(async (source) => this.get(source, refresh)));
  }

  /** Merge a live snapshot tagged with its profile id (Claude Code's rate-limit event) into LIVE_SOURCE. */
  merge(report: UsageReport) {
    if (!this.liveProfiles.has(report.source)) {
      return null;
    }
    const current = this.cache.get(LIVE_SOURCE);
    const windows = new Map((current?.windows ?? []).map((w) => [w.label, w]));
    for (const window of report.windows) {
      windows.set(window.label, window);
    }
    const merged = {
      ...(current ?? report),
      source: LIVE_SOURCE,
      windows: [...windows.values()],
      fetchedAt: report.fetchedAt,
      error: null,
    };
    this.cache.set(LIVE_SOURCE, merged);
    return merged;
  }

  private async get(source: string, refresh: boolean) {
    const cached = this.cache.get(source);
    if (cached && !refresh && Date.now() - cached.fetchedAt < TTL_MS) {
      return cached;
    }
    // A fetch already running is the fresh read, even for a refresh.
    const running = this.inflight.get(source);
    if (running) {
      return running;
    }
    const fetcher = this.fetchers.get(source);
    if (!fetcher) {
      throw new Error(`no usage source ${source}`);
    }
    const load = this.load(source, fetcher);
    this.inflight.set(source, load);
    return load;
  }

  private async load(source: string, fetcher: Fetcher) {
    try {
      const report = await fetchReport(source, fetcher);
      this.cache.set(source, report);
      return report;
    } finally {
      this.inflight.delete(source);
    }
  }
}

/** A claude profile with no config dir or Anthropic vars of its own runs on the user's default account. */
function onDefaultClaudeAccount(profile: Profile) {
  const keys = Object.keys(profile.env ?? {});
  const own = keys.some((k) => k === "CLAUDE_CONFIG_DIR" || k.startsWith("ANTHROPIC_"));
  return profile.provider === "claude" && !own;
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
  if (profile.id !== profile.provider) {
    return null;
  }
  return async () => driver.usage(profile);
}
