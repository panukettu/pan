import { bold, StyledText, type TextChunk } from "@opentui/core";

import { cells, clipCells } from "../native/cells.ts";
import { stripTerminalEscapes } from "../shared/ansi.ts";
import { errorText } from "../shared/errors.ts";
import type { PanClient, ProviderId, ProviderStatus, SessionModel } from "../types.ts";
import { chunk, TONE } from "./theme.ts";

type StatusRead = { kind: "idle" | "loading" | "ready" } | { kind: "error"; message: string };

type Update =
  | { kind: "idle" }
  | { kind: "updating"; provider: ProviderId }
  | { kind: "finished" | "error"; message: string };

function modelName(model: SessionModel) {
  return [...new Set([model.name, model.label, model.id])].filter(Boolean).join(" · ");
}

function catalog(status: ProviderStatus) {
  return status.profiles.flatMap(({ id, models }) => {
    const names = models.length ? models.map(modelName) : ["no models reported"];
    return names.map((name) => `  ${id} · ${name}`);
  });
}

function version(status: ProviderStatus) {
  if (!status.installed) {
    return "not installed";
  }
  return status.version ?? "version unknown";
}

function versionChange(before: string | null, after: string | null) {
  if (before === null || after === null) {
    return "updater finished";
  }
  return before === after ? "version unchanged" : `${before} → ${after}`;
}

function feedback(activity: Update) {
  switch (activity.kind) {
    case "updating": {
      return [TONE.yellow.fg(`updating ${activity.provider}…`)];
    }
    case "finished": {
      return [TONE.cream.fg(activity.message)];
    }
    case "error": {
      return [TONE.red.fg(activity.message)];
    }
    default: {
      return [];
    }
  }
}

function titleFor(host: string | null, width: number) {
  const target = `providers · ${host ?? "local"}`;
  const tab = `settings · ${target} · tab general`;
  const full = `${tab} · esc closes`;
  if (cells(full) <= width) {
    return full;
  }
  return cells(tab) <= width ? tab : target;
}

function lines(rows: TextChunk[], width: number) {
  return new StyledText(
    rows.flatMap((row, i) => [
      chunk(i ? "\n " : " "),
      { ...row, text: clipCells(stripTerminalEscapes(row.text), width) },
    ]),
  );
}

export class ProviderSettings {
  supported: boolean | undefined;
  private read: StatusRead = { kind: "idle" };
  private activity: Update = { kind: "idle" };
  private statuses: ProviderStatus[] = [];
  private row = 0;
  private models: string[] = [];
  private offset = 0;
  private page = 0;

  private get busy() {
    return this.read.kind === "loading" || this.activity.kind === "updating";
  }

  async load(client: Pick<PanClient, "providerStatus">, reason: "open" | "refresh" = "open") {
    if (!this.supported || this.busy) {
      return;
    }
    if (reason === "refresh") {
      this.activity = { kind: "idle" };
    }
    this.read = { kind: "loading" };
    try {
      this.replaceStatuses(await client.providerStatus());
      this.read = { kind: "ready" };
    } catch (error) {
      this.read = { kind: "error", message: `provider status failed · ${errorText(error)}` };
    }
  }

  private replaceStatuses(statuses: ProviderStatus[]) {
    const selected = this.statuses[this.row]?.provider;
    const index = statuses.findIndex((status) => status.provider === selected);
    this.statuses = statuses;
    this.row = Math.max(0, index);
    if (index === -1) {
      this.offset = 0;
    }
    this.refreshCatalog();
  }

  async update(client: Pick<PanClient, "updateProvider">) {
    const index = this.row;
    const selected = this.statuses[index];
    if (!this.supported || this.busy || !selected?.installed) {
      return;
    }
    this.activity = { kind: "updating", provider: selected.provider };
    try {
      const refreshed = await client.updateProvider(selected.provider);
      this.statuses = this.statuses.with(index, refreshed);
      if (this.row === index) {
        this.refreshCatalog();
      }
      this.activity = {
        kind: "finished",
        message: `${selected.provider} · ${versionChange(selected.version, refreshed.version)}`,
      };
    } catch (error) {
      this.activity = {
        kind: "error",
        message: `${selected.provider} update failed · ${errorText(error)}`,
      };
    }
  }

  pick(delta: number) {
    const count = this.statuses.length;
    this.row = count ? (this.row + delta + count) % count : 0;
    this.offset = 0;
    this.refreshCatalog();
  }

  private refreshCatalog() {
    const selected = this.statuses[this.row];
    this.models = selected ? catalog(selected) : [];
  }

  scroll(delta: number) {
    if (!this.page) {
      return;
    }
    const last = Math.max(0, this.models.length - this.page);
    this.offset = Math.max(0, Math.min(last, this.offset + delta));
  }

  navigate(key: string) {
    const steps: Record<string, number> = {
      left: -1,
      right: 1,
      pageup: -this.page,
      pagedown: this.page,
      home: -Infinity,
      end: Infinity,
    };
    this.scroll(steps[key] ?? 0);
  }

  private providerRow(status: ProviderStatus, width: number) {
    const label = `${status.provider.padEnd(8)}${version(status)}`;
    if (status !== this.statuses[this.row]) {
      return TONE.cream.fg(`  ${label}`);
    }
    const action = status.installed && !this.busy ? "[u update]" : "";
    const line = `› ${label}  ${action}`;
    const compact = `› ${status.provider} ${action} ${version(status)}`;
    return bold(TONE.accent.fg(cells(line) <= width ? line : compact));
  }

  private details(width: number, height: number) {
    const selected = this.statuses[this.row];
    if (!selected) {
      return this.read.kind === "ready" ? [TONE.subtle.fg("no providers")] : [];
    }
    const visible = height >= this.statuses.length + 2 ? this.statuses : [selected];
    return [
      ...visible.map((s) => this.providerRow(s, width)),
      ...this.catalogRows(height - visible.length),
    ];
  }

  private catalogRows(height: number) {
    if (height <= 0) {
      return [];
    }
    this.page = Math.max(1, height - 1);
    this.scroll(0);
    const total = this.models.length;
    const models = this.models.slice(this.offset, this.offset + this.page);
    const rows = total ? models.map(chunk) : [TONE.subtle.fg("  no profiles")];
    if (height > 1) {
      rows.unshift(this.catalogHeading(models.length));
    }
    return rows;
  }

  private catalogHeading(shown: number) {
    if (this.models.length <= shown) {
      return TONE.cyan.fg("↑↓ pick · last reported models · r refresh");
    }
    const range = `${this.offset + 1}–${this.offset + shown}/${this.models.length}`;
    return TONE.cyan.fg(
      `↑↓ pick · PgUp/PgDn models ${range} · r refresh · ←→ scroll · home/end jump`,
    );
  }

  private statusRows() {
    if (this.read.kind === "loading") {
      return [TONE.cream.fg("loading providers…")];
    }
    if (this.read.kind === "error") {
      return [TONE.red.fg(this.read.message)];
    }
    return [];
  }

  private body(width: number, height: number) {
    const rows = [...feedback(this.activity), ...this.statusRows()];
    if (height > rows.length) {
      rows.push(...this.details(width, height - rows.length));
    }
    if (!this.statuses.length && !this.busy && height > rows.length) {
      rows.push(TONE.cyan.fg("r refresh"));
    }
    return rows;
  }

  render(host: string | null, width: number, height: number, unavailable = "") {
    this.page = 0;
    const rows = [bold(TONE.cream.fg(titleFor(host, width)))];
    if (unavailable) {
      rows.push(TONE.yellow.fg(unavailable));
    } else if (this.supported === undefined) {
      rows.push(TONE.cream.fg("checking provider support… · r retry"));
    } else if (!this.supported) {
      rows.push(TONE.yellow.fg("host does not support provider updates"));
    } else {
      rows.push(...this.body(width, height - 1));
    }
    return lines(rows.slice(0, Math.max(0, height)), width);
  }
}
