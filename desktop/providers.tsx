import { useEffect, useState, useSyncExternalStore } from "react";

import type { ProviderStatus, SessionModel } from "../src/client/client.ts";
import { versionLabel } from "../src/shared/providers.ts";
import type { Workspace } from "./desk.ts";
import type { ProviderView } from "./provider-updates.ts";

const PREVIEW = 8;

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
  profile: ProviderStatus["profiles"][number];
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

function Alert({ text }: { text: string }) {
  return text ? (
    <p role="alert" className="error">
      {text}
    </p>
  ) : null;
}

interface RowProps {
  status: ProviderStatus;
  view: ProviderView;
  target: string;
  query: string;
  disabled: boolean;
  update: (status: ProviderStatus) => Promise<void>;
}

function ProviderHead({ status, view, target, disabled, update }: RowProps) {
  const { provider, installed } = status;
  const { action, result } = view;
  return (
    <div className="provider-head">
      <h3 className={provider}>{provider}</h3>
      <span className={installed ? "provider-version" : "provider-version missing"}>
        {versionLabel(status)}
      </span>
      <span role="status">{result?.provider === provider && !result.failed && result.text}</span>
      {installed && (
        <button
          type="button"
          aria-label={`update ${provider} on ${target}`}
          disabled={disabled}
          onClick={() => void update(status)}
        >
          {action === provider ? "updating…" : "update"}
        </button>
      )}
    </div>
  );
}

function ProviderRow(props: RowProps) {
  const { provider, profiles } = props.status;
  const { result } = props.view;
  return (
    <div role="group" aria-label={provider} className="provider">
      <ProviderHead {...props} />
      <Alert text={result?.provider === provider && result.failed ? result.text : ""} />
      {!profiles.length && <p className="providers-note">no profiles</p>}
      {profiles.map((profile) => (
        <ProfileModels key={profile.id} profile={profile} query={props.query} />
      ))}
    </div>
  );
}

interface ToolsProps {
  query: string;
  setQuery: (value: string) => void;
  loading: boolean;
  disabled: boolean;
  refresh: () => Promise<void>;
}

function Tools({ query, setQuery, loading, disabled, refresh }: ToolsProps) {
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
      <button type="button" disabled={disabled} onClick={() => void refresh()}>
        {loading ? "refreshing…" : "refresh"}
      </button>
    </>
  );
}

function useProviders(desk: Workspace) {
  const { providers } = desk;
  const { connection, host } = desk.snapshot();
  const supported = host?.capabilities.includes("providerUpdates") ?? false;
  const enabled = supported && connection === "connected";
  useEffect(() => {
    if (enabled) {
      void providers.read();
    }
  }, [providers, enabled]);
  const view = useSyncExternalStore(providers.subscribe, providers.snapshot);
  return { supported, view, disabled: !enabled || view.action !== null };
}

function Target({ connection, remote }: ReturnType<Workspace["snapshot"]>) {
  return (
    <span className="trim">
      agent CLIs on {remote || "local"}
      {connection !== "connected" && ` · ${connection}`}
    </span>
  );
}

function ProviderList(props: Omit<RowProps, "status">) {
  const { statuses, loadError, action } = props.view;
  return (
    <>
      <Alert text={loadError} />
      {!statuses && action === "load" && <p className="providers-note">loading…</p>}
      {statuses?.map((status) => (
        <ProviderRow key={status.provider} {...props} status={status} />
      ))}
    </>
  );
}

export function Providers({ desk }: { desk: Workspace }) {
  const state = desk.snapshot();
  const { read, update } = desk.providers;
  const target = state.remote || "local";
  const { supported, view, disabled } = useProviders(desk);
  const [query, setQuery] = useState("");
  const loading = view.action === "load";
  return (
    <section className="providers" aria-label="providers" aria-busy={view.action !== null}>
      <div className="providers-head">
        <Target {...state} />
        {supported && <Tools {...{ query, setQuery, loading, disabled }} refresh={read} />}
      </div>
      {state.host && !supported && (
        <p className="providers-note">{target} host cannot report providers</p>
      )}
      {supported && <ProviderList {...{ view, target, query, disabled, update }} />}
    </section>
  );
}
