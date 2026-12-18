import { useState, useEffect, useEffectEvent } from "react";

import type { SessionState } from "../src/client/client.ts";
import { dispatch } from "./actions.ts";
import { samePrompt, type DesktopApi, type PromptTarget, type Waiting } from "./bridge.ts";
import { SessionPane, type Project } from "./composer.tsx";
import { useControls, type Controls } from "./controls.ts";
import { title, useDesk, type Workspace } from "./desk.ts";
import { Icon } from "./icons.tsx";
import type { KeyStore } from "./keys.ts";
import { Lake } from "./lake.tsx";
import type { Mood } from "./mascot.tsx";
import { Panels } from "./panels.tsx";
import { Sidebar } from "./sidebar.tsx";
import { LinkHost } from "./thread-links.ts";
import { Thread } from "./thread.tsx";
import { Toolbar, ToolPanels } from "./toolbar.tsx";
import { Workflows } from "./workflows.tsx";

interface AppProps extends Project {
  api: DesktopApi;
  waiting: (state: Waiting | null) => void;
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
  const pending = selected ? "loading…" : "new session";
  const heading = detail ? title(detail.session) : pending;
  return (
    <header className="bar">
      <button type="button" aria-label="toggle sidebar" onClick={onToggle}>
        <Icon name="sidebar" />
      </button>
      <h1 className="trim" title={heading}>
        {heading}
      </h1>
      <span className={connection} title={connection}>
        {connection}
      </span>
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

function sidebarProps({ desk, controls }: Omit<ContentProps, "theme">) {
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
    onSelect: controls.select,
    showSidebar: controls.showSidebar,
  };
}

export function App({ api, keys, waiting, remote = "", ...project }: AppProps) {
  const { desk, state } = useDesk(api, project.initialFolder, remote);
  useWindowTitle(remote, state.pending.length);
  const { sessions } = state;
  const [theme, setTheme] = useState(() => localStorage.getItem("theme") ?? "overload");
  const controls = useControls(desk, keys);
  useWaitingRequests(desk, waiting);
  useNotificationClicks(desk, controls);
  const { visible, overlay, run } = controls;
  const sidebar = sidebarProps({ desk, controls });
  const panels = { desk, controls, sessions, theme, onTheme: setTheme };
  const toggle = () => run("view.toggleSidebar");
  return (
    <LinkHost value={desk}>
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
        <ToolPanels desk={desk} />
        {controls.panel && <Panels {...panels} panel={controls.panel} />}
      </div>
    </LinkHost>
  );
}

function useWaitingRequests(desk: Workspace, waiting: AppProps["waiting"]) {
  const { pending, connection } = desk.snapshot();
  useEffect(() => {
    if (connection !== "connected") {
      waiting(null);
      return;
    }
    waiting({
      prompts: pending.map(({ sessionId, id, at }) => ({ sessionId, id, at })),
      notify: !document.hasFocus() && localStorage.getItem("notify") === "true",
    });
  }, [pending, connection, waiting]);
}

function useNotificationClicks(desk: Workspace, controls: Controls) {
  const open = useEffectEvent((detail: PromptTarget) => {
    const state = desk.snapshot();
    if (state.connection === "connected" && state.pending.some((p) => samePrompt(p, detail))) {
      controls.close();
      dispatch("session.waiting", detail.sessionId);
    }
  });
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let queued: PromptTarget;
    const follow = () => open(queued);
    globalThis.addEventListener(
      "pan-open-pending",
      ({ detail }: CustomEvent<PromptTarget>) => {
        queued = detail;
        const dialog = document.querySelector("dialog[open]:has([data-draft])");
        if (dialog) {
          dialog.addEventListener("close", follow, { once: true, signal });
        } else {
          follow();
        }
      },
      { signal },
    );
    return () => controller.abort();
  }, []);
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
