import { useCallback, useEffect, useState, useSyncExternalStore } from "react";

import type { SessionState } from "../src/client/client.ts";
import type { DesktopApi } from "./bridge.ts";
import { Composer } from "./composer.tsx";
import { title, useDesk, type Workspace } from "./desk.ts";
import { Icon } from "./icons.tsx";
import { Lake } from "./lake.tsx";
import type { Mood } from "./mascot.tsx";
import { Sidebar } from "./sidebar.tsx";
import { Thread } from "./thread.tsx";

interface AppProps {
  api: DesktopApi;
  folder: (path: string) => Promise<string>;
  initialFolder: string;
}

const moods: Record<SessionState, Mood> = {
  closed: "sleeping",
  error: "angry",
  waiting: "confused",
  starting: "cooking",
  running: "cooking",
  idle: "happy",
};

const narrow = matchMedia("(max-width:760px)");
function watchWidth(notify: () => void) {
  narrow.addEventListener("change", notify);
  return () => narrow.removeEventListener("change", notify);
}
function useSidebar(desk: Workspace) {
  const compact = useSyncExternalStore(watchWidth, () => narrow.matches);
  const [visible, setVisible] = useState(() => !narrow.matches);
  const handleSelect = useCallback(
    (id: string) => {
      if (narrow.matches) {
        setVisible(false);
      }
      void desk.select(id);
      if (!id) {
        document.querySelector("textarea")?.focus();
      }
    },
    [desk],
  );
  useKeys(handleSelect, setVisible);
  return {
    visible,
    overlay: compact && visible,
    handleSelect,
    toggle: () => setVisible((value) => !value),
  };
}

function command(event: KeyboardEvent) {
  return event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
}

function useKeys(
  handleSelect: (id: string) => void,
  setVisible: React.Dispatch<React.SetStateAction<boolean>>,
) {
  useEffect(() => {
    const keys = (event: KeyboardEvent) => {
      if (document.querySelector("dialog[open]")) {
        return;
      }
      if (event.key === "Escape" && narrow.matches) {
        setVisible(false);
        return;
      }
      if (!command(event)) {
        return;
      }
      if (event.key.toLowerCase() === "n") {
        handleSelect("");
      } else if (event.key.toLowerCase() === "b") {
        setVisible((value) => !value);
      } else {
        return;
      }
      event.preventDefault();
    };
    globalThis.addEventListener("keydown", keys);
    return () => globalThis.removeEventListener("keydown", keys);
  }, [handleSelect, setVisible]);
}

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
}
function Content({ desk, theme }: ContentProps) {
  const { selected, detail, connection } = desk.snapshot();
  const mood = connection === "connected" ? "happy" : "sleeping";
  return (
    <>
      {!selected && <Lake theme={theme} mood={mood} />}
      {detail && (
        <Thread key={selected} detail={detail} desk={desk} mood={moods[detail.session.state]} />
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
      {offline ? "pan is offline · run pan serve" : error}
      <Icon name={offline ? "refresh" : "close"} />
    </button>
  );
}

export function App({ api, folder, initialFolder }: AppProps) {
  const { desk, state } = useDesk(api);
  const { selected, sessions } = state;
  const [theme, setTheme] = useState(() => localStorage.getItem("theme") ?? "overload");
  const { visible, overlay, handleSelect, toggle } = useSidebar(desk);
  return (
    <div className={visible ? "workspace" : "workspace wide"}>
      {visible && (
        <Sidebar
          desk={desk}
          sessions={sessions}
          selected={selected}
          theme={theme}
          onTheme={setTheme}
          onSelect={handleSelect}
        />
      )}
      {overlay && (
        <button className="backdrop" aria-label="close sidebar" type="button" onClick={toggle} />
      )}
      <main inert={overlay}>
        <Bar desk={desk} onToggle={toggle} />
        <div className={selected ? "thread" : "home"}>
          <Content desk={desk} theme={theme} />
          <Composer desk={desk} initialFolder={initialFolder} folder={folder} />
        </div>
      </main>
    </div>
  );
}
