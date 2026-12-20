import { useEffect, useState } from "react";

import type { McpRelayConfig, McpServerStatus, McpServersPatch } from "../src/client/client.ts";
import type { Workspace } from "./desk.ts";

interface Props {
  desk: Workspace;
}

interface Draft {
  name: string;
  editing: boolean;
  type: "http" | "stdio";
  url: string;
  headers: string;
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

function useLoadMcp(
  desk: Workspace,
  setServers: (list: McpServerStatus[]) => void,
  setError: (msg: string) => void,
) {
  const { connection } = desk.snapshot();
  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const list = await desk.api.mcpServers();
        if (active) {
          setServers(list);
          setError("");
        }
      } catch (error) {
        if (active) {
          setError(errorMessage(error));
        }
      }
    };
    if (connection === "connected") {
      void load();
    }
    return () => {
      active = false;
    };
  }, [desk, connection, setServers, setError]);
}

function useMcpServers(desk: Workspace) {
  const [servers, setServers] = useState<McpServerStatus[] | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useLoadMcp(desk, setServers, setError);

  const apply = async (patch: McpServersPatch) => {
    setBusy(true);
    setError("");
    try {
      setServers(await desk.api.mcpServers(patch));
      setBusy(false);
      return true;
    } catch (error_) {
      setError(errorMessage(error_));
      setBusy(false);
      return false;
    }
  };
  return { servers, error, setError, busy, apply };
}

interface RowProps {
  server: McpServerStatus;
  disabled: boolean;
  onEdit: (server: McpServerStatus) => void;
  onDrop: (name: string) => void;
}

function ServerRow({ server, disabled, onEdit, onDrop }: RowProps) {
  const ready = server.missingEnv.length === 0;
  const canDrop = !server.builtin || server.custom;
  return (
    <div className="mcp-row">
      <div className="mcp-head">
        <strong>{server.name}</strong>
        <span className="mcp-tag">{server.config.type}</span>
        {server.builtin && <span className="mcp-tag">web</span>}
        <span className={ready ? "mcp-state ready" : "mcp-state missing"}>
          {ready ? "ready" : `missing ${server.missingEnv.join(", ")}`}
        </span>
      </div>
      <div className="mcp-sub">
        <span className="trim" title={targetOf(server.config)}>
          {targetOf(server.config)}
        </span>
        {!disabled && (
          <span className="mcp-actions">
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
    </div>
  );
}

interface TextFieldProps {
  label: string;
  value: string;
  placeholder: string;
  disabled: boolean;
  rows?: number;
  onChange: (value: string) => void;
}

function TextField({ label, value, placeholder, disabled, rows, onChange }: TextFieldProps) {
  return (
    <label className="mcp-field">
      {label}
      {rows ? (
        <textarea
          rows={rows}
          value={value}
          disabled={disabled}
          spellCheck={false}
          placeholder={placeholder}
          onChange={(event) => onChange(event.target.value)}
        />
      ) : (
        <input
          type="text"
          value={value}
          disabled={disabled}
          placeholder={placeholder}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
    </label>
  );
}

interface FormProps {
  draft: Draft;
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

function McpForm({ draft, busy, onChange, onCancel, onSubmit }: FormProps) {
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

interface ListProps {
  servers: McpServerStatus[] | null;
  error: string;
  remote: string;
  disabled: boolean;
  onAdd: () => void;
  onEdit: (server: McpServerStatus) => void;
  onDrop: (name: string) => void;
}

function ServerList({ servers, error, remote, disabled, onAdd, onEdit, onDrop }: ListProps) {
  return (
    <>
      <div className="mcp-list">
        {!servers && !error && <p className="mcp-empty">loading…</p>}
        {servers?.map((server) => (
          <ServerRow
            key={server.name}
            server={server}
            disabled={disabled}
            onEdit={onEdit}
            onDrop={onDrop}
          />
        ))}
      </div>
      {!remote && (
        <footer>
          <button type="button" disabled={disabled} onClick={onAdd}>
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

function McpError({ error }: { error: string }) {
  return error ? (
    <p role="alert" className="error">
      {error}
    </p>
  ) : null;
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
      <McpError error={state.error} />
      {draft ? (
        <McpForm
          draft={draft}
          busy={state.busy}
          onChange={setDraft}
          onCancel={() => open(null)}
          onSubmit={() => void saveDraft(draft, state.apply, setDraft, state.setError)}
        />
      ) : (
        <ServerList
          servers={state.servers}
          error={state.error}
          remote={remote}
          disabled={disabled}
          onAdd={() => open(emptyDraft())}
          onEdit={(picked) => open(draftFrom(picked))}
          onDrop={(name) => void state.apply({ [name]: null })}
        />
      )}
    </section>
  );
}
