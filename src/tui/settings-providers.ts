import { bold, StyledText } from "@opentui/core";

import { clipCells } from "../native/cells.ts";
import { stripTerminalEscapes } from "../shared/ansi.ts";
import { versionLabel } from "../shared/providers.ts";
import type { ProviderStatus, SessionModel } from "../types.ts";
import { pageKeys } from "./keys.ts";
import { chunk, TONE } from "./theme.ts";

export interface ProvidersPanel {
  /** null until the host reports its capabilities */
  supported: boolean | null;
  statuses: ProviderStatus[];
  row: number;
  /** the read or update running now; one at a time */
  busy: string;
  loadError: string;
  /** the last update's outcome, kept until the next update or manual refresh */
  result: { text: string; failed: boolean } | null;
}

export function providersPanel(): ProvidersPanel {
  return { supported: null, statuses: [], row: 0, busy: "", loadError: "", result: null };
}

function modelName({ name, label, id }: SessionModel) {
  return [...new Set([name, label, id])].filter(Boolean).join(" · ");
}

function catalogRows({ profiles }: ProviderStatus) {
  const rows = profiles.flatMap(({ id, models }) => {
    const names = models.length ? models.map(modelName) : ["no models reported"];
    return names.map((name) => chunk(`  ${id} · ${name}`));
  });
  return rows.length ? rows : [TONE.subtle.fg("  no profiles")];
}

function providerRow(status: ProviderStatus, picked: boolean) {
  const label = `${status.provider.padEnd(7)}${versionLabel(status)}`;
  if (!picked) {
    return TONE.cream.fg(`  ${label}`);
  }
  return bold(TONE.accent.fg(`› ${label}${status.installed ? "  u update" : ""}`));
}

function supportNote(supported: boolean | null) {
  return supported === null
    ? "checking provider support… · r retry"
    : "host does not support provider updates";
}

function noteRows({ supported, busy, loadError, result }: ProvidersPanel) {
  return [
    TONE.yellow.fg(supported ? busy : supportNote(supported)),
    TONE.red.fg(loadError),
    (result?.failed ? TONE.red : TONE.cream).fg(result?.text ?? ""),
  ].filter(({ text }) => text);
}

export function providersText(panel: ProvidersPanel, host: string | null, width: number) {
  const title = `providers · ${host ?? "local"} · ↑↓ pick · r refresh · ${pageKeys} scroll · tab general · esc closes`;
  const picked = panel.statuses[panel.row];
  const rows = [
    bold(TONE.cream.fg(title)),
    chunk(""),
    ...panel.statuses.map((status) => providerRow(status, status === picked)),
    ...noteRows(panel),
    ...(picked ? [chunk(""), ...catalogRows(picked)] : []),
  ];
  return new StyledText(
    rows.flatMap((row) => [
      { ...row, text: clipCells(stripTerminalEscapes(row.text), width) },
      chunk("\n"),
    ]),
  );
}
