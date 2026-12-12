import { memo, useEffect, useState } from "react";

import type { SessionInfo } from "../src/client/client.ts";
import { ago, tildify } from "../src/shared/format.ts";
import type { Run } from "./controls.ts";
import { title } from "./desk.ts";
import { Icon, Mark } from "./icons.tsx";
import { hint, type Bindings } from "./keys.ts";

interface SidebarProps {
  sessions: SessionInfo[];
  selected: string;
  run: Run;
  bindings: Bindings;
  theme: string;
  onSelect: (id: string) => void;
}

function category(session: SessionInfo, now: number) {
  if (["running", "waiting", "starting"].includes(session.state)) {
    return "active";
  }
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  if (session.updatedAt >= midnight) {
    return "today";
  }
  if (session.updatedAt >= midnight - 86_400_000) {
    return "yesterday";
  }
  return "earlier";
}

interface RowProps {
  session: SessionInfo;
  selected: string;
  now: number;
  onSelect: (id: string) => void;
}

function Row({ session, selected, now, onSelect }: RowProps) {
  const { id, profile, provider, cwd, updatedAt, state } = session;
  return (
    <button
      type="button"
      className="row"
      aria-current={selected === id}
      title={`${title(session)}\n${cwd}`}
      onClick={() => onSelect(id)}
    >
      <Mark provider={provider} />
      <span className="trim">{title(session)}</span>
      <time>{ago(updatedAt, now)}</time>
      <small className="trim">
        {profile} · {cwd.split("/").at(-1) || "/"}
      </small>
      <span className={`status ${state}`} title={state} />
    </button>
  );
}

interface ToolsProps extends Pick<SidebarProps, "run" | "bindings"> {
  query: string;
  onQuery: (query: string) => void;
}
function Brand({ run, bindings }: Pick<SidebarProps, "run" | "bindings">) {
  return (
    <header className="brand">
      <b>pan</b>
      <button
        className="new"
        type="button"
        aria-label="new session"
        title={hint(bindings["session.new"])}
        onClick={() => run("session.new")}
      >
        <Icon name="plus" size={16} />
        new
      </button>
    </header>
  );
}
function Tools({ run, bindings, query, onQuery }: ToolsProps) {
  return (
    <>
      <Brand run={run} bindings={bindings} />
      <div className="filter">
        <label className="search">
          <Icon name="search" size={16} />
          <input
            aria-label="search sessions"
            type="search"
            placeholder="search sessions"
            value={query}
            onChange={(event) => onQuery(event.target.value)}
          />
        </label>
        <button
          type="button"
          aria-label="refresh sessions"
          title="refresh sessions"
          onClick={() => run("session.refresh")}
        >
          <Icon name="refresh" size={16} />
        </button>
      </div>
    </>
  );
}
const groups = ["active", "today", "yesterday", "earlier"] as const;
function SidebarPanel({ sessions, selected, theme, run, bindings, onSelect }: SidebarProps) {
  const [query, setQuery] = useState("");
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  return (
    <aside>
      <Tools run={run} bindings={bindings} query={query} onQuery={setQuery} />
      <History
        sessions={sessions}
        selected={selected}
        onSelect={onSelect}
        query={query}
        now={now}
      />
      <Utilities run={run} theme={theme} bindings={bindings} />
    </aside>
  );
}

function Utilities({ run, bindings, theme }: Pick<SidebarProps, "run" | "bindings" | "theme">) {
  return (
    <footer className="utilities">
      <button
        className="theme"
        type="button"
        aria-label="choose theme"
        onClick={() => run("settings.theme")}
      >
        <span className="swatch" />
        {theme}
      </button>
      <button
        type="button"
        aria-label="command palette"
        title={`command palette ${hint(bindings["palette.commands"])}`}
        onClick={() => run("palette.commands")}
      >
        <Icon name="commands" />
      </button>
      <button
        type="button"
        aria-label="settings"
        title={`settings ${hint(bindings["settings.open"])}`}
        onClick={() => run("settings.open")}
      >
        <Icon name="settings" />
      </button>
    </footer>
  );
}
interface HistoryProps extends Pick<SidebarProps, "sessions" | "selected" | "onSelect"> {
  query: string;
  now: number;
}
function History({ sessions, selected, onSelect, query, now }: HistoryProps) {
  const filtered = sessions.filter((session) =>
    [title(session), session.profile, tildify(session.cwd), session.state, session.id]
      .join(" ")
      .toLowerCase()
      .includes(query.toLowerCase()),
  );
  const sections = Object.groupBy(filtered, (session) => category(session, now));
  return (
    <nav>
      {groups.map(
        (key) =>
          sections[key] && (
            <section key={key}>
              <h2>{key}</h2>
              {sections[key].map((session) => (
                <Row
                  key={session.id}
                  session={session}
                  selected={selected}
                  now={now}
                  onSelect={onSelect}
                />
              ))}
            </section>
          ),
      )}
      {!filtered.length && <h2>no sessions</h2>}
    </nav>
  );
}

export const Sidebar = memo(SidebarPanel);
