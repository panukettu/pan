import { useState, useEffect } from "react";

import type { SessionState } from "../src/client/client.ts";
import type { DesktopApi } from "./bridge.ts";
import { SessionPane, type Project } from "./composer.tsx";
import { useControls, type Controls } from "./controls.ts";
import { title, useDesk, type Workspace } from "./desk.ts";
import { Icon } from "./icons.tsx";
import type { KeyStore } from "./keys.ts";
import { Lake } from "./lake.tsx";
import type { Mood } from "./mascot.tsx";
import { Panels } from "./panels.tsx";
import { Sidebar } from "./sidebar.tsx";
import { Thread } from "./thread.tsx";
import { Toolbar } from "./toolbar.tsx";
import { Workflows } from "./workflows.tsx";

interface AppProps extends Project {
  api: DesktopApi;
  remote?: string;
  keys: KeyStore;
}

const moods: Record<SessionState, Mood> = {
  closed: "sleeping",
  error: "angry",
  waiting: "confused",
  starting: "cooking",
  running: "cooking",
  idle: "happy",
};

interface BarProps {
  desk: Workspace;
  onToggle: () => void;
}
function Bar({ desk, onToggle }: BarProps) {
  const { selected, detail, connection } = desk.snapshot();
  const heading = detail ? title(detail.session) : "loading…";
  return (
    <header className="bar">
      <button type="button" aria-label="toggle sidebar" onClick={onToggle}>
        <Icon name="sidebar" />
      </button>
      <h1 className="trim">{selected ? heading : "new session"}</h1>
      <span className={connection}>{connection}</span>
      <Toolbar desk={desk} />
    </header>
  );
}

interface ContentProps {
  desk: Workspace;
  theme: string;
  controls: Controls;
}
function Content({ desk, theme, controls }: ContentProps) {
  const { selected, detail } = desk.snapshot();
  const mood = lakeMood(desk);
  return (
    <>
      {!selected && <Lake theme={theme} mood={mood} />}
      {detail && (
        <Thread key={selected} detail={detail} desk={desk} mood={moods[detail.session.state]} />
      )}
      {controls.warning && (
        <button
          className="error"
          type="button"
          onClick={() => controls.run("settings.keybindings")}
        >
          {controls.warning}
        </button>
      )}
      <Problem desk={desk} />
    </>
  );
}

function Problem({ desk }: Pick<ContentProps, "desk">) {
  const { connection, error } = desk.snapshot();
  const offline = connection === "offline";
  if (connection === "reconnecting") {
    return null;
  }
  if (!offline && !error) {
    return null;
  }
  return (
    <button
      className="error"
      type="button"
      onClick={offline ? () => void desk.connect() : desk.dismiss}
    >
      {offline ? `pan is offline · ${error || "retry"}` : error}
      <Icon name={offline ? "refresh" : "close"} />
    </button>
  );
}

function sidebarProps({ desk, theme, controls }: ContentProps) {
  const state = desk.snapshot();
  const { sessions, selected, remote } = state;
  return {
    desk,
    run: controls.run,
    bindings: controls.bindings,
    sessions,
    selected,
    remote,
    pending: state.pending,
    marked: state.marked,
    groups: state.groups,
    theme,
    onSelect: controls.select,
  };
}

export function App({ api, keys, remote = "", ...project }: AppProps) {
  const { desk, state } = useDesk(api, project.initialFolder, remote);
  useWindowTitle(remote, state.pending.length);
  const { sessions } = state;
  const [theme, setTheme] = useState(() => localStorage.getItem("theme") ?? "overload");
  const controls = useControls(desk, keys);
  const { visible, overlay, run } = controls;
  const sidebar = sidebarProps({ desk, theme, controls });
  const panels = { desk, controls, sessions, theme, onTheme: setTheme };
  const toggle = () => run("view.toggleSidebar");
  return (
    <div className={visible ? "workspace" : "workspace wide"}>
      <Sidebar {...sidebar} />
      {overlay && (
        <button className="backdrop" aria-label="close sidebar" type="button" onClick={toggle} />
      )}
      <main inert={overlay}>
        <Bar desk={desk} onToggle={toggle} />
        <Workflows desk={desk} />
        <SessionPane desk={desk} {...project}>
          <Content desk={desk} theme={theme} controls={controls} />
        </SessionPane>
      </main>
      {controls.panel && <Panels {...panels} panel={controls.panel} />}
    </div>
  );
}

function useWindowTitle(remote: string, waiting: number) {
  useEffect(() => {
    document.title = ["pan", remote, waiting && `${waiting} waiting`].filter(Boolean).join(" · ");
  }, [remote, waiting]);
}

function lakeMood(desk: Workspace): Mood {
  const { pending, connection, sessions } = desk.snapshot();
  if (connection !== "connected") {
    return "sleeping";
  }
  if (pending.length) {
    return "confused";
  }
  if (sessions.some((s) => s.state === "running" || s.state === "starting")) {
    return "cooking";
  }
  return "happy";
}
