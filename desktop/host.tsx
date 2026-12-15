import { useEffect, useState, useTransition } from "react";

import type { UsageReport } from "../src/client/client.ts";
import { VERSION } from "../src/shared/version.ts";
import type { Workspace } from "./desk.ts";
import { Icon } from "./icons.tsx";

interface Props {
  desk: Workspace;
}
interface ToggleProps {
  name: string;
  checked: boolean;
  disabled: boolean;
  change: (active: boolean) => Promise<unknown>;
  report: (message: string) => void;
}

function Toggle({ name, checked, disabled, change, report }: ToggleProps) {
  const [busy, start] = useTransition();
  return (
    <label>
      {name}
      <input
        type="checkbox"
        aria-label={name}
        disabled={disabled || busy}
        checked={checked}
        onChange={(event) => {
          const active = event.target.checked;
          start(async () => {
            report("");
            try {
              await change(active);
            } catch (error) {
              report(String(error));
            }
          });
        }}
      />
    </label>
  );
}

export function Host({ desk }: Props) {
  const { hostSettings, remote, awake, connection } = desk.snapshot();
  const [error, setError] = useState("");
  const disabled = connection !== "connected";
  const lock = disabled || Boolean(remote);
  return (
    <section className="preferences">
      <Versions desk={desk} />
      <Toggle
        name="new worktrees"
        checked={hostSettings?.worktree === "worktree"}
        disabled={lock}
        report={setError}
        change={async (value) => desk.settings({ worktree: value ? "worktree" : "none" })}
      />
      <Toggle
        name="clean up merged worktrees"
        checked={hostSettings?.worktreeCleanup === "delete"}
        disabled={lock}
        report={setError}
        change={async (value) => desk.settings({ worktreeCleanup: value ? "delete" : "keep" })}
      />
      <Toggle
        name={awake.lidClosed ? "keep awake · lid closed" : "keep awake"}
        checked={awake.active}
        disabled={disabled}
        report={setError}
        change={async (active) => desk.api.amphetamine(active)}
      />
      {error && <p role="alert">{error}</p>}
    </section>
  );
}

function Report({ report }: { report: UsageReport }) {
  return (
    <section>
      <strong>{report.label}</strong>
      {report.windows.map((w) => (
        <div className="quota" key={w.label}>
          <span>{w.label}</span>
          <meter min={0} max={100} value={w.usedPercent} aria-label={w.label} />
          <span>{Math.round(w.usedPercent)}%</span>
          {w.resetsAt && <small>resets {new Date(w.resetsAt).toLocaleString()}</small>}
        </div>
      ))}
      {report.note && <p>{report.note}</p>}
      {report.error && <p role="alert">{report.error}</p>}
    </section>
  );
}

function useUsage(desk: Workspace) {
  const [reports, setReports] = useState<UsageReport[] | null>(null);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const results = await desk.api.usage(refresh > 0);
        if (active) {
          setReports(results);
          setError("");
        }
      } catch (error) {
        if (active) {
          setError(String(error));
        }
      }
    };
    void load();
    const timer = setInterval(load, 120_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [desk, refresh]);
  return { reports, error, refresh, setRefresh };
}
export function Usage({ desk }: Props) {
  const { reports, error, refresh, setRefresh } = useUsage(desk);
  return (
    <div className="quotas">
      {reports?.map((item) => (
        <Report key={item.source} report={item} />
      ))}
      {!reports && !error && <p>loading…</p>}
      {reports?.length === 0 && <p>no usage</p>}
      {error && <p role="alert">{error}</p>}
      <button type="button" onClick={() => setRefresh(refresh + 1)}>
        <Icon name="refresh" />
        refresh usage
      </button>
    </div>
  );
}

function Versions({ desk }: Props) {
  const { remote, version, connection } = desk.snapshot();
  return (
    <p className="host-versions">
      <span>desktop {VERSION}</span>
      <span>
        {remote || "local"} · {version || connection}
      </span>
    </p>
  );
}
