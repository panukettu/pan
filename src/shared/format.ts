import type {
  AmphetamineState,
  ContextUse,
  Hex,
  NoticeItem,
  ProviderId,
  RemoteHost,
  Segment,
  SessionInfo,
  SessionState,
  Style,
  ToolStatus,
} from "../types.ts";
import { isProvider } from "./modes.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const BAR_WIDTH = 10;

export function ago(at: number, now = Date.now()) {
  const diff = Math.max(0, now - at);
  if (diff < MINUTE) {
    return "now";
  }
  if (diff < HOUR) {
    return `${Math.floor(diff / MINUTE)}m`;
  }
  if (diff < DAY) {
    return `${Math.floor(diff / HOUR)}h`;
  }
  return `${Math.floor(diff / DAY)}d`;
}

export function until(at: number | null, now = Date.now()) {
  if (!at) {
    return "";
  }
  const diff = at - now;
  if (diff <= 0) {
    return "now";
  }
  if (diff < HOUR) {
    return `${Math.ceil(diff / MINUTE)}m`;
  }
  if (diff < DAY) {
    return `${Math.floor(diff / HOUR)}h${Math.floor((diff % HOUR) / MINUTE)}m`;
  }
  return `${Math.floor(diff / DAY)}d${Math.floor((diff % DAY) / HOUR)}h`;
}

export function shortcutLabel(value: string) {
  return value
    .replace("ctrl+", "⌃")
    .replace("opt+", "⌥")
    .replace("cmd+", "⌘")
    .replace("shift+", "⇧");
}

export function twoDigits(n: number) {
  return String(n).padStart(2, "0");
}

export function clockTime(date: Date) {
  return `${twoDigits(date.getHours())}:${twoDigits(date.getMinutes())}:${twoDigits(date.getSeconds())}`;
}

const HOME_DIR = /^\/(?:Users|home)\/[^/]+(?=\/|$)/u;

/** `~` for a home-directory prefix; plain string work, since a browser can't know the host's home dir. */
export function tildify(path: string) {
  return path.replace(HOME_DIR, "~");
}

export function homed(path: string, remote: RemoteHost | null) {
  if (!remote) {
    return tildify(path);
  }
  const { homeDir } = remote;
  if (path === homeDir) {
    return "~";
  }
  return path.startsWith(`${homeDir}/`) ? `~${path.slice(homeDir.length)}` : path;
}

const PAN_WORKTREE =
  /(?<!\/\.claude)\/worktrees\/(?<repo>[^/]+)\/[^/]+-\d{2}-\d{2}-\d{2}-\d{2}(?:-\d+)?(?<suffix>\/.*)?$/u;

export function panWorktreeFolder(path: string) {
  const tree = PAN_WORKTREE.exec(path)?.groups;
  return tree ? tree["repo"] + (tree["suffix"] ?? "") : null;
}

export function bar(percent: number, width = BAR_WIDTH) {
  const filled = Math.max(0, Math.min(width, Math.round((percent / 100) * width)));
  return `${"█".repeat(filled)}${"░".repeat(width - filled)}`;
}

const VENDOR_PREFIX = /^claude-/u;
const DATE_SUFFIX = /-\d{8}(?=$|\[)/u;
const DASHED_VERSION = /-(?<major>\d+)-(?<minor>\d+)(?=$|\[)/u;

/** A model id as a short name: `claude-opus-5-5-20260101` is `opus 5.5`; other vendors' ids stay as they are. */
export function modelName(model: string) {
  return model
    .replace(VENDOR_PREFIX, "")
    .replace(DATE_SUFFIX, "")
    .replace(DASHED_VERSION, " $<major>.$<minor>");
}

/** How full the context window is, 0–100; null when the window's size is unknown. */
export function contextPercent(context: ContextUse | null) {
  if (!context?.windowTokens) {
    return null;
  }
  return Math.min(100, (context.usedTokens / context.windowTokens) * 100);
}

export const PROVIDER_COLOR: Record<ProviderId, Hex> = {
  claude: "#d97757",
  codex: "#2fc4cc",
  agy: "#9ece6a",
};

export function isHex(style: Style): style is Hex {
  return style.startsWith("#");
}

export const STATE_MARK: Record<SessionState, Segment> = {
  starting: { text: "…", styles: ["yellow"] },
  idle: { text: "●", styles: ["green"] },
  running: { text: "▶", styles: ["cyan"] },
  waiting: { text: "?", styles: ["yellow", "bold"] },
  closed: { text: "○", styles: ["dim"] },
  error: { text: "!", styles: ["red"] },
};

/** A session an interactive CLI has open elsewhere. */
export const BUSY_MARK: Segment = { text: "◆", styles: ["magenta"] };
const DETACHED_MARK: Segment = { text: "·", styles: ["dim"] };

/** A session's state as a list shows it: busy elsewhere, not attached, or its live state. */
export function sessionMark(session: SessionInfo) {
  if (session.busyElsewhere) {
    return BUSY_MARK;
  }
  return session.attached ? STATE_MARK[session.state] : DETACHED_MARK;
}

export const TOOL_MARK: Record<ToolStatus, Segment> = {
  done: { text: "✓", styles: ["green"] },
  failed: { text: "✗", styles: ["red"] },
  running: { text: "…", styles: ["yellow"] },
};

/** A notice's glyph and the style of its line. */
export const NOTICE_MARK: Record<NoticeItem["level"], Segment> = {
  error: { text: "✗", styles: ["red"] },
  info: { text: "ℹ", styles: ["dim"] },
};

/** A usage window's color: red from 80% used, yellow from 50%. */
export function levelStyle(percent: number): Style {
  if (percent >= 80) {
    return "red";
  }
  return percent >= 50 ? "yellow" : "green";
}

/** How many sessions id prefixes resolve against. */
export const ID_LOOKUP = 2000;

/** Whether `prefix` picks `session` by its id or native id, as the CLI and MCP resolve id prefixes. */
export function matchesPrefix(session: SessionInfo, prefix: string) {
  return Boolean(prefix) && (session.id.startsWith(prefix) || session.nativeId.startsWith(prefix));
}

export function providerPrefixOf(id: string): ProviderId | null {
  const at = id.indexOf(":");
  if (at <= 0 || at === id.length - 1) {
    return null;
  }
  const provider = id.slice(0, at);
  return isProvider(provider) ? provider : null;
}

export interface MatchIdOptions {
  listHint: string;
  allowUnknownFull?: boolean;
}

function onlySessionMatch(id: string, matches: readonly SessionInfo[], options: MatchIdOptions) {
  const [match, ...more] = matches;
  if (!match) {
    if (options.allowUnknownFull && providerPrefixOf(id)) {
      return id;
    }
    throw new Error(`no session id starts with "${id}"; ${options.listHint}`);
  }
  if (more.length > 0) {
    const sample = matches.slice(0, 5).map((s) => s.id);
    throw new Error(
      `"${id}" matches ${matches.length} sessions (${sample.join(", ")}); type more of the id`,
    );
  }
  return match.id;
}

/** A full session id, or a unique prefix of one (with or without the `provider:` part). */
export function matchSessionId(
  sessions: readonly SessionInfo[],
  id: string,
  options: MatchIdOptions,
) {
  if (!id) {
    throw new Error("session id is required");
  }
  if (sessions.some((s) => s.id === id)) {
    return id;
  }
  const exactNative = sessions.filter((s) => s.nativeId === id);
  if (exactNative.length > 0) {
    return onlySessionMatch(id, exactNative, options);
  }
  return onlySessionMatch(
    id,
    sessions.filter((s) => matchesPrefix(s, id)),
    options,
  );
}

interface PeerRef {
  host: string;
  id: string;
}

/** `HOST/ID`, or null for a session here: only configured hosts count as a prefix. */
export function splitPeerId(ref: string, hosts: readonly string[]): PeerRef | null {
  const at = ref.indexOf("/");
  const host = ref.slice(0, Math.max(at, 0));
  return hosts.includes(host) ? { host, id: ref.slice(at + 1) } : null;
}

export function peerId({ host, id }: PeerRef) {
  return `${host}/${id}`;
}

export const SESSION_REF =
  /(?<![A-Za-z0-9_:-])(?:claude|codex|agy):[0-9a-fA-F-]{6,}(?![A-Za-z0-9_-])(?<!:\/\/[^\s<>]*)/gu;

export function resolveSessionRef(
  ref: string,
  sessions: readonly SessionInfo[],
): SessionInfo | null {
  const matches = sessions.filter((session) => matchesPrefix(session, ref));
  return matches.length === 1 ? (matches[0] ?? null) : null;
}

interface SessionRefPart {
  text: string;
  ref?: string;
}

export function splitSessionRefs(text: string): SessionRefPart[] {
  const parts: SessionRefPart[] = [];
  let at = 0;
  for (const match of text.matchAll(SESSION_REF)) {
    if (match.index > at) {
      parts.push({ text: text.slice(at, match.index) });
    }
    const [ref] = match;
    parts.push({ text: ref, ref });
    at = match.index + ref.length;
  }
  if (at < text.length) {
    parts.push({ text: text.slice(at) });
  }
  return parts;
}

const SESSION_URL = /^pan:\/\/session\/(?<ref>[^/?#\s]+)$/u;

export function sessionRefFromUrl(href: string): string | null {
  return SESSION_URL.exec(href)?.groups?.["ref"] ?? null;
}

const MIN_ID = 6;

// Index only the prefix lengths needed by this listing. Null means multiple owners.
type PrefixOwners = Map<string, string | null>;
const prefixes = new WeakMap<SessionInfo[], Map<number, PrefixOwners>>();

function indexPrefixes(all: SessionInfo[], length: number) {
  const owners: PrefixOwners = new Map();
  for (const { id, nativeId } of all) {
    for (const value of [id, nativeId]) {
      const prefix = value.slice(0, length);
      const owner = owners.get(prefix);
      owners.set(prefix, owner === undefined || owner === id ? id : null);
    }
  }
  return owners;
}

function prefixOwners(all: SessionInfo[], length: number) {
  let index = prefixes.get(all);
  if (!index) {
    index = new Map();
    prefixes.set(all, index);
  }
  const cached = index.get(length);
  if (cached) {
    return cached;
  }
  const owners = indexPrefixes(all, length);
  index.set(length, owners);
  return owners;
}

/** The shortest native-id prefix (6+ chars) that picks only `session` among `all`; the full id when none does. */
export function shortId(session: SessionInfo, all: SessionInfo[]) {
  for (let length = MIN_ID; length < session.nativeId.length; length += 1) {
    const prefix = session.nativeId.slice(0, length);
    const owner = prefixOwners(all, length).get(prefix);
    if (owner === undefined || owner === session.id) {
      return prefix;
    }
  }
  return session.id;
}

/** One-line sudoers rule that enables passwordless lid-closed sleep prevention via `pmset`. */
export function amphetamineSudoersRule(username: string) {
  return `${username} ALL=(root) NOPASSWD: /usr/bin/pmset -a disablesleep 1, /usr/bin/pmset -a disablesleep 0`;
}

/** Multi-line setup hint for lid-closed mode when `sudo -n pmset` isn't configured yet. */
export function amphetamineSetup(username: string) {
  return [
    "Amphetamine: on (idle sleep blocked via caffeinate)",
    "",
    "To also block sleep when the lid is closed, run:",
    "sudo visudo -f /etc/sudoers.d/pan-amphetamine",
    "",
    "And add:",
    amphetamineSudoersRule(username),
  ].join("\n");
}

/** Concise one-line status for CLI output and TUI notices. */
export function amphetamineLine(state: AmphetamineState, username: string) {
  if (!state.active) {
    return state.lidClosed
      ? "amphetamine off (lid-closed sleep still disabled; run `sudo pmset -a disablesleep 0`)"
      : "amphetamine off";
  }
  if (state.lidClosed) {
    return "amphetamine on (lid-closed sleep blocked)";
  }
  return `amphetamine on (idle only; for lid-closed: sudo visudo -f /etc/sudoers.d/pan-amphetamine -> ${amphetamineSudoersRule(username)})`;
}

interface FooterStat {
  kind: "context" | "cache" | "cost" | "latency";
  text: string;
  title: string;
}

function contextStat(context: ContextUse): FooterStat {
  const { usedTokens, windowTokens } = context;
  const percent = contextPercent(context);
  const fraction = percent === null ? "" : `${Math.round(percent)}% · `;
  const count = usedTokens < 1000 ? String(usedTokens) : `${Math.round(usedTokens / 100) / 10}k`;
  const window = windowTokens ? ` of ${windowTokens}` : "";
  return {
    kind: "context",
    text: `ctx ${fraction}${count}`,
    title: `Context · ${usedTokens}${window} tokens`,
  };
}

export function footerStats(context: ContextUse | null, latencyMs: number | null) {
  const stats: FooterStat[] = context ? [contextStat(context)] : [];
  const { cacheReadTokens, inputTokens, costUsd } = context ?? {};
  if (cacheReadTokens !== undefined && inputTokens) {
    const percent = Math.round((100 * cacheReadTokens) / inputTokens);
    stats.push({
      kind: "cache",
      text: `${percent}% cache`,
      title: `${cacheReadTokens} of ${inputTokens} input tokens read from cache`,
    });
  }
  if (costUsd !== undefined) {
    stats.push({
      kind: "cost",
      text: `$${costUsd.toFixed(2)}`,
      title: `Provider cost · USD ${costUsd}`,
    });
  }
  if (latencyMs !== null) {
    stats.push({ kind: "latency", text: `${latencyMs}ms`, title: "Host round-trip time" });
  }
  return stats;
}
