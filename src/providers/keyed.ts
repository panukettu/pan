import { wire } from "../shared/wire.ts";
import type { UsageReport, UsageWindow } from "../types.ts";

interface ZaiLimit {
  type: string;
  unit: number;
  number: number;
  percentage: number;
  nextResetTime?: number;
}

interface ZaiQuota {
  success?: boolean;
  msg?: string;
  data?: { limits?: ZaiLimit[]; level?: string };
}

interface OpenRouterKey {
  data?: {
    limit?: number | null;
    usage?: number;
    limit_remaining?: number | null;
    limit_reset?: string | null;
  };
}

const ZAI_UNITS: Record<number, string> = { 1: "min", 2: "d", 3: "h", 4: "d", 5: "mo", 6: "w" };

function report(
  source: string,
  label: string,
  windows: UsageWindow[],
  note: string | null,
): UsageReport {
  return { source, label, windows, note, error: null, fetchedAt: Date.now() };
}

export function failedReport(source: string, label: string, error: unknown): UsageReport {
  const message = error instanceof Error ? error.message : String(error);
  return { source, label, windows: [], note: null, error: message, fetchedAt: Date.now() };
}

async function getJson<T>(url: string, authorization: string): Promise<T> {
  const response = await fetch(url, {
    headers: { Authorization: authorization },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    throw new Error(`${url} → HTTP ${response.status}`);
  }
  return wire<T>(await response.json());
}

export function zaiWindows(quota: ZaiQuota): UsageWindow[] {
  return (quota.data?.limits ?? []).map((limit) => ({
    label: `${limit.number}${ZAI_UNITS[limit.unit] ?? "?"}`,
    usedPercent: limit.percentage,
    resetsAt: limit.nextResetTime ?? null,
  }));
}

export async function zaiUsage(key: string): Promise<UsageReport> {
  const quota = await getJson<ZaiQuota>("https://api.z.ai/api/monitor/usage/quota/limit", key);
  if (quota.success === false) {
    throw new Error(quota.msg ?? "z.ai quota request failed");
  }
  return report(
    "zai",
    "Z.ai",
    zaiWindows(quota),
    quota.data?.level ? `plan ${quota.data.level}` : null,
  );
}

export async function openRouterUsage(key: string): Promise<UsageReport> {
  const { data } = await getJson<OpenRouterKey>(
    "https://openrouter.ai/api/v1/key",
    `Bearer ${key}`,
  );
  const usage = data?.usage ?? 0;
  const limit = data?.limit ?? null;
  const windows = limit
    ? [{ label: "key limit", usedPercent: Math.round((usage / limit) * 100), resetsAt: null }]
    : [];
  const note = limit ? `$${usage.toFixed(2)} of $${limit}` : `$${usage.toFixed(2)} used`;
  return report("openrouter", "OpenRouter", windows, note);
}
