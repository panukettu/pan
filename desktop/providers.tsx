import { type ReactNode, useEffect, useState, useSyncExternalStore } from "react";

import type { ProviderId, ProviderStatus, SessionModel } from "../src/client/client.ts";
import type { Workspace } from "./desk.ts";
import type { ProviderView } from "./provider-updates.ts";

interface Props {
  desk: Workspace;
}

type Profile = ProviderStatus["profiles"][number];

const PREVIEW = 8;

function resultOf({ result }: ProviderView, provider: ProviderId, failed: boolean) {
  return result?.provider === provider && result.failed === failed ? result.text : "";
}

function useProviders(desk: Workspace, enabled: boolean) {
  const { providers } = desk;
  const view = useSyncExternalStore(providers.subscribe, providers.snapshot);
  useEffect(() => {
    if (enabled) {
      void providers.read();
    }
  }, [providers, enabled]);
  return { ...view, refresh: providers.read, update: providers.update };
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
  const loading = enabled && !state.statuses && !state.loadError;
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

function Model({ model: { name, label, id } }: { model: SessionModel }) {
  const shown = label || name;
  const detail = [shown !== name && name, id !== name && id !== shown && id]
    .filter(Boolean)
    .join(" · ");
  return (
    <li>
      <span className="trim" title={shown}>
        {shown}
      </span>
      {detail && (
        <small className="trim" title={detail}>
          {detail}
        </small>
      )}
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
      <span role="status">{resultOf(state, provider, false)}</span>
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
      <Alert text={resultOf(props.state, provider, true)} />
      {!profiles.length && <p className="providers-note">no profiles</p>}
      {profiles.map((profile) => (
        <ProfileModels key={profile.id} profile={profile} query={props.query} />
      ))}
    </div>
  );
}

function ProviderList(view: View) {
  const { statuses, loadError } = view.state;
  return (
    <>
      <Alert text={loadError} />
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
