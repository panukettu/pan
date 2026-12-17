import { useEffect, useRef } from "react";

import { dispatch, useAction } from "./actions.ts";
import type { Workspace } from "./desk.ts";
import { Icon } from "./icons.tsx";
import { labels, type Command } from "./keys.ts";

interface Props {
  desk: Workspace;
}

function jump(desk: Workspace, target?: string) {
  const { pending, selected } = desk.snapshot();
  const ids = [...new Set(pending.map((prompt) => prompt.sessionId))];
  const next = target ?? ids[ids.indexOf(selected) + 1] ?? ids[0];
  if (next) {
    desk.mark([]);
    void desk.select(next);
  }
}

async function operate(desk: Workspace, id: Command, args?: string) {
  const { selected } = desk.snapshot();
  switch (id) {
    case "session.release": {
      return desk.api.release(selected);
    }
    case "session.stopAll": {
      return desk.api.interrupt(selected, { cascade: true });
    }
    case "session.rex":
    case "session.editor":
    case "session.terminal": {
      return open(desk, id);
    }
    case "host.awake": {
      return toggleAwake(desk, args);
    }
    default: {
      break;
    }
  }
}
async function toggleAwake(desk: Workspace, args?: string) {
  if (args && !["on", "off"].includes(args)) {
    throw new Error("usage · /amphetamine [on|off]");
  }
  await desk.api.amphetamine(args ? args === "on" : !desk.snapshot().awake.active);
}

async function open(desk: Workspace, id: Command) {
  const { detail, cwd, selected } = desk.snapshot();
  return desk.api.openTarget({
    kind: terminalKind(id),
    id: selected,
    cwd: detail?.session.cwd ?? cwd,
  });
}
function terminalKind(id: Command) {
  if (id === "session.editor") {
    return "editor";
  }
  return id === "session.rex" ? "rex" : "terminal";
}

function useToolbar(desk: Workspace) {
  useAction((id, args) => {
    if (id === "session.waiting") {
      jump(desk, args);
    }
    if (id === "session.back" || id === "session.forward") {
      desk.navigate(id === "session.back");
    }
    if (
      ["session.stopAll", "session.release", "session.rex", "session.terminal"].includes(id) &&
      !desk.snapshot().selected
    ) {
      desk.report("select a session");
      return;
    }
    void run(desk, id, args);
  });
}

async function run(desk: Workspace, id: Command, args?: string) {
  try {
    await operate(desk, id, args);
  } catch (error) {
    desk.report(error);
  }
}

function options(desk: Workspace) {
  const { detail, remote } = desk.snapshot();
  const list: Command[] = remote
    ? ["view.usage", "host.settings"]
    : ["view.usage", "host.settings", "session.editor"];
  if (detail) {
    list.push("session.rename", "session.category", "session.archive");
    if (!remote && !detail.session.transcriptOnly) {
      list.push("session.terminal", "session.rex");
    }
    if (detail.session.orchestrator) {
      list.push("session.stopAll");
    }
    if (detail.session.attached) {
      list.push("session.release");
    }
  }
  return list;
}

function useMenu() {
  const ref = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const close = (e: Event) => {
      if (ref.current && e.target instanceof Node && !ref.current.contains(e.target)) {
        ref.current.open = false;
      }
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && ref.current?.open) {
        event.preventDefault();
        ref.current.open = false;
      }
    };
    document.addEventListener("keydown", escape);
    document.addEventListener("pointerdown", close);
    document.addEventListener("focusin", close);
    return () => {
      document.removeEventListener("keydown", escape);
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("focusin", close);
    };
  }, []);
  return ref;
}
function More({ desk }: Props) {
  const ref = useMenu();
  return (
    <details className="more" ref={ref}>
      <summary aria-label="more actions">•••</summary>
      <div>
        {options(desk).map((id) => (
          <button
            type="button"
            key={id}
            onClick={() => {
              if (ref.current) {
                ref.current.open = false;
              }
              dispatch(id);
            }}
          >
            {labels[id]}
          </button>
        ))}
      </div>
    </details>
  );
}

export function Toolbar({ desk }: Props) {
  const { pending, remote, awake } = desk.snapshot();
  useToolbar(desk);
  return (
    <div className="desk-tools">
      {remote && (
        <small className="trim" title={remote}>
          ⇄ {remote}
        </small>
      )}
      {awake.active && (
        <button type="button" title="keep awake" onClick={() => dispatch("host.settings")}>
          ⚡
        </button>
      )}
      {pending.length > 0 && (
        <button type="button" className="waiting" onClick={() => dispatch("session.waiting")}>
          {pending.length} waiting
        </button>
      )}
      <button
        type="button"
        aria-label="workflows"
        title="workflows"
        onClick={() => dispatch("flow.open")}
      >
        <Icon name="flows" />
        <span>workflows</span>
      </button>
      <More desk={desk} />
    </div>
  );
}
