import { stripBridgeNoteItem } from "../shared/bridge.ts";
import { MIN_QUERY, SESSION_HITS, excerptOf, searchPattern } from "../shared/transcript-search.ts";
import { optionalInt } from "../shared/wire.ts";
import type {
  Item,
  NativeMatch,
  NativeSearch,
  ProviderId,
  SessionInfo,
  TranscriptHit,
  TranscriptQuery,
} from "../types.ts";
import { stripOrchestratorItem } from "./prompts.ts";

const DEFAULT_LIMIT = 40;
const MAX_LIMIT = 200;

/** The user and agent messages of one session's items that match, oldest first. */
export function itemMatches(nativeId: string, items: Item[], pattern: RegExp): NativeMatch[] {
  const found: NativeMatch[] = [];
  for (const raw of items) {
    const item = stripBridgeNoteItem(raw);
    if (found.length === SESSION_HITS) {
      break;
    }
    if ((item.kind === "user" || item.kind === "assistant") && pattern.test(item.text)) {
      found.push({ nativeId, kind: item.kind, at: item.at, text: item.text });
    }
  }
  return found;
}

/**
 * A LIKE pattern (escape `\`) for every row that may hold `text`: SQLite folds ASCII case only, so any other
 * character stands for one of any kind and the caller matches the rows it gets.
 */
export function likePattern(text: string) {
  const escaped = text.replaceAll(/[\\%_]/gu, String.raw`\$&`);
  return `%${escaped.replaceAll(/\P{ASCII}/gu, "_")}%`;
}

/** Where a search looks: the listed sessions newest first, pan's live timelines, and each provider's own store. */
export interface SearchScope {
  sessions: SessionInfo[];
  liveItems: (id: string) => Item[] | undefined;
  saved: (provider: ProviderId, search: NativeSearch) => Promise<NativeMatch[]>;
}

function liveMatches({ sessions, liveItems }: SearchScope, pattern: RegExp) {
  const found = new Map<string, NativeMatch[]>();
  for (const session of sessions) {
    const items = liveItems(session.id);
    if (items) {
      const visible = session.orchestrator ? stripOrchestratorItem(items) : items;
      found.set(session.id, itemMatches(session.nativeId, visible, pattern));
    }
  }
  return found;
}

function limitOf(query: TranscriptQuery) {
  return Math.min(MAX_LIMIT, optionalInt(query.limit, "limit", 1) ?? DEFAULT_LIMIT);
}

function hitsOf(session: SessionInfo, matches: NativeMatch[], pattern: RegExp): TranscriptHit[] {
  return matches.flatMap(({ kind, at, text }) => {
    const excerpt = excerptOf(text, pattern);
    return excerpt
      ? [
          {
            sessionId: session.id,
            provider: session.provider,
            title: session.name || session.title,
            cwd: session.cwd,
            kind,
            at,
            ...excerpt,
          },
        ]
      : [];
  });
}

type Wanted = Omit<NativeSearch, "nativeIds">;

async function savedMatches(scope: SearchScope, wanted: Wanted, live: Map<string, unknown>) {
  const saved = scope.sessions.filter((session) => !live.has(session.id));
  const providers = [...new Set(saved.map((session) => session.provider))];
  const lists = await Promise.all(
    providers.map(async (provider) => {
      const sessions = saved.filter((s) => s.provider === provider);
      const nativeIds = sessions.map((s) => s.nativeId);
      const orchestrators = new Set(sessions.filter((s) => s.orchestrator).map((s) => s.nativeId));
      const matches = await scope.saved(provider, { ...wanted, nativeIds, orchestrators });
      return matches.map((match) => ({ id: `${provider}:${match.nativeId}`, match }));
    }),
  );
  return Map.groupBy(lists.flat(), ({ id }) => id);
}

/** Live sessions are searched in memory, saved ones in their provider's store; hits follow the listing's order. */
export async function searchTranscripts(scope: SearchScope, query: TranscriptQuery) {
  const text = query.query.trim();
  if (text.length < MIN_QUERY) {
    throw new Error(`search needs at least ${MIN_QUERY} characters`);
  }
  const pattern = searchPattern(text);
  const limit = limitOf(query);
  const live = liveMatches(scope, pattern);
  const saved = await savedMatches(scope, { pattern, text, limit }, live);
  return scope.sessions
    .flatMap((session) => {
      const stored = saved.get(session.id)?.map(({ match }) => match) ?? [];
      return hitsOf(session, live.get(session.id) ?? stored, pattern);
    })
    .slice(0, limit);
}
