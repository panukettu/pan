import type { SDKRateLimitInfo } from "@anthropic-ai/claude-agent-sdk";

import { run } from "../../core/proc.ts";
import { wire } from "../../shared/wire.ts";
import type { UsageReport, UsageWindow } from "../../types.ts";

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
/** A usage line's first `·` part: `Current session: 8% used`. */
const HEAD = /^(?<label>[^:]+):\s*(?<pct>\d+(?:\.\d+)?)% used$/u;
const PARTS = /\s*·\s*/u;
const RESETS = "resets ";
const RESET =
  /(?<mon>[A-Z][a-z]{2})\s+(?<day>\d{1,2})(?:,?\s+(?<year>\d{4}))?\s+at\s+(?<hour>\d{1,2})(?::(?<min>\d{2}))?\s*(?<ampm>am|pm)/iu;
const RESET_TIME_ONLY = /^(?<hour>\d{1,2})(?::(?<min>\d{2}))?\s*(?<ampm>am|pm)/iu;
const ZONE = /\((?<zone>[^)]+)\)/u;
const DAY_MS = 86_400_000;
const WALL_FORMAT: Intl.DateTimeFormatOptions = {
  hourCycle: "h23",
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "numeric",
  minute: "numeric",
  second: "numeric",
};

function hour24(hour: string, ampm: string) {
  const h = Number(hour) % 12;
  return ampm.toLowerCase() === "pm" ? h + 12 : h;
}

type Groups = Record<string, string | undefined>;

function clockOf(groups: Groups) {
  return {
    hour: hour24(groups["hour"] ?? "0", groups["ampm"] ?? "am"),
    minute: Number(groups["min"] ?? 0),
  };
}

/** `zone`'s wall-clock time at `at` (the machine's zone when undefined), held in a Date's UTC fields. */
function wallOf(at: number, zone: string | undefined) {
  const format = new Intl.DateTimeFormat("en-US", { ...WALL_FORMAT, timeZone: zone });
  const f = Object.fromEntries(format.formatToParts(at).map((p) => [p.type, Number(p.value)]));
  const [year, month, day] = [Number(f["year"]), Number(f["month"]) - 1, Number(f["day"])];
  const [hour, minute, second] = [Number(f["hour"]), Number(f["minute"]), Number(f["second"])];
  return new Date(Date.UTC(year, month, day, hour, minute, second));
}

function offsetAt(at: number, zone: string | undefined) {
  return wallOf(at, zone).getTime() - at;
}

/** Epoch ms of the wall-clock time held in `wall`'s UTC fields, read in `zone`. */
function zoned(wall: Date, zone: string | undefined) {
  const guess = wall.getTime();
  return guess - offsetAt(guess - offsetAt(guess, zone), zone);
}

function fullReset(full: Groups, now: Date, zone: string | undefined) {
  const month = MONTHS.indexOf((full["mon"] ?? "").toLowerCase());
  const year = full["year"] ? Number(full["year"]) : wallOf(now.getTime(), zone).getUTCFullYear();
  const { hour, minute } = clockOf(full);
  const wall = new Date(Date.UTC(year, month, Number(full["day"]), hour, minute));
  const at = zoned(wall, zone);
  if (full["year"] || at >= now.getTime() - DAY_MS) {
    return at;
  }
  wall.setUTCFullYear(year + 1);
  return zoned(wall, zone);
}

function timeReset(time: Groups, now: Date, zone: string | undefined) {
  const { hour, minute } = clockOf(time);
  const wall = wallOf(now.getTime(), zone);
  wall.setUTCHours(hour, minute, 0, 0);
  const at = zoned(wall, zone);
  if (at >= now.getTime()) {
    return at;
  }
  wall.setUTCDate(wall.getUTCDate() + 1);
  return zoned(wall, zone);
}

/** The zone if Intl knows it; undefined (the machine's zone) otherwise, e.g. for "PST". */
function knownZone(zone: string | undefined) {
  if (!zone) {
    return undefined;
  }
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: zone }).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

/** "Dec 6 at 7am (Europe/Helsinki)" or "7:30pm (…)", read in the named zone (else the machine's) → epoch ms. */
export function parseReset(text: string, now = new Date()): number | null {
  const zone = knownZone(ZONE.exec(text)?.groups?.["zone"]);
  const full = RESET.exec(text)?.groups;
  if (full) {
    return fullReset(full, now, zone);
  }
  const time = RESET_TIME_ONLY.exec(text.trim())?.groups;
  return time ? timeReset(time, now, zone) : null;
}

/** `Current session` → `5h`, `Current week (all models)` → `7d`, `Current week (Opus)` → `7d Opus`. */
function windowName(label: string) {
  return label
    .replace(/^Current /u, "")
    .replace(/^session$/u, "5h")
    .replace(/^week \(all models\)$/u, "7d")
    .replace(/^week \((?<model>.+)\)$/u, "7d $<model>");
}

/** `Current session: 8% used · 1h 42m of 5h · resets Dec 17 at 2:10am (Europe/Helsinki)`: other parts are skipped. */
function usageWindow(raw: string): UsageWindow[] {
  const [head = "", ...parts] = raw.trim().split(PARTS);
  const match = HEAD.exec(head)?.groups;
  if (!match?.["label"] || !match["pct"]) {
    return [];
  }
  const reset = parts.find((part) => part.startsWith(RESETS))?.slice(RESETS.length);
  return [
    {
      label: windowName(match["label"]),
      usedPercent: Number(match["pct"]),
      resetsAt: reset ? parseReset(reset) : null,
    },
  ];
}

export function parseUsageText(text: string): UsageWindow[] {
  return text.split("\n").flatMap(usageWindow);
}

export async function fetchClaudeUsage(env: Record<string, string>): Promise<UsageReport> {
  const result = await run(["claude", "-p", "--no-session-persistence", "--safe-mode", "/usage"], {
    env,
    timeoutMs: 45_000,
  });
  const windows = parseUsageText(result.stdout);
  const failed = result.code !== 0 || windows.length === 0;
  return {
    source: "claude",
    label: "Claude Code",
    windows,
    note: null,
    error: failed
      ? (result.stderr || result.stdout).trim().slice(0, 300) || "no usage output"
      : null,
    fetchedAt: Date.now(),
  };
}

interface UnifiedInfo {
  unifiedWindows?: Record<string, { utilization?: number; resetsAt?: number }>;
}

const WINDOW_LABELS: Record<string, string> = {
  five_hour: "5h",
  seven_day: "7d",
};

/** Live rate-limit snapshot that Claude Code emits during a turn, tagged with the session's profile id. */
export function rateLimitReport(info: SDKRateLimitInfo, source: string): UsageReport {
  const { unifiedWindows: unified } = wire<UnifiedInfo>(info);
  const windows = Object.entries(unified ?? {}).map(([key, w]) => ({
    label: WINDOW_LABELS[key] ?? key,
    usedPercent: Math.round((w.utilization ?? 0) * 100),
    resetsAt: w.resetsAt ? w.resetsAt * 1000 : null,
  }));
  return {
    source,
    label: "Claude Code",
    windows,
    note: info.status === "allowed" ? null : `status: ${info.status}`,
    error: null,
    fetchedAt: Date.now(),
  };
}
