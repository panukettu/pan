import { useRef } from "react";

import { dispatch, useAction } from "./actions.ts";
import { Arena } from "./arena.tsx";
import type { Workspace } from "./desk.ts";
import { Files } from "./files.tsx";
import { hideFiles } from "./focus.ts";
import { Icon } from "./icons.tsx";
import { labels, type Command } from "./keys.ts";
import { SwarmMap } from "./swarm.tsx";
import { source } from "./workflow-runs.ts";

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

function toggleReview(desk: Workspace) {
  const { review, cwd, host } = desk.snapshot();
  if (!host?.capabilities.includes("review")) {
    return;
  }
  hideFiles();
  if (review) {
    desk.closeReview();
  } else {
    desk.openReview({ kind: "uncommitted", cwd: source(desk)?.cwd ?? cwd });
  }
}

function toggleTools(desk: Workspace, id: Command) {
  if (id === "view.pulls") {
    hideFiles();
    if (desk.snapshot().pulls) {
      desk.closeReview();
    } else {
      desk.resumePulls();
    }
  }
  if (id === "view.review") {
    toggleReview(desk);
  }
}
function useToolbar(desk: Workspace) {
  useAction((id, args) => {
    toggleTools(desk, id);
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

type Item = [Command, React.ComponentProps<typeof Icon>["name"]];

const host: Item[] = [
  ["view.usage", "usage"],
  ["host.settings", "settings"],
];

function options(desk: Workspace) {
  const { detail, remote } = desk.snapshot();
  const tools: Item[] = remote ? [] : [["session.editor", "folder"]];
  const session: Item[] = [];
  if (detail) {
    session.push(
      ["session.rename", "edit"],
      ["session.category", "categories"],
      ["session.archive", "archive"],
    );
    if (!remote && !detail.session.transcriptOnly) {
      tools.push(["session.terminal", "commands"], ["session.rex", "sidebar"]);
    }
    if (detail.session.orchestrator) {
      session.push(["session.stopAll", "stop"]);
    }
    if (detail.session.attached) {
      session.push(["session.release", "close"]);
    }
  }
  return [session, tools, host].filter((items) => items.length);
}

export function ToolPanels({ desk }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  return (
    <>
      {desk.snapshot().host?.experimental.swarmMap && <SwarmMap desk={desk} />}
      {desk.snapshot().host?.capabilities.includes("files") && <Files desk={desk} />}
      <div
        id="actions"
        className="tool-panel"
        popover="auto"
        ref={ref}
        onToggle={({ newState }) => newState === "open" && hideFiles()}
      >
        {options(desk).map((group) => (
          <div key={group[0]?.[0]}>
            {group.map(([id, icon]) => (
              <button
                type="button"
                key={id}
                onClick={() => {
                  ref.current?.hidePopover();
                  dispatch(id);
                }}
              >
                <Icon name={icon} size={16} />
                {labels[id]}
              </button>
            ))}
          </div>
        ))}
      </div>
    </>
  );
}

function Tools({ desk }: Props) {
  return (
    <div className="tool-strip">
      {desk.snapshot().hostSettings?.["experimental.arena"] && <Arena desk={desk} />}
      <button
        type="button"
        aria-label="workflows"
        title="workflows"
        onClick={() => dispatch("flow.open")}
      >
        <Icon name="flows" />
      </button>
      {desk.snapshot().host?.capabilities.includes("review") && (
        <button
          type="button"
          aria-label="review"
          title="review"
          aria-pressed={Boolean(desk.snapshot().review)}
          onClick={() => dispatch("view.review")}
        >
          <Icon name="review" size={20} />
        </button>
      )}
      {desk.snapshot().host?.capabilities.includes("files") && (
        <button type="button" aria-label="files" title="files and changes" popoverTarget="files">
          <Icon name="folder" size={20} />
        </button>
      )}
      <button type="button" aria-label="more actions" title="more actions" popoverTarget="actions">
        <Icon name="more" />
      </button>
    </div>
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
      <Tools desk={desk} />
    </div>
  );
}
