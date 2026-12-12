import { useState } from "react";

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

interface AppProps extends Project {
  api: DesktopApi;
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
    </header>
  );
}

interface ContentProps {
  desk: Workspace;
  theme: string;
  controls: Controls;
}
function Content({ desk, theme, controls }: ContentProps) {
  const { selected, detail, connection } = desk.snapshot();
  const mood = connection === "connected" ? "happy" : "sleeping";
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
    return (
      <button className="error" type="button" onClick={() => void desk.connect()}>
        retry connection
        <Icon name="refresh" />
      </button>
    );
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

export function App({ api, keys, ...project }: AppProps) {
  const { desk, state } = useDesk(api);
  const { selected, sessions } = state;
  const [theme, setTheme] = useState(() => localStorage.getItem("theme") ?? "overload");
  const controls = useControls(desk, keys);
  const { visible, overlay, select, run } = controls;
  const panels = { controls, sessions, theme, onTheme: setTheme };
  const toggle = () => run("view.toggleSidebar");
  return (
    <div className={visible ? "workspace" : "workspace wide"}>
      <Sidebar
        run={run}
        bindings={controls.bindings}
        sessions={sessions}
        selected={selected}
        theme={theme}
        onSelect={select}
      />
      {overlay && (
        <button className="backdrop" aria-label="close sidebar" type="button" onClick={toggle} />
      )}
      <main inert={overlay}>
        <Bar desk={desk} onToggle={toggle} />
        <SessionPane desk={desk} {...project}>
          <Content desk={desk} theme={theme} controls={controls} />
        </SessionPane>
      </main>
      {controls.panel && <Panels {...panels} panel={controls.panel} />}
    </div>
  );
}
