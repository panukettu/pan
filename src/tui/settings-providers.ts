import { bold, StyledText, type TextChunk } from "@opentui/core";

import { cells, clipCells } from "../native/cells.ts";
import { stripTerminalEscapes } from "../shared/ansi.ts";
import { errorText } from "../shared/errors.ts";
import type { PanClient, ProviderId, ProviderStatus, SessionModel } from "../types.ts";
import { chunk, TONE } from "./theme.ts";

type Activity =
  | { kind: "idle" | "loading" }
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

function feedback(activity: Activity) {
  switch (activity.kind) {
    case "loading": {
      return [TONE.cream.fg("loading providers…")];
    }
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
  supported = false;
  private activity: Activity = { kind: "idle" };
  private statuses: ProviderStatus[] = [];
  private row = 0;
  private models: string[] = [];
  private offset = 0;
  private page = 1;

  private get busy() {
    return this.activity.kind === "loading" || this.activity.kind === "updating";
  }

  async load(client: PanClient) {
    if (!this.supported || this.busy) {
      return;
    }
    const selected = this.statuses[this.row]?.provider;
    this.activity = { kind: "loading" };
    this.statuses = [];
    try {
      this.statuses = await client.providerStatus();
      this.row = Math.max(
        0,
        this.statuses.findIndex((s) => s.provider === selected),
      );
      this.pick(0);
      this.activity = { kind: "idle" };
    } catch (error) {
      this.activity = { kind: "error", message: `provider status failed · ${errorText(error)}` };
    }
  }

  async update(client: PanClient) {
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
        this.pick(0);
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
    const selected = this.statuses[this.row];
    this.models = selected ? catalog(selected) : [];
    this.offset = 0;
  }

  scroll(delta: number) {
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
      return this.activity.kind === "idle" ? [TONE.subtle.fg("no providers")] : [];
    }
    const visible = height >= this.statuses.length + 2 ? this.statuses : [selected];
    return [
      ...visible.map((s) => this.providerRow(s, width)),
      ...this.catalogRows(height - visible.length),
    ];
  }

  private catalogRows(height: number) {
    this.page = Math.max(1, height - 1);
    this.scroll(0);
    const total = this.models.length;
    const models = this.models.slice(this.offset, this.offset + this.page);
    const range = `${this.offset + 1}–${this.offset + models.length}/${total}`;
    const heading = total > this.page ? `PgUp/PgDn models ${range}` : "last reported models";
    const rows = total ? models.map(chunk) : [TONE.subtle.fg("  no profiles")];
    if (height > 1) {
      rows.unshift(TONE.cyan.fg(`↑↓ pick · ${heading} · r refresh`));
    }
    return rows;
  }

  render(host: string | null, width: number, height: number) {
    const rows = [bold(TONE.cream.fg(titleFor(host, width)))];
    if (!this.supported) {
      rows.push(TONE.yellow.fg("host does not support provider updates"));
    } else {
      rows.push(...feedback(this.activity));
      if (!this.statuses.length && !this.busy) {
        rows.push(TONE.cyan.fg("r refresh"));
      }
      rows.push(...this.details(width, height - rows.length));
    }
    return lines(rows, width);
  }
}
