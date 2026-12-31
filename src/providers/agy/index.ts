import type { ListSessionsResponse } from "@agentclientprotocol/sdk";

import { profileEnv } from "../../core/config.ts";
import { run } from "../../core/proc.ts";
import { stripBridgePreview } from "../../shared/bridge.ts";
import type {
  Driver,
  NativeListMode,
  NativeSession,
  Profile,
  UsageReport,
  UsageWindow,
} from "../../types.ts";
import { AGY_SUMMARIES, listSummaries, runningConversations } from "./busy.ts";
import { AgyHistory } from "./history.ts";
import { type AcpHost, AgyHost } from "./host.ts";
import { searchSummaries } from "./search.ts";
import { AgySession } from "./session.ts";

const AGY_SPANS: Record<string, string> = { weekly: "7d", "five hour": "5h" };

/** Gemini's windows go by their span alone; the other models' say `ext`. */
function windowName(group: string, label: string) {
  const span = AGY_SPANS[label.replace(" Limit Remaining", "").toLowerCase()] ?? label;
  return group.startsWith("Gemini") ? span : `ext · ${span}`;
}

function usageWindow(line: string): UsageWindow[] {
  const [group, label, remaining, reset] = line.split("\t");
  if (!group || !label || !remaining?.endsWith("%")) {
    return [];
  }
  const resetsAt = reset ? Date.parse(reset) : Number.NaN;
  return [
    {
      label: windowName(group, label),
      usedPercent: 100 - Number(remaining.slice(0, -1)),
      resetsAt: resetsAt > 0 ? resetsAt : null,
    },
  ];
}

export function parseAgyUsage(text: string): UsageWindow[] {
  return text.split("\n").flatMap(usageWindow);
}

async function agyUsage(profile: Profile): Promise<UsageReport> {
  const result = await run(["agy", "usage"], { env: profileEnv(profile), timeoutMs: 30_000 });
  const windows = parseAgyUsage(result.stdout);
  return {
    source: "agy",
    label: "Antigravity",
    windows,
    note: null,
    error:
      windows.length > 0
        ? null
        : (result.stderr || result.stdout).trim().slice(0, 300) || "no usage output",
    fetchedAt: Date.now(),
  };
}

/** Safety stop for `session/list` pagination. */
const MAX_PAGES = 100;

type Listed = ListSessionsResponse["sessions"][number];

function nativeOf(s: Listed, busy: Set<string>): NativeSession {
  const title = s.title ? stripBridgePreview(s.title) : "";
  return {
    nativeId: s.sessionId,
    title: title || "(untitled)",
    lastMessage: "",
    cwd: s.cwd,
    updatedAt: s.updatedAt ? Date.parse(s.updatedAt) : 0,
    model: null,
    effort: null,
    context: null,
    busyElsewhere: busy.has(s.sessionId),
  };
}

async function listPages(
  agent: Awaited<ReturnType<AcpHost["agent"]>>,
  busy: Set<string>,
): Promise<NativeSession[]> {
  const sessions: NativeSession[] = [];
  const seen = new Set<string>();
  let cursor: string | null | undefined = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const response: ListSessionsResponse = await agent.request(
      "session/list",
      cursor ? { cursor } : {},
    );
    sessions.push(...response.sessions.map((s) => nativeOf(s, busy)));
    cursor = response.nextCursor;
    if (!cursor || seen.has(cursor)) {
      break;
    }
    seen.add(cursor);
  }
  return sessions;
}

/** Every saved conversation (following `nextCursor`), flagged busy when agy reports it running. */
export async function listSessions(host: AcpHost, busy: Set<string>): Promise<NativeSession[]> {
  const release = host.hold();
  try {
    return await listPages(await host.agent(), busy);
  } finally {
    release();
  }
}

export interface AgyDriverOptions {
  /** builds the host for an env; tests pass a fake */
  host?: (env: Record<string, string>) => AcpHost;
  /** agy's conversation index, read for busyElsewhere */
  summaries?: string;
  /** configured default agy profile so its env applies to the default host */
  profile?: Profile;
}

function appHost(options: AgyDriverOptions, profile: Profile) {
  const env = profileEnv(profile);
  return options.host ? options.host(env) : AgyHost.forApp(env);
}

async function listConversations(host: AcpHost, summaries?: string, mode?: NativeListMode) {
  const saved = listSummaries(summaries);
  return saved ?? (mode === "storeOnly" ? [] : listSessions(host, runningConversations(summaries)));
}

export function agyDriver(options: AgyDriverOptions = {}): Driver {
  const makeHost = options.host ?? ((env) => new AgyHost(env, undefined, options.summaries));
  const hosts = new Map<string, AcpHost>();
  const hostFor = (profile: Profile) => {
    const host = hosts.get(profile.id) ?? makeHost(profileEnv(profile));
    hosts.set(profile.id, host);
    return host;
  };
  const defaultProfile = options.profile ?? { id: "agy", provider: "agy" };
  const defaultHost = hostFor(defaultProfile);
  const history = new AgyHistory(defaultHost);
  return {
    provider: "agy",
    list: async (mode) => listConversations(defaultHost, options.summaries, mode),
    history: async (nativeId, cwd) => history.read(nativeId, cwd),
    search: async (search) =>
      Promise.resolve(searchSummaries(options.summaries ?? AGY_SUMMARIES, search)),
    // agy doesn't offer session/delete
    remove: null,
    open: async (opts, sink) => {
      if (opts.resume) {
        await history.awaitIdle(opts.resume);
      }
      const host = opts.appMcp ? appHost(options, opts.profile) : hostFor(opts.profile);
      const session = new AgySession(host, sink);
      await session.open(opts);
      return session;
    },
    usage: agyUsage,
    terminal: (nativeId, profile) => ["agy", "--conversation", nativeId, ...(profile.args ?? [])],
    dispose: async () => {
      await Promise.all([...hosts.values()].map(async (h) => h.dispose()));
    },
  };
}
