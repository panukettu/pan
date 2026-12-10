import type { Group, ProviderId, SessionInfo } from "../types.ts";

/** What a `/filter` text keeps: sessions of these profiles or providers, active within an age, containing a text. */
export interface ListFilter {
  sources: Set<string>;
  /** sessions last active this long ago or longer are hidden; null keeps every age */
  maxAgeMs: number | null;
  text: string;
}

const UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 } as const;
const AGE = /^(?<count>\d+)(?<unit>[mhdw])$/u;
const PROVIDERS: ProviderId[] = ["claude", "codex", "agy"];

function isUnit(unit: string): unit is keyof typeof UNIT_MS {
  return Object.hasOwn(UNIT_MS, unit);
}

/** `2d`: under 3 days, the unit the count reaches into included. */
function ageMs(word: string) {
  const { count, unit = "" } = AGE.exec(word)?.groups ?? {};
  return isUnit(unit) ? (Number(count) + 1) * UNIT_MS[unit] : null;
}

/** The profiles the sessions run and every provider: the words a filter reads as a source. */
export function knownSources(sessions: SessionInfo[]) {
  return new Set<string>([...PROVIDERS, ...sessions.map((s) => s.profile)]);
}

/** Words `2d`, `12h`, `30m`, `1w` are an age; a known profile or provider (`a,b` for either) a source; the rest is text. */
export function parseFilter(filter: string, known: Set<string>): ListFilter {
  const parsed: ListFilter = { sources: new Set(), maxAgeMs: null, text: "" };
  const text: string[] = [];
  for (const word of filter.trim().split(/\s+/u).filter(Boolean)) {
    const age = ageMs(word);
    const sources = word.split(",");
    if (age !== null) {
      parsed.maxAgeMs = age;
    } else if (sources.every((s) => known.has(s))) {
      parsed.sources = new Set([...parsed.sources, ...sources]);
    } else {
      text.push(word);
    }
  }
  parsed.text = text.join(" ").toLowerCase();
  return parsed;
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

function sessionText(s: SessionInfo) {
  return [s.name, s.title, s.lastMessage, s.cwd, s.profile].join(" ").toLowerCase();
}

export function sessionMatches(filter: ListFilter, session: SessionInfo, now: number) {
  return (
    recent(filter, session.updatedAt, now) &&
    fromSource(filter, session) &&
    sessionText(session).includes(filter.text)
  );
}

/** A group matches by its title and start; a source keeps it when one of its sessions is from there. */
export function groupMatches(
  filter: ListFilter,
  group: Group,
  sessions: SessionInfo[],
  now: number,
) {
  const members = sessions.filter((s) => group.sessionIds.includes(s.id));
  return (
    recent(filter, group.createdAt, now) &&
    (filter.sources.size === 0 || members.some((s) => fromSource(filter, s))) &&
    group.title.toLowerCase().includes(filter.text)
  );
}
