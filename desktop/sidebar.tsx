import { memo, useEffect, useState } from "react";

import type { SessionInfo } from "../src/client/client.ts";
import { ago, tildify } from "../src/shared/format.ts";
import { title, type Workspace } from "./desk.ts";
import { Icon, Mark } from "./icons.tsx";
import { Themes } from "./themes.tsx";

interface SidebarProps {
  sessions: SessionInfo[];
  selected: string;
  desk: Workspace;
  theme: string;
  onTheme: (theme: string) => void;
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

interface ToolsProps extends Pick<SidebarProps, "desk" | "onSelect"> {
  query: string;
  onQuery: (query: string) => void;
}
function Tools({ desk, onSelect, query, onQuery }: ToolsProps) {
  return (
    <>
      <header className="brand">
        <b>pan</b>
        <button type="button" aria-label="refresh sessions" onClick={() => void desk.refresh()}>
          <Icon name="refresh" size={16} />
        </button>
      </header>
      <button className="new" type="button" aria-label="new session" onClick={() => onSelect("")}>
        <Icon name="plus" />
        new session<kbd>⌘ n</kbd>
      </button>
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
    </>
  );
}
const groups = ["active", "today", "yesterday", "earlier"] as const;
function SidebarPanel({ sessions, selected, theme, onTheme, onSelect, desk }: SidebarProps) {
  const [query, setQuery] = useState("");
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  return (
    <aside>
      <Tools desk={desk} onSelect={onSelect} query={query} onQuery={setQuery} />
      <History
        sessions={sessions}
        selected={selected}
        onSelect={onSelect}
        query={query}
        now={now}
      />
      <Themes name={theme} onChange={onTheme} />
    </aside>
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
