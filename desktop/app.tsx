import {
  memo,
  useCallback,
  useState,
  useEffect,
  useEffectEvent,
  useMemo,
  useSyncExternalStore,
} from "react";

import type { SessionState } from "../src/client/client.ts";
import { dispatch } from "./actions.ts";
import { BootstrapReviews } from "./bootstrap.tsx";
import { samePrompt, type DesktopApi, type PromptTarget, type Waiting } from "./bridge.ts";
import { SessionPane, type Project } from "./composer.tsx";
import { useControls, type Controls } from "./controls.ts";
import { title, Desk, type Workspace } from "./desk.ts";
import { Icon } from "./icons.tsx";
import type { KeyStore } from "./keys.ts";
import { Lake } from "./lake.tsx";
import { ReactionContext, useReactions } from "./mascot-reactions.ts";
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

interface ChromeProps {
  desk: Workspace;
  state: ReturnType<Workspace["snapshot"]>;
}

interface BarProps extends ChromeProps {
  onToggle: () => void;
}

function sameEntries(before: object, after: object) {
  const keys = Object.keys(before);
  return (
    keys.length === Object.keys(after).length &&
    keys.every((key) => Object.is(Reflect.get(before, key), Reflect.get(after, key)))
  );
}

/** Chrome renders from everything but the streamed transcript items. */
function sameChrome<P extends ChromeProps>(before: P, after: P) {
  const { state: last, ...props } = before;
  const { state: next, ...nextProps } = after;
  const { detail, ...rest } = last;
  const { detail: nextDetail, ...nextRest } = next;
  return (
    detail?.session === nextDetail?.session &&
    sameEntries(rest, nextRest) &&
    sameEntries(props, nextProps)
  );
}

interface SessionIdProps {
  desk: Workspace;
  id: string;
}

function SessionId({ desk, id }: SessionIdProps) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    const timer = copied ? setTimeout(() => setCopied(false), 1500) : undefined;
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = async () => {
    try {
      await desk.api.copyText(id);
      setCopied(true);
    } catch (error) {
      desk.report(error);
    }
  };
  return (
    <button
      type="button"
      className="session-id"
      aria-label={`copy session ID ${id}`}
      title={id}
      onClick={() => void copy()}
    >
      <span className="trim">{id}</span>
      <span role="status">{copied && "copied"}</span>
    </button>
  );
}

function BarView({ desk, state, onToggle }: BarProps) {
  const { selected, detail, connection } = state;
  const pending = selected ? "loading…" : "new session";
  const heading = detail ? title(detail.session) : pending;
  return (
    <header className="bar">
      <button type="button" aria-label="toggle sidebar" onClick={onToggle}>
        <Icon name="sidebar" />
      </button>
      <div className="bar-title">
        <h1 className="trim" title={heading}>
          {heading}
        </h1>
        {selected && <SessionId key={selected} desk={desk} id={selected} />}
      </div>
      <span className={connection} title={connection}>
        {connection}
      </span>
      <Toolbar desk={desk} />
    </header>
  );
}

const Bar = memo(BarView, sameChrome);

function FlowsView({ desk }: ChromeProps) {
  return <Workflows desk={desk} />;
}
const Flows = memo(FlowsView, sameChrome);

interface ContentProps {
  desk: Workspace;
  theme: string;
  controls: Controls;
}
function Content({ desk, theme, controls }: ContentProps) {
  const { selected, detail } = desk.snapshot();
  const mood = lakeMood(desk);
  const reaction = useReactions(desk);
  return (
    <ReactionContext value={reaction}>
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
    </ReactionContext>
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
    <div className="problem" role="alert">
      <button
        className="error"
        type="button"
        onClick={offline ? () => void desk.connect() : desk.dismiss}
      >
        {offline ? `pan is offline · ${error || "retry"}` : error}
        <Icon name={offline ? "refresh" : "close"} />
      </button>
    </div>
  );
}

function sidebarProps({ desk, controls }: Omit<ContentProps, "theme">) {
  const state = desk.snapshot();
  const { sessions, selected, shelf } = state;
  return {
    desk,
    run: controls.run,
    bindings: controls.bindings,
    sessions,
    selected,
    shelf,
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
  useNotificationClicks(desk);
  const { visible, overlay, run } = controls;
  const sidebar = sidebarProps({ desk, controls });
  const panels = { desk, controls, sessions, theme, onTheme: setTheme };
  const toggle = useCallback(() => run("view.toggleSidebar"), [run]);
  return (
    <LinkHost value={desk}>
      <div className={visible ? "workspace" : "workspace wide"}>
        <Sidebar {...sidebar} />
        {overlay && (
          <button className="backdrop" aria-label="close sidebar" type="button" onClick={toggle} />
        )}
        <main inert={overlay}>
          <Bar desk={desk} state={state} onToggle={toggle} />
          <Flows desk={desk} state={state} />
          <SessionPane desk={desk} {...project}>
            <Content desk={desk} theme={theme} controls={controls} />
          </SessionPane>
        </main>
        <ToolPanels desk={desk} />
        {controls.panel && <Panels {...panels} panel={controls.panel} />}
        <BootstrapReviews desk={desk} />
      </div>
    </LinkHost>
  );
}

function useDesk(api: DesktopApi, cwd: string, remote: string) {
  const desk = useMemo(() => {
    const refreshMs = Number(localStorage.getItem("refreshMs") ?? 30_000);
    return new Desk(api, cwd, remote, refreshMs);
  }, [api, cwd, remote]);
  const state = useSyncExternalStore(desk.subscribe, desk.snapshot);
  useEffect(() => {
    const off = api.subscribe(desk.receive);
    void desk.connect();
    return off;
  }, [desk, api]);
  useRefresh(desk, state.refreshMs);
  return { state, desk };
}

function useRefresh(desk: Workspace, refreshMs: number) {
  useEffect(() => {
    localStorage.setItem("refreshMs", String(refreshMs));
    if (!refreshMs) {
      return undefined;
    }
    const timer = setInterval(() => {
      if (!document.hidden) {
        void (desk.snapshot().connection === "offline" ? desk.retry() : desk.refresh());
      }
    }, refreshMs);
    return () => clearInterval(timer);
  }, [desk, refreshMs]);
  useEffect(() => {
    globalThis.addEventListener("focus", desk.retry);
    return () => globalThis.removeEventListener("focus", desk.retry);
  }, [desk]);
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

function useNotificationClicks(desk: Workspace) {
  const open = useEffectEvent((detail: PromptTarget) => {
    const state = desk.snapshot();
    if (state.connection === "connected" && state.pending.some((p) => samePrompt(p, detail))) {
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
