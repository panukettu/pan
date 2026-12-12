import { useEffect, useRef, useState } from "react";

import type { PermissionMode, Profile, SessionInfo } from "../src/client/client.ts";
import { tildify } from "../src/shared/format.ts";
import type { Workspace } from "./desk.ts";
import { Icon, Mark } from "./icons.tsx";

interface ComposerProps {
  desk: Workspace;
  initialFolder: string;
  folder: (path: string) => Promise<string>;
}

interface AgentsProps {
  profiles: Profile[];
  selected: string[];
  onChange: (ids: string[]) => void;
}

function Agents({ profiles, selected, onChange }: AgentsProps) {
  return (
    <div className="agents">
      {profiles.map(({ id, provider }) => {
        const active = selected.includes(id);
        return (
          <button
            type="button"
            key={id}
            aria-pressed={active}
            onClick={() =>
              onChange(active ? selected.filter((profile) => profile !== id) : [...selected, id])
            }
          >
            <Mark provider={provider} />
            {id}
          </button>
        );
      })}
    </div>
  );
}

interface ContextProps {
  session?: SessionInfo;
  cwd: string;
  onFolder: () => void;
  permissions: PermissionMode;
  onPermissions: (mode: PermissionMode) => void;
}

const modes: PermissionMode[] = ["ask", "auto", "full"];

function Context({ session, cwd, onFolder, permissions, onPermissions }: ContextProps) {
  if (session) {
    return (
      <footer className="context">
        <Icon name="folder" size={16} />
        <span className="trim" title={session.cwd}>
          {tildify(session.cwd)}
        </span>
        <span className="permissions">{session.permissions}</span>
      </footer>
    );
  }
  return (
    <footer className="context">
      <button type="button" aria-label="choose folder" onClick={onFolder} title={cwd}>
        <Icon name="folder" />
        <span className="trim">{tildify(cwd)}</span>
        <Icon name="down" size={14} />
      </button>
      <Mode permissions={permissions} onPermissions={onPermissions} />
    </footer>
  );
}

function Mode({ permissions, onPermissions }: Pick<ContextProps, "permissions" | "onPermissions">) {
  return (
    <label className="mode">
      <Icon name="shield" size={16} />
      {permissions}
      <Icon name="down" size={14} />
      <select
        aria-label="permissions"
        value={permissions}
        onChange={(event) => {
          const mode = modes.find((value) => value === event.target.value);
          if (mode) {
            onPermissions(mode);
          }
        }}
      >
        {modes.map((mode) => (
          <option key={mode}>{mode}</option>
        ))}
      </select>
    </label>
  );
}

async function pickFolder(props: ComposerProps, cwd: string, change: (path: string) => void) {
  try {
    change(await props.folder(cwd));
  } catch (error) {
    props.desk.report(error);
  }
}

function defaults(profiles: Profile[]) {
  const active = profiles.find((profile) => profile.id === "codex") ?? profiles[0];
  return active ? [active.id] : [];
}

function canSubmit(desk: Workspace, active: string[], text: string) {
  const { busy, connection, selected } = desk.snapshot();
  return (
    !busy &&
    connection === "connected" &&
    Boolean(selected || active.length) &&
    Boolean(text.trim())
  );
}

function useDraft(desk: Workspace, initialFolder: string) {
  const { selected, profiles, detail, busy } = desk.snapshot();
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [cwd, setCwd] = useState(initialFolder);
  const [permissions, setPermissions] = useState<PermissionMode>("ask");
  const [agents, setAgents] = useState<string[] | null>(null);
  const active = agents ?? defaults(profiles);
  const text = drafts[selected] ?? "";
  const session = detail?.session;
  const running = ["running", "waiting", "starting"].includes(session?.state ?? "idle");
  const disabled = !canSubmit(desk, active, text);
  return {
    desk,
    selected,
    session,
    busy,
    running,
    disabled,
    text,
    cwd,
    setCwd,
    permissions,
    setPermissions,
    active,
    setAgents,
    change: (value: string) => setDrafts((previous) => ({ ...previous, [selected]: value })),
  };
}

type Draft = ReturnType<typeof useDraft>;

async function send({ running, disabled, cwd, permissions, text, active, desk, change }: Draft) {
  if (disabled || running) {
    return;
  }
  const sent = await desk.submit({
    cwd,
    text,
    permissions,
    agents: active.map((profile) => ({ profile })),
  });
  if (sent) {
    change("");
  }
}

function Input(draft: Draft) {
  const { selected, text, busy, session, change } = draft;
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    input.current?.focus();
  }, [selected, session?.id]);
  return (
    <textarea
      key={selected}
      ref={input}
      rows={2}
      placeholder={session ? "reply…" : "what’s cooking?"}
      aria-label="message"
      value={text}
      readOnly={busy}
      onChange={(event) => change(event.target.value)}
      onKeyDown={(event) => {
        if (
          event.key === "Enter" &&
          !draft.running &&
          !event.shiftKey &&
          !event.nativeEvent.isComposing
        ) {
          event.preventDefault();
          void send(draft);
        }
      }}
    />
  );
}

function Controls(draft: Draft) {
  const { desk, session, running, disabled, active, setAgents } = draft;
  return (
    <div className="controls">
      {session ? (
        <span className="identity">
          <Mark provider={session.provider} />
          <span className="trim">
            {[session.profile, session.model].filter(Boolean).join(" · ")}
          </span>
        </span>
      ) : (
        <Agents profiles={desk.snapshot().profiles} selected={active} onChange={setAgents} />
      )}
      <button
        type="button"
        className="send"
        disabled={running ? !desk.canRespond() : disabled}
        aria-label={running ? "interrupt" : "send"}
        onClick={() => void (running ? desk.respond() : send(draft))}
      >
        <Icon name={running ? "stop" : "send"} size={22} />
      </button>
    </div>
  );
}

export function Composer(props: ComposerProps) {
  const draft = useDraft(props.desk, props.initialFolder);
  const { selected, session, cwd, setCwd, permissions, setPermissions } = draft;
  if (selected && !session) {
    return null;
  }
  if (session?.transcriptOnly || session?.busyElsewhere) {
    return (
      <div className="compose">
        <footer className="context">
          <span className="trim" title={session.cwd}>
            {tildify(session.cwd)}
          </span>
          read only
        </footer>
      </div>
    );
  }
  return (
    <div className="compose">
      <div className="box">
        <Input {...draft} />
        <Controls {...draft} />
      </div>
      <Context
        session={session}
        cwd={cwd}
        onFolder={() => void pickFolder(props, cwd, setCwd)}
        permissions={permissions}
        onPermissions={setPermissions}
      />
    </div>
  );
}
