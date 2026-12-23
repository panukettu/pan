import { useCallback, useEffect, useRef, useState } from "react";

import type {
  McpOAuthRequest,
  McpRelayConfig,
  McpServerStatus,
  McpServersPatch,
} from "../src/client/client.ts";
import type { Workspace } from "./desk.ts";
import { TextField } from "./mcp-fields.tsx";
import { OAuthFields, SignInButtons } from "./mcp-oauth-fields.tsx";
import {
  NO_OAUTH,
  oauthDraft,
  type OAuthDraft,
  parseOAuth,
  requestSignIn,
  serverState,
} from "./mcp-oauth.ts";

interface Props {
  desk: Workspace;
}

interface Draft {
  name: string;
  editing: boolean;
  type: "http" | "stdio";
  url: string;
  headers: string;
  oauth: OAuthDraft;
  command: string;
  args: string;
  env: string;
  cwd: string;
}

function emptyDraft(): Draft {
  return {
    name: "",
    editing: false,
    type: "http",
    url: "",
    headers: "",
    oauth: NO_OAUTH,
    command: "",
    args: "",
    env: "",
    cwd: "",
  };
}

function formatPairs(values: Record<string, string> | undefined, sep: string) {
  return Object.entries(values ?? {})
    .map(([key, value]) => `${key}${sep}${value}`)
    .join("\n");
}

function draftFrom(server: McpServerStatus): Draft {
  const { config } = server;
  if (config.type === "http") {
    return {
      ...emptyDraft(),
      name: server.name,
      editing: true,
      type: "http",
      url: config.url,
      headers: formatPairs(config.headers, ": "),
      oauth: config.oauth ? oauthDraft(config.oauth) : NO_OAUTH,
    };
  }
  return {
    ...emptyDraft(),
    name: server.name,
    editing: true,
    type: "stdio",
    command: config.command,
    args: (config.args ?? []).join("\n"),
    env: formatPairs(config.env, "="),
    cwd: config.cwd ?? "",
  };
}

function parsePair(line: string, sep: ":" | "=", label: string): [string, string] {
  const at = line.indexOf(sep);
  const key = at > 0 ? line.slice(0, at).trim() : "";
  if (!key) {
    throw new Error(`${label} line must be KEY${sep}VALUE: ${line}`);
  }
  return [key, line.slice(at + 1).trim()];
}

function parsePairs(text: string, sep: ":" | "=", label: string) {
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  return Object.fromEntries(lines.map((line) => parsePair(line, sep, label)));
}

function parseDraft(draft: Draft): { name: string; config: McpRelayConfig } {
  const name = draft.name.trim();
  if (!name) {
    throw new Error("server name is required");
  }
  if (draft.type === "http") {
    const headers = parsePairs(draft.headers, ":", "header");
    return {
      name,
      config: {
        type: "http",
        url: draft.url.trim(),
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
        ...(draft.oauth.enabled ? { oauth: parseOAuth(draft.oauth) } : {}),
      },
    };
  }
  const args = draft.args
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const env = parsePairs(draft.env, "=", "env");
  const cwd = draft.cwd.trim();
  return {
    name,
    config: {
      type: "stdio",
      command: draft.command.trim(),
      ...(args.length > 0 ? { args } : {}),
      ...(Object.keys(env).length > 0 ? { env } : {}),
      ...(cwd ? { cwd } : {}),
    },
  };
}

function targetOf(config: McpRelayConfig) {
  return config.type === "http" ? config.url : [config.command, ...(config.args ?? [])].join(" ");
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

const SIGN_IN_POLL_MS = 1000;

interface ServerView {
  servers: McpServerStatus[] | null;
  loadError: string;
}

/** The host's servers. `show` a newer list drops the reads still on their way. */
function useServerView(desk: Workspace) {
  const [view, setView] = useState<ServerView>({ servers: null, loadError: "" });
  const latest = useRef(0);
  const show = useCallback((changes: Partial<ServerView>) => {
    latest.current += 1;
    setView((current) => ({ ...current, ...changes }));
  }, []);
  const read = useCallback(async () => {
    latest.current += 1;
    const seq = latest.current;
    let changes: Partial<ServerView>;
    try {
      changes = { servers: await desk.api.mcpServers(), loadError: "" };
    } catch (error) {
      changes = { loadError: errorMessage(error) };
    }
    if (seq === latest.current) {
      show(changes);
    }
  }, [desk, show]);
  return { view, show, read };
}

type Reader = ReturnType<typeof useServerView>;

/** Reads on connecting, then while a sign-in is pending and no change is on its way. */
function useReads({ view, read }: Reader, connected: boolean, busy: boolean) {
  useEffect(() => {
    if (connected) {
      void read();
    }
  }, [connected, read]);
  useEffect(() => {
    const pending = view.servers?.some(({ oauth }) => oauth?.state === "pending");
    const due = pending && connected && !busy;
    const timer = due ? setTimeout(() => void read(), SIGN_IN_POLL_MS) : undefined;
    return () => clearTimeout(timer);
  }, [view, connected, busy, read]);
}

function useMcpServers(desk: Workspace) {
  const reader = useServerView(desk);
  const { view, show, read } = reader;
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useReads(reader, desk.snapshot().connection === "connected", busy);

  const run = async (task: () => Promise<McpServerStatus[]>) => {
    setBusy(true);
    setError("");
    try {
      show({ servers: await task(), loadError: "" });
      setBusy(false);
      return true;
    } catch (error_) {
      setError(errorMessage(error_));
      setBusy(false);
      return false;
    }
  };
  const apply = async (patch: McpServersPatch) => run(async () => desk.api.mcpServers(patch));
  const signIn = async (request: McpOAuthRequest) => {
    const done = await run(async () => {
      await requestSignIn(desk.api, request);
      return desk.api.mcpServers();
    });
    if (!done) {
      await read();
    }
  };
  return { ...view, error, setError, busy, apply, signIn };
}

interface RowProps {
  server: McpServerStatus;
  disabled: boolean;
  onEdit: (server: McpServerStatus) => void;
  onDrop: (name: string) => void;
  onSignIn: (request: McpOAuthRequest) => void;
}

function ServerRow({ server, disabled, onEdit, onDrop, onSignIn }: RowProps) {
  const state = serverState(server);
  const canDrop = !server.builtin || server.custom;
  return (
    <div className="mcp-row">
      <div className="mcp-head">
        <strong>{server.name}</strong>
        <span className="mcp-tag">{server.config.type}</span>
        {server.builtin && <span className="mcp-tag">web</span>}
        <span className={`mcp-state ${state.tone}`}>{state.text}</span>
      </div>
      <div className="mcp-sub">
        <span className="trim" title={targetOf(server.config)}>
          {targetOf(server.config)}
        </span>
        {!disabled && (
          <span className="mcp-actions">
            <SignInButtons server={server} onSignIn={onSignIn} />
            <button type="button" onClick={() => onEdit(server)}>
              edit
            </button>
            {canDrop && (
              <button type="button" onClick={() => onDrop(server.name)}>
                {server.builtin ? "reset" : "remove"}
              </button>
            )}
          </span>
        )}
      </div>
      {server.oauth?.error && <p className="error">{server.oauth.error}</p>}
    </div>
  );
}

interface FormProps {
  draft: Draft;
  error: string;
  busy: boolean;
  onChange: (next: Draft) => void;
  onCancel: () => void;
  onSubmit: () => void;
}

function HttpFields({ draft, busy, onChange }: Pick<FormProps, "draft" | "busy" | "onChange">) {
  return (
    <>
      <TextField
        label="url"
        value={draft.url}
        disabled={busy}
        placeholder="https://mcp.example.com/mcp"
        onChange={(url) => onChange({ ...draft, url })}
      />
      <TextField
        label="headers (Key: Value per line)"
        rows={3}
        value={draft.headers}
        disabled={busy}
        placeholder="Authorization: Bearer $MY_API_KEY"
        onChange={(headers) => onChange({ ...draft, headers })}
      />
      <OAuthFields
        draft={draft.oauth}
        busy={busy}
        onChange={(oauth) => onChange({ ...draft, oauth })}
      />
    </>
  );
}

function StdioFields({ draft, busy, onChange }: Pick<FormProps, "draft" | "busy" | "onChange">) {
  return (
    <>
      <TextField
        label="command"
        value={draft.command}
        disabled={busy}
        placeholder="npx"
        onChange={(command) => onChange({ ...draft, command })}
      />
      <TextField
        label="args (one per line)"
        rows={2}
        value={draft.args}
        disabled={busy}
        placeholder={"-y\n@upstash/context7-mcp"}
        onChange={(args) => onChange({ ...draft, args })}
      />
      <TextField
        label="env (KEY=VALUE per line)"
        rows={2}
        value={draft.env}
        disabled={busy}
        placeholder="API_KEY=$MY_API_KEY"
        onChange={(env) => onChange({ ...draft, env })}
      />
      <TextField
        label="cwd"
        value={draft.cwd}
        disabled={busy}
        placeholder="(optional)"
        onChange={(cwd) => onChange({ ...draft, cwd })}
      />
    </>
  );
}

function TypeSelect({ draft, busy, onChange }: Pick<FormProps, "draft" | "busy" | "onChange">) {
  return (
    <label className="mcp-field">
      type
      <select
        value={draft.type}
        disabled={busy}
        onChange={(event) =>
          onChange({ ...draft, type: event.target.value === "stdio" ? "stdio" : "http" })
        }
      >
        <option value="http">http</option>
        <option value="stdio">stdio</option>
      </select>
    </label>
  );
}

function reveal(node: HTMLElement | null) {
  node?.scrollIntoView({ block: "nearest" });
}

function McpError({ error }: { error: string }) {
  return error ? (
    <p ref={reveal} role="alert" className="error">
      {error}
    </p>
  ) : null;
}

function McpForm({ draft, error, busy, onChange, onCancel, onSubmit }: FormProps) {
  return (
    <form
      className="mcp-form"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      <TextField
        label="name"
        value={draft.name}
        disabled={busy || draft.editing}
        placeholder="context7"
        onChange={(name) => onChange({ ...draft, name })}
      />
      <TypeSelect draft={draft} busy={busy} onChange={onChange} />
      {draft.type === "http" ? (
        <HttpFields draft={draft} busy={busy} onChange={onChange} />
      ) : (
        <StdioFields draft={draft} busy={busy} onChange={onChange} />
      )}
      <McpError error={error} />
      <footer>
        <button type="button" disabled={busy} onClick={onCancel}>
          cancel
        </button>
        <button type="submit" disabled={busy}>
          save
        </button>
      </footer>
    </form>
  );
}

interface ListProps extends Omit<RowProps, "server"> {
  servers: McpServerStatus[] | null;
  error: string;
  remote: string;
  onAdd: () => void;
}

function ServerList({ servers, error, remote, onAdd, ...row }: ListProps) {
  return (
    <>
      <div className="mcp-list">
        {!servers && !error && <p className="mcp-empty">loading…</p>}
        {servers?.map((server) => (
          <ServerRow key={server.name} server={server} {...row} />
        ))}
      </div>
      {!remote && (
        <footer>
          <button type="button" disabled={row.disabled} onClick={onAdd}>
            + add server
          </button>
        </footer>
      )}
    </>
  );
}

async function saveDraft(
  draft: Draft | null,
  apply: (patch: McpServersPatch) => Promise<boolean>,
  setDraft: (next: Draft | null) => void,
  setError: (msg: string) => void,
) {
  if (!draft) {
    return;
  }
  try {
    const { name, config } = parseDraft(draft);
    if (await apply({ [name]: config })) {
      setDraft(null);
    }
  } catch (error_) {
    setError(errorMessage(error_));
  }
}

export function Mcp({ desk }: Props) {
  const { remote, connection } = desk.snapshot();
  const state = useMcpServers(desk);
  const [draft, setDraft] = useState<Draft | null>(null);
  const disabled = connection !== "connected" || Boolean(remote) || state.busy;
  const open = (next: Draft | null) => {
    state.setError("");
    setDraft(next);
  };
  return (
    <section className="mcp-panel">
      {!draft && <McpError error={state.error || state.loadError} />}
      {draft ? (
        <McpForm
          draft={draft}
          error={state.error}
          busy={state.busy}
          onChange={setDraft}
          onCancel={() => open(null)}
          onSubmit={() => void saveDraft(draft, state.apply, setDraft, state.setError)}
        />
      ) : (
        <ServerList
          servers={state.servers}
          error={state.loadError}
          remote={remote}
          disabled={disabled}
          onAdd={() => open(emptyDraft())}
          onEdit={(picked) => open(draftFrom(picked))}
          onDrop={(name) => void state.apply({ [name]: null })}
          onSignIn={(request) => void state.signIn(request)}
        />
      )}
    </section>
  );
}
