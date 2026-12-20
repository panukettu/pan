import type { Group, ProviderId, SessionInfo } from "../types.ts";

/** What a `/filter` text keeps: sessions of these profiles or providers, active within an age, containing every term. */
export interface ListFilter {
  sources: Set<string>;
  /** sessions last active this long ago or longer are hidden; null keeps every age */
  maxAgeMs: number | null;
  /** lower-cased text terms that must all appear; a quoted span is one literal term */
  terms: string[];
  /** keeps this many most recent top-level sessions (with their sub-sessions) or groups; null keeps all */
  limit: number | null;
}

const UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 } as const;
const AGE = /^(?<count>\d+)(?<unit>[mhdw])$/u;
const LIMIT = /^[1-9]\d*$/u;
const TOKEN = /"(?<quoted>[^"]*)"?|(?<word>\S+)/gu;
const PROVIDERS: ProviderId[] = ["claude", "codex", "agy"];

function isUnit(unit: string): unit is keyof typeof UNIT_MS {
  return Object.hasOwn(UNIT_MS, unit);
}

/** `2d`: under 3 days, the unit the count reaches into included. */
function ageMs(word: string) {
  const { count, unit = "" } = AGE.exec(word)?.groups ?? {};
  return isUnit(unit) ? (Number(count) + 1) * UNIT_MS[unit] : null;
}

/** Every provider, configured profile, and profile seen on listed sessions: the words a filter reads as a source. */
export function knownSources(sessions: SessionInfo[], profiles: string[] = []) {
  return new Set<string>([...PROVIDERS, ...profiles, ...sessions.map((s) => s.profile)]);
}

function addWord(parsed: ListFilter, word: string, known: Set<string>) {
  if (LIMIT.test(word)) {
    parsed.limit = Number(word);
    return;
  }
  const age = ageMs(word);
  if (age !== null) {
    parsed.maxAgeMs = age;
    return;
  }
  const sources = word.split(",");
  if (sources.every((s) => known.has(s))) {
    parsed.sources = new Set([...parsed.sources, ...sources]);
    return;
  }
  parsed.terms.push(word.toLowerCase());
}

/**
 * A bare number keeps that many most recent; words `2d`, `12h`, `30m`, `1w` are an age; a known profile or provider (`a,b` for either) a source; quoted text is a
 * literal phrase; the rest are text terms that all combine.
 */
export function parseFilter(filter: string, known: Set<string>): ListFilter {
  const parsed: ListFilter = { sources: new Set(), maxAgeMs: null, terms: [], limit: null };
  for (const { groups } of filter.matchAll(TOKEN)) {
    const quoted = groups?.["quoted"];
    if (quoted) {
      parsed.terms.push(quoted.toLowerCase());
    } else if (quoted === undefined) {
      addWord(parsed, groups?.["word"] ?? "", known);
    }
  }
  return parsed;
}

/** What a `/filter` line changes: the list's filter, the saved default (null clears it), or both. */
export interface FilterChange {
  filter?: string;
  defaultFilter?: string | null;
  notice?: string;
}

export const FILTER_FLAG_USAGE = "usage: /filter --set-default … | --clear-default | --clear";

function filterFlag(head: string, rest: string): FilterChange {
  if (head === "--set-default" && rest && !rest.startsWith("--")) {
    return { filter: rest, defaultFilter: rest, notice: `default filter "${rest}"` };
  }
  if (head === "--clear-default" && !rest) {
    return { defaultFilter: null, notice: "default filter cleared" };
  }
  if (head === "--clear" && !rest) {
    return { filter: "", defaultFilter: null, notice: "filters cleared" };
  }
  throw new Error(FILTER_FLAG_USAGE);
}

/** `--set-default TEXT`, `--clear-default`, `--clear`; any other text is the filter. */
export function filterChange(args: string): FilterChange {
  const text = args.trim();
  const { head = "", rest = "" } = /^(?<head>\S*)\s*(?<rest>.*)$/su.exec(text)?.groups ?? {};
  return head.startsWith("--") ? filterFlag(head, rest.trim()) : { filter: text };
}

function recent(filter: ListFilter, at: number, now: number) {
  return filter.maxAgeMs === null || now - at < filter.maxAgeMs;
}

function fromSource(filter: ListFilter, session: SessionInfo) {
  return (
    filter.sources.size === 0 ||
    filter.sources.has(session.profile) ||
    filter.sources.has(session.provider)
  );
}

function containsAll(haystack: string, terms: string[]) {
  return terms.every((term) => haystack.includes(term));
}

function sessionText(s: SessionInfo) {
  return [s.name, s.title, s.lastMessage, s.cwd, s.profile].join(" ").toLowerCase();
}

export function sessionMatches(filter: ListFilter, session: SessionInfo, now: number) {
  return (
    recent(filter, session.updatedAt, now) &&
    fromSource(filter, session) &&
    (filter.terms.length === 0 || containsAll(sessionText(session), filter.terms))
  );
}

const sessionIndexes = new WeakMap<SessionInfo[], Map<string, SessionInfo>>();

function sessionsById(sessions: SessionInfo[]) {
  let index = sessionIndexes.get(sessions);
  if (!index) {
    index = new Map(sessions.map((s) => [s.id, s]));
    sessionIndexes.set(sessions, index);
  }
  return index;
}

/** A group matches by its title and latest activity; a source keeps it when one of its sessions is from there. */
export function groupMatches(
  filter: ListFilter,
  group: Group,
  sessions: SessionInfo[],
  now: number,
) {
  const index = sessionsById(sessions);
  let latest = group.createdAt;
  let source = filter.sources.size === 0;
  for (const id of group.sessionIds) {
    const member = index.get(id);
    if (member) {
      latest = Math.max(latest, member.updatedAt);
      source ||= fromSource(filter, member);
    }
  }
  return (
    source && recent(filter, latest, now) && containsAll(group.title.toLowerCase(), filter.terms)
  );
}

/** Sessions whose parent isn't among them. */
export function rootsOf(sessions: SessionInfo[]) {
  const ids = new Set(sessions.map((s) => s.id));
  return sessions.filter((s) => !s.parentId || !ids.has(s.parentId));
}

export function descendantsOf(
  id: string,
  children: Map<string, SessionInfo[]>,
  seen = new Set<string>([id]),
): SessionInfo[] {
  const direct = (children.get(id) ?? []).filter((c) => !seen.has(c.id));
  for (const child of direct) {
    seen.add(child.id);
  }
  return direct.flatMap((c) => [c, ...descendantsOf(c.id, children, seen)]);
}

/** The `limit` most recent roots, each with its descendants, in list order. */
export function newestTrees(sessions: SessionInfo[], limit: number) {
  const children = Map.groupBy(sessions, (s) => s.parentId ?? "");
  const roots = rootsOf(sessions)
    .toSorted((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, limit);
  const kept = new Set(roots.flatMap((r) => [r, ...descendantsOf(r.id, children)]));
  return sessions.filter((s) => kept.has(s));
}
