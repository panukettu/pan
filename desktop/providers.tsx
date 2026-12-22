import { type ReactNode, useEffect, useState } from "react";

import type { ProviderId, ProviderStatus, SessionModel } from "../src/client/client.ts";
import type { Workspace } from "./desk.ts";

interface Props {
  desk: Workspace;
}

type Action = "load" | ProviderId;
type Profile = ProviderStatus["profiles"][number];

interface Outcome {
  action: Action;
  text: string;
  failed: boolean;
}

const PREVIEW = 8;

function failure(action: Action, error: unknown): Outcome {
  return { action, text: error instanceof Error ? error.message : String(error), failed: true };
}

function textOf(outcome: Outcome | null, action: Action, failed: boolean) {
  return outcome?.action === action && outcome.failed === failed ? outcome.text : "";
}

function versionChange(before: string | null, after: string | null) {
  if (!before || !after) {
    return "update finished";
  }
  return before === after ? "version unchanged" : `${before} → ${after}`;
}

function replaced(list: ProviderStatus[] | null, next: ProviderStatus) {
  return list?.map((status) => (status.provider === next.provider ? next : status)) ?? null;
}

async function readStatuses(
  desk: Workspace,
  setStatuses: (list: ProviderStatus[]) => void,
  setOutcome: (outcome: Outcome | null) => void,
) {
  try {
    setStatuses(await desk.api.providerStatus());
    setOutcome(null);
  } catch (error) {
    setOutcome(failure("load", error));
  }
}

function useProviders(desk: Workspace, enabled: boolean) {
  const [statuses, setStatuses] = useState<ProviderStatus[] | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [action, setAction] = useState<Action | null>(null);
  useEffect(() => {
    if (enabled) {
      void readStatuses(desk, setStatuses, setOutcome);
    }
  }, [desk, enabled]);
  const refresh = async () => {
    setAction("load");
    await readStatuses(desk, setStatuses, setOutcome);
    setAction(null);
  };
  const update = async ({ provider, version }: ProviderStatus) => {
    setAction(provider);
    setOutcome(null);
    try {
      const next = await desk.api.updateProvider(provider);
      setStatuses((list) => replaced(list, next));
      setOutcome({ action: provider, text: versionChange(version, next.version), failed: false });
    } catch (error) {
      setOutcome(failure(provider, error));
    }
    setAction(null);
  };
  return { statuses, outcome, action, refresh, update };
}

type ProviderState = ReturnType<typeof useProviders>;

interface View {
  state: ProviderState;
  target: string;
  query: string;
  loading: boolean;
  busy: boolean;
  disabled: boolean;
}

function flagsOf(state: ProviderState, enabled: boolean) {
  const loading = enabled && !state.statuses && state.outcome?.action !== "load";
  const busy = loading || state.action !== null;
  return { loading, busy, disabled: busy || !enabled };
}

function matches(model: SessionModel, query: string) {
  const needle = query.trim().toLowerCase();
  return [model.name, model.label, model.id].some((text) => text.toLowerCase().includes(needle));
}

function countLabel(matched: number, total: number) {
  if (!total) {
    return "no models reported";
  }
  if (matched !== total) {
    return `${matched} / ${total}`;
  }
  return `${total} ${total === 1 ? "model" : "models"}`;
}

function Model({ model }: { model: SessionModel }) {
  const label = model.label || model.name;
  return (
    <li>
      <span className="trim">{label}</span>
      {label !== model.name && <small className="trim">{model.name}</small>}
    </li>
  );
}

interface ProfileProps {
  profile: Profile;
  query: string;
}

function ProfileModels({ profile: { id, models }, query }: ProfileProps) {
  const [expanded, setExpanded] = useState(false);
  const matched = models.filter((model) => matches(model, query));
  const shown = expanded ? matched : matched.slice(0, PREVIEW);
  const toggle = expanded ? "show fewer" : `show all ${matched.length}`;
  return (
    <div className="provider-profile">
      <p>
        <span className="trim">{id}</span>
        <span>{countLabel(matched.length, models.length)}</span>
      </p>
      {models.length > 0 && (
        <ul aria-label={`${id} models`}>
          {shown.map((model) => (
            <Model key={model.name} model={model} />
          ))}
        </ul>
      )}
      {matched.length > PREVIEW && (
        <button
          type="button"
          aria-expanded={expanded}
          aria-label={`${toggle} ${id} models`}
          onClick={() => setExpanded(!expanded)}
        >
          {toggle}
        </button>
      )}
    </div>
  );
}

interface ActProps {
  label?: string;
  disabled: boolean;
  run: () => Promise<void>;
  children: ReactNode;
}

function Act({ label, disabled, run, children }: ActProps) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-disabled={disabled}
      onClick={() => {
        if (!disabled) {
          void run();
        }
      }}
    >
      {children}
    </button>
  );
}

function Alert({ text }: { text: string }) {
  return text ? (
    <p role="alert" className="error">
      {text}
    </p>
  ) : null;
}

function versionLabel({ installed, version }: ProviderStatus) {
  if (!installed) {
    return "not installed";
  }
  return version ?? "version unknown";
}

interface RowProps extends View {
  status: ProviderStatus;
}

function ProviderHead({ status, state, target, disabled }: RowProps) {
  const { provider, installed } = status;
  return (
    <div className="provider-head">
      <h3 className={provider}>{provider}</h3>
      <span className={installed ? "provider-version" : "provider-version missing"}>
        {versionLabel(status)}
      </span>
      <span role="status">{textOf(state.outcome, provider, false)}</span>
      {installed && (
        <Act
          label={`update ${provider} on ${target}`}
          disabled={disabled}
          run={async () => state.update(status)}
        >
          {state.action === provider ? "updating…" : "update"}
        </Act>
      )}
    </div>
  );
}

function ProviderRow(props: RowProps) {
  const { provider, profiles } = props.status;
  return (
    <div role="group" aria-label={provider} className="provider">
      <ProviderHead {...props} />
      <Alert text={textOf(props.state.outcome, provider, true)} />
      {!profiles.length && <p className="providers-note">no profiles</p>}
      {profiles.map((profile) => (
        <ProfileModels key={profile.id} profile={profile} query={props.query} />
      ))}
    </div>
  );
}

function ProviderList(view: View) {
  const { statuses, outcome } = view.state;
  return (
    <>
      <Alert text={textOf(outcome, "load", true)} />
      {view.loading && <p className="providers-note">loading…</p>}
      {statuses?.length === 0 && <p className="providers-note">no providers</p>}
      {statuses?.map((status) => (
        <ProviderRow key={status.provider} {...view} status={status} />
      ))}
    </>
  );
}

interface ToolsProps extends View {
  setQuery: (value: string) => void;
}

function Tools({ state, disabled, query, setQuery }: ToolsProps) {
  return (
    <>
      <input
        type="search"
        aria-label="filter models"
        placeholder="filter models"
        spellCheck={false}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />
      <Act disabled={disabled} run={state.refresh}>
        {state.action === "load" ? "refreshing…" : "refresh"}
      </Act>
    </>
  );
}

function targetOf(desk: Workspace) {
  return desk.snapshot().remote || "local";
}

function Target({ desk }: Props) {
  const { connection } = desk.snapshot();
  return (
    <span className="trim">
      agent CLIs on {targetOf(desk)}
      {connection !== "connected" && ` · ${connection}`}
    </span>
  );
}

export function Providers({ desk }: Props) {
  const { connection, host } = desk.snapshot();
  const supported = host?.capabilities.includes("providerUpdates") ?? false;
  const enabled = supported && connection === "connected";
  const state = useProviders(desk, enabled);
  const [query, setQuery] = useState("");
  const view: View = { state, query, target: targetOf(desk), ...flagsOf(state, enabled) };
  return (
    <section className="providers" aria-label="providers" aria-busy={view.busy}>
      <div className="providers-head">
        <Target desk={desk} />
        {supported && <Tools {...view} setQuery={setQuery} />}
      </div>
      {host && !supported && (
        <p className="providers-note">{view.target} host cannot report providers</p>
      )}
      {supported && <ProviderList {...view} />}
    </section>
  );
}
