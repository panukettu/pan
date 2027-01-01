import { useRef } from "react";

import type { SessionInfo } from "../src/client/client.ts";
import { dispatch, useAction } from "./actions.ts";
import { Arena } from "./arena.tsx";
import { activeSession, type Workspace } from "./desk.ts";
import { Files } from "./files.tsx";
import { hideFiles } from "./focus.ts";
import { Icon } from "./icons.tsx";
import { labels, type Command } from "./keys.ts";
import { SwarmMap } from "./swarm.tsx";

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

function context(desk: Workspace) {
  const { pulls, review, detail, cwd } = desk.snapshot();
  if (pulls) {
    return { screen: pulls.address ? "pulls-detail" : "pulls-list", folder: "" } as const;
  }
  if (review) {
    const folder = "cwd" in review.source ? review.source.cwd : activeSession(desk)?.cwd || cwd;
    return { screen: "review", folder } as const;
  }
  if (detail) {
    return { screen: "session", folder: detail.session.cwd, session: detail.session } as const;
  }
  return { screen: "home", folder: cwd } as const;
}

async function open(desk: Workspace, id: Command) {
  const { selected, remote } = desk.snapshot();
  const { folder } = context(desk);
  if (id === "session.editor") {
    if (remote || !folder) {
      throw new Error("no local folder to open");
    }
    return desk.api.openTarget({ kind: "editor", id: "", cwd: folder });
  }
  const kind = id === "session.rex" ? "rex" : "terminal";
  return desk.api.openTarget({
    kind,
    id: selected,
    cwd: activeSession(desk)?.cwd ?? desk.snapshot().cwd,
  });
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
    desk.openReview({ kind: "uncommitted", cwd: activeSession(desk)?.cwd ?? cwd });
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
      !context(desk).session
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
  ["settings.open", "settings"],
];

function sessionActions(session: SessionInfo) {
  const items: Item[] = [
    ["session.rename", "edit"],
    ["session.category", "categories"],
    ["session.archive", "archive"],
  ];
  if (session.orchestrator) {
    items.push(["session.stopAll", "stop"]);
  }
  if (session.attached) {
    items.push(["session.release", "close"]);
  }
  return items;
}

function options(desk: Workspace) {
  const { remote } = desk.snapshot();
  const { session, folder } = context(desk);
  const tools: Item[] = [];
  if (!remote && folder) {
    tools.push(["session.editor", "folder"]);
  }
  if (session && !remote && !session.transcriptOnly) {
    tools.push(["session.terminal", "commands"], ["session.rex", "sidebar"]);
  }
  return [session ? sessionActions(session) : [], tools, host].filter((items) => items.length);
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
  const { host, hostSettings } = desk.snapshot();
  const { screen } = context(desk);
  if (!host || ["pulls-list", "pulls-detail"].includes(screen)) {
    return null;
  }
  return (
    <>
      {screen !== "review" && hostSettings?.["experimental.arena"] && <Arena desk={desk} />}
      {host.capabilities.includes("review") && (
        <button
          type="button"
          aria-label="review"
          title="review"
          aria-pressed={screen === "review"}
          onClick={() => dispatch("view.review")}
        >
          <Icon name="review" size={20} />
        </button>
      )}
      {host.capabilities.includes("files") && (
        <button type="button" aria-label="files" title="files and changes" popoverTarget="files">
          <Icon name="folder" size={20} />
        </button>
      )}
    </>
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
        <button type="button" title="keep awake" onClick={() => dispatch("settings.open", "host")}>
          ⚡
        </button>
      )}
      {pending.length > 0 && (
        <button type="button" className="waiting" onClick={() => dispatch("session.waiting")}>
          {pending.length} waiting
        </button>
      )}
      <div className="tool-strip">
        <Tools desk={desk} />
        <button
          type="button"
          aria-label="more actions"
          title="more actions"
          popoverTarget="actions"
        >
          <Icon name="more" />
        </button>
      </div>
    </div>
  );
}
