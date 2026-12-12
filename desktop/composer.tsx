import { type ReactNode, useEffect, useRef, useState, useTransition } from "react";

import type { PermissionMode, Profile, SessionInfo } from "../src/client/client.ts";
import { tildify } from "../src/shared/format.ts";
import type { Workspace } from "./desk.ts";
import { Icon, Mark } from "./icons.tsx";

export interface Project {
  branch: (cwd: string) => Promise<string>;
  initialFolder: string;
  folder: (path: string) => Promise<string>;
}

interface PaneProps extends Project {
  desk: Workspace;
  children: ReactNode;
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

interface ModeProps {
  permissions: PermissionMode;
  onPermissions: (mode: PermissionMode) => void;
}
const modes: PermissionMode[] = ["ask", "auto", "full"];

function Mode({ permissions, onPermissions }: ModeProps) {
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

async function pickFolder(props: PaneProps, cwd: string, change: (path: string) => void) {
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
      rows={1}
      placeholder={session ? "reply…" : "what’s cooking?"}
      aria-label="message"
      value={text}
      readOnly={busy}
      onChange={(event) => change(event.target.value)}
      onKeyDown={(event) => {
        if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
          event.preventDefault();
          void send(draft);
        }
      }}
    />
  );
}

function Profiles({ desk, session, active, setAgents }: Draft) {
  if (session) {
    return (
      <div className="identity">
        <Mark provider={session.provider} />
        <span className="trim">
          {[session.profile, session.model, session.effort].filter(Boolean).join(" · ")}
        </span>
      </div>
    );
  }
  return <Agents profiles={desk.snapshot().profiles} selected={active} onChange={setAgents} />;
}

function readOnly(session?: SessionInfo) {
  return session?.transcriptOnly || session?.busyElsewhere;
}

function Command(draft: Draft) {
  const { desk, session, permissions, setPermissions, running, disabled } = draft;
  if (readOnly(session)) {
    return <span className="locked">read only</span>;
  }
  return (
    <div className="command">
      <span className="chevron" aria-hidden="true">
        ❯
      </span>
      <div className="entry" data-draft={draft.text}>
        <Input {...draft} />
      </div>
      {session ? (
        session.permissions && <span className="permissions">{session.permissions}</span>
      ) : (
        <Mode permissions={permissions} onPermissions={setPermissions} />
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

interface LocationProps {
  cwd: string;
  onFolder?: () => Promise<void>;
  branch: string;
}

function Path({ cwd, onFolder }: Omit<LocationProps, "branch">) {
  const [picking, choose] = useTransition();
  const label = (
    <>
      <Icon name="folder" size={16} />
      <span className="trim">
        <bdi dir="ltr">{tildify(cwd)}</bdi>
      </span>
    </>
  );
  return onFolder ? (
    <button
      className="path"
      type="button"
      aria-label="choose folder"
      disabled={picking}
      onClick={() => choose(onFolder)}
      title={cwd}
    >
      {label}
      <Icon name="down" size={14} />
    </button>
  ) : (
    <span className="path" title={cwd}>
      {label}
    </span>
  );
}

function Location({ cwd, onFolder, branch }: LocationProps) {
  return (
    <div className="location">
      <Path cwd={cwd} onFolder={onFolder} />
      {branch && (
        <>
          <span className="branch" title={branch}>
            <Icon name="branch" size={15} />
            <span className="trim">
              <bdi dir="ltr">{branch}</bdi>
            </span>
          </span>
          <Clock />
        </>
      )}
    </div>
  );
}

const timeFormat = new Intl.DateTimeFormat("en-GB", { timeStyle: "medium", hour12: false });
function Clock() {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <time>{timeFormat.format(now)}</time>;
}

function useBranch(branch: Project["branch"], cwd: string, running: boolean) {
  const [head, setHead] = useState({ cwd: "", name: "" });
  useEffect(() => {
    let revision = 0;
    const update = async () => {
      if (!cwd) {
        return;
      }
      revision += 1;
      const request = revision;
      let name = "";
      try {
        name = await branch(cwd);
      } catch {
        name = "";
      }
      if (request === revision) {
        setHead({ cwd, name });
      }
    };
    void update();
    globalThis.addEventListener("focus", update);
    return () => {
      revision += 1;
      globalThis.removeEventListener("focus", update);
    };
  }, [branch, cwd, running]);
  return head.cwd === cwd ? head.name : "";
}

interface PromptProps {
  draft: Draft;
  project: PaneProps;
}

function Prompt({ draft, project }: PromptProps) {
  const { session, cwd, setCwd } = draft;
  const path = session?.cwd ?? cwd;
  const branch = useBranch(project.branch, path, draft.running);
  return (
    <footer className={branch ? "compose git" : "compose"}>
      <Location
        cwd={path}
        branch={branch}
        onFolder={session ? undefined : async () => pickFolder(project, cwd, setCwd)}
      />
      <Command {...draft} />
    </footer>
  );
}

export function SessionPane(props: PaneProps) {
  const draft = useDraft(props.desk, props.initialFolder);
  const { selected, session } = draft;
  const loading = selected && !session;
  return (
    <>
      {!loading && <Profiles {...draft} />}
      <div className={selected ? "thread" : "home"}>{props.children}</div>
      {!loading && <Prompt draft={draft} project={props} />}
    </>
  );
}
