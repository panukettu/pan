import { Fragment, useEffect, useId, useState, useTransition } from "react";

import type { UsageReport, ModelCatalogMap, HostSettings } from "../src/client/client.ts";
import { errorText } from "../src/shared/errors.ts";
import {
  HOST_ROWS,
  settingLabel,
  dependentSettings,
  type HostPanel,
  type HostRow,
} from "../src/shared/settings.ts";
import { type Component, DESKTOP_VERSION } from "../src/shared/version.ts";
import { BootstrapSettings } from "./bootstrap.tsx";
import type { Workspace } from "./desk.ts";
import { Icon } from "./icons.tsx";
import type { UpdateSnapshot, UpdateTarget } from "./updater.ts";

interface Props {
  desk: Workspace;
}
interface ReportProps extends Props {
  report: (error: string) => void;
}

function Awake({ desk, report }: ReportProps) {
  const { awake, connection } = desk.snapshot();
  const [busy, start] = useTransition();
  const change = (active: boolean) => {
    start(async () => {
      report("");
      try {
        await desk.api.amphetamine(active);
      } catch (error) {
        report(errorText(error));
      }
    });
  };
  return (
    <Switch
      name={awake.lidClosed ? "keep awake · lid closed" : "keep awake"}
      checked={awake.active}
      disabled={connection !== "connected" || busy}
      change={change}
    />
  );
}

const names: Record<HostRow["key"], string> = {
  worktree: "new worktrees",
  "worktreeCleanup.release": "delete clean worktrees on release",
  "worktreeCleanup.archive": "release and delete clean worktrees on archive",
  permissions: "default permissions",
  askProfile: "ask profile",
  handoffChars: "handoff characters",
  consultChars: "consult characters",
  compactAt: "auto-compact at",
  categorizationLevel: "categorization level",
  "img.provider": "image provider",
  "img.aspectRatio": "image aspect ratio",
  "web.provider": "web search provider",
  "handyman.profile": "profile",
  "handyman.model": "model",
  "handyman.effort": "effort",
  "panchestrator.profile": "profile",
  "panchestrator.model": "model",
  "panchestrator.effort": "effort",
  "panchestrator.permissions": "permissions",
  "panchestrator.maxAgents": "max agents",
  "panchestrator.worktree": "worker worktrees",
};

function modelLabel(
  panel: HostPanel,
  key: "panchestrator.model" | "handyman.model",
  option: string,
) {
  const role = key.startsWith("panchestrator.") ? "panchestrator" : "handyman";
  const list = panel.models[panel.values[`${role}.profile`]] ?? [];
  return list.find((m) => m.name === option || m.id === option)?.label || option;
}

function optionLabel(panel: HostPanel, key: HostRow["key"], option: string | number | null) {
  if (key === "categorizationLevel" || key === "compactAt") {
    return settingLabel(key, option);
  }
  if (typeof option === "number") {
    return option.toLocaleString();
  }
  if (option === null) {
    return "default";
  }
  if (key === "panchestrator.model" || key === "handyman.model") {
    return modelLabel(panel, key, option);
  }
  return option;
}

interface FieldProps {
  panel: HostPanel;
  row: HostRow;
  disabled: boolean;
  save: (patch: Partial<HostSettings>) => Promise<void>;
}

interface SwitchProps {
  name: string;
  checked: boolean;
  disabled: boolean;
  change: (active: boolean) => void;
}

function Switch({ name, checked, disabled, change }: SwitchProps) {
  return (
    <label>
      {name}
      <input
        type="checkbox"
        aria-label={name}
        checked={checked}
        disabled={disabled}
        onChange={(event) => change(event.target.checked)}
      />
    </label>
  );
}
function Count({ panel, disabled, save }: Omit<FieldProps, "row">) {
  const id = useId();
  const key = "panchestrator.maxAgents";
  const value = panel.values[key];
  const change = (next: number) => void save({ [key]: next });
  return (
    <label htmlFor={id}>
      {names[key]}
      <span className="stepper">
        <button type="button" disabled={disabled || value <= 1} onClick={() => change(value - 1)}>
          -
        </button>
        <output id={id} aria-label={labelOf(key)}>
          {value}
        </output>
        <button type="button" disabled={disabled} onClick={() => change(value + 1)}>
          +
        </button>
      </span>
    </label>
  );
}

function labelOf(key: HostRow["key"]) {
  const [section] = key.split(".");
  const name = names[key];
  return section === "panchestrator" || section === "handyman" ? `${section} ${name}` : name;
}

interface ChoiceProps extends FieldProps {
  choices: (string | number | null)[];
  select: (index: number) => Promise<void>;
}

function Choice({ panel, row: { key }, disabled, choices, select }: ChoiceProps) {
  const value = panel.values[key];
  return (
    <label>
      {names[key]}
      <select
        aria-label={labelOf(key)}
        disabled={disabled || choices.length < 2}
        value={String(value ?? "")}
        onChange={(event) => void select(event.target.selectedIndex)}
      >
        {choices.map((option) => (
          <option key={option ?? ""} value={option ?? ""}>
            {optionLabel(panel, key, option)}
          </option>
        ))}
      </select>
    </label>
  );
}

function Field(props: FieldProps) {
  const { panel, row, disabled, save } = props;
  const { key } = row;
  if (key === "panchestrator.maxAgents") {
    return <Count panel={panel} disabled={disabled} save={save} />;
  }
  const value = panel.values[key];
  if (typeof value === "boolean") {
    return (
      <Switch
        name={names[key]}
        checked={value}
        disabled={disabled}
        change={(active) => void save({ [key]: active })}
      />
    );
  }
  const choices = [...new Set([...row.choices(panel), value])].filter(
    (choice) => typeof choice !== "boolean",
  );
  const select = async (index: number) => save({ [key]: choices[index] });
  if (key === "worktree" || key === "panchestrator.worktree") {
    return (
      <Switch
        name={names[key]}
        checked={value === choices[1]}
        disabled={disabled}
        change={(active) => void select(Number(active))}
      />
    );
  }
  return <Choice {...props} choices={choices} select={select} />;
}

async function loadCatalog(desk: Workspace) {
  try {
    return await desk.api.catalog();
  } catch {
    return {};
  }
}

function useHostDefaults(desk: Workspace, report: (error: string) => void) {
  const [models, setModels] = useState<ModelCatalogMap>({});
  const { connection } = desk.snapshot();
  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const [catalog] = await Promise.all([loadCatalog(desk), desk.settings()]);
        if (active) {
          setModels(catalog);
        }
      } catch (error) {
        if (active) {
          report(errorText(error));
        }
      }
    };
    if (connection === "connected") {
      void load();
    }
    return () => {
      active = false;
    };
  }, [desk, connection, report]);
  return models;
}

interface DefaultsProps extends Props {
  panel: HostPanel;
  report: (error: string) => void;
}

function Defaults({ desk, panel, report }: DefaultsProps) {
  const { remote, connection, settingsBusy } = desk.snapshot();
  const disabled = connection !== "connected" || Boolean(remote) || settingsBusy;
  const save = async (patch: Partial<HostSettings>) => {
    report("");
    try {
      await desk.settings({ ...patch, ...dependentSettings(panel, patch) });
    } catch (error) {
      report(errorText(error));
    }
  };
  return HOST_ROWS.map((row) => (
    <Fragment key={row.key}>
      {row.key.endsWith(".profile") && <h3>{row.key.split(".")[0]}</h3>}
      <Field row={row} panel={panel} disabled={disabled} save={save} />
      {row.key === "worktreeCleanup.archive" && <BootstrapSettings desk={desk} />}
    </Fragment>
  ));
}

export function Host({ desk }: Props) {
  const { hostSettings, profiles } = desk.snapshot();
  const [error, setError] = useState("");
  const models = useHostDefaults(desk, setError);
  return (
    <section className="preferences host-defaults">
      <Versions desk={desk} report={setError} />
      {error && <p role="alert">{error}</p>}
      <Awake desk={desk} report={setError} />
      {hostSettings && (
        <Defaults
          desk={desk}
          panel={{ values: hostSettings, models, profiles: profiles.map((p) => p.id) }}
          report={setError}
        />
      )}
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
          setError(errorText(error));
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

function Versions({ desk, report }: ReportProps) {
  const { remote, version, connection } = desk.snapshot();
  return (
    <>
      <p className="host-versions">
        <span>desktop {DESKTOP_VERSION}</span>
        <span>
          {remote || "local"} · {version || connection}
        </span>
      </p>
      {!remote && <Updates desk={desk} report={report} />}
    </>
  );
}

type UpdateAction = UpdateTarget | "check";
const COMPONENTS: Component[] = ["desktop", "core"];

interface UpdateRowProps {
  name: Component;
  snapshot: UpdateSnapshot;
  disabled: boolean;
  run: (action: UpdateAction) => void;
}

function UpdateRow({ name, snapshot, disabled, run }: UpdateRowProps) {
  const update = snapshot[name];
  const desktop = name === "desktop";
  const label = desktop ? "restart to update" : `update ${name}`;
  return (
    <span className="update">
      <span>
        {name} {update.installed ?? update.current} → {update.latest}
      </span>
      {desktop && !snapshot.desktop.native ? (
        <small>{update.note}</small>
      ) : (
        <button type="button" aria-label={label} disabled={disabled} onClick={() => run(name)}>
          {desktop ? label : "update"}
        </button>
      )}
    </span>
  );
}

function UpdateStatus({ snapshot, disabled, run }: Omit<UpdateRowProps, "name">) {
  const available = COMPONENTS.filter((name) => snapshot[name].available);
  const applicable = available.filter((name) => name !== "desktop" || snapshot.desktop.native);
  return (
    <>
      {available.map((name) => (
        <UpdateRow key={name} name={name} snapshot={snapshot} disabled={disabled} run={run} />
      ))}
      {!available.length && !snapshot.error && <span>up to date</span>}
      {applicable.length > 1 && (
        <button type="button" disabled={disabled} onClick={() => run("all")}>
          update all
        </button>
      )}
      {snapshot.core.restartDaemon && <span>core updated · restart daemon</span>}
      {snapshot.error && <span role="alert">{snapshot.error}</span>}
    </>
  );
}

function Updates({ desk, report }: ReportProps) {
  const [snapshot, setSnapshot] = useState<UpdateSnapshot | null>(null);
  const [action, setAction] = useState<UpdateAction>("check");
  const [busy, start] = useTransition();
  const run = (next: UpdateAction) => {
    setAction(next);
    start(async () => {
      report("");
      try {
        setSnapshot(
          next === "check" ? await desk.api.checkUpdates() : await desk.api.applyUpdate(next),
        );
      } catch (error) {
        report(errorText(error));
      }
    });
  };
  return (
    <div className="updates" role="group" aria-label="updates">
      <button type="button" disabled={busy} onClick={() => run("check")}>
        {busy && action === "check" ? "checking…" : "check for updates"}
      </button>
      {snapshot && <UpdateStatus snapshot={snapshot} disabled={busy} run={run} />}
    </div>
  );
}
