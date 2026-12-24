import { useEffect, useRef, useState, useTransition } from "react";

import type { GitInfo } from "../src/client/client.ts";
import { contextPercent, footerStats, homed, panWorktreeFolder } from "../src/shared/format.ts";
import type { Composer } from "./composer-types.ts";
import { Icon } from "./icons.tsx";

const timeFormat = new Intl.DateTimeFormat("en-GB", { timeStyle: "medium", hour12: false });
function Clock() {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <time>{timeFormat.format(now)}</time>;
}

function gitMarks(info: GitInfo) {
  const marks = [
    info.dirty && "●",
    info.ahead && `↑${info.ahead}`,
    info.behind && `↓${info.behind}`,
  ];
  const about = [
    info.branch,
    info.dirty && "uncommitted changes",
    info.ahead && `${info.ahead} ahead`,
    info.behind && `${info.behind} behind`,
  ];
  return { marks: marks.filter(Boolean).join(" "), about: about.filter(Boolean).join(" · ") };
}

interface LabelProps {
  full: string;
  short: string;
}

function LocationLabel({ full, short }: LabelProps) {
  if (full === short) {
    return (
      <span className="trim">
        <bdi dir="ltr">{full}</bdi>
      </span>
    );
  }
  return (
    <span className="trim">
      <bdi dir="ltr" className="full-label">
        {full}
      </bdi>
      <bdi dir="ltr" className="short-label">
        {short}
      </bdi>
    </span>
  );
}

function compactFolder(path: string) {
  return panWorktreeFolder(path) ?? (path.split("/").at(-1) || path);
}

function Branch({ info }: { info: GitInfo }) {
  const { marks, about } = gitMarks(info);
  const short = info.branch.replace(
    /^pan\/.+\/(?<tail>[^/]+\/\d{2}-\d{2}\/\d{2}-\d{2}(?:-\d+)?)$/u,
    "$<tail>",
  );
  return (
    <span className="branch" title={about}>
      <Icon name="branch" size={15} />
      <LocationLabel full={info.branch} short={short} />
      {marks && <span className="git-marks">{marks}</span>}
    </span>
  );
}

async function resolve(c: Composer, value: string, onDone: () => void) {
  try {
    c.desk.setCwd(await c.desk.api.resolveDir({ path: value || "~", base: c.cwd }));
  } catch (error) {
    c.desk.report(error);
  } finally {
    onDone();
  }
}

interface TypedProps {
  c: Composer;
  onDone: () => void;
}

/** A remote host has no native picker: the folder is typed and resolved there. */
function TypedFolder({ c, onDone }: TypedProps) {
  const [value, setValue] = useState(c.cwd);
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => field.current?.select(), []);
  return (
    <input
      ref={field}
      className="folder-input"
      aria-label="folder"
      spellCheck={false}
      value={value}
      onChange={(event) => setValue(event.target.value)}
      onBlur={onDone}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          void resolve(c, value, onDone);
        } else if (event.key === "Escape") {
          event.preventDefault();
          onDone();
        }
      }}
    />
  );
}

function FolderLabel({ c, path }: { c: Composer; path: string }) {
  const { host, remote } = c.desk.snapshot();
  const shown = homed(path, host && remote ? { alias: remote, ...host } : null);
  return (
    <>
      <Icon name="folder" size={16} />
      {remote && <span className="host">{remote}</span>}
      <LocationLabel full={shown} short={compactFolder(shown)} />
    </>
  );
}

function FolderButton({ c, path }: { c: Composer; path: string }) {
  const [picking, choose] = useTransition();
  const [typing, setTyping] = useState(false);
  const { remote } = c.desk.snapshot();
  if (typing) {
    return <TypedFolder c={c} onDone={() => setTyping(false)} />;
  }
  const pick = async () => {
    try {
      c.desk.setCwd(await c.project.folder(c.cwd));
    } catch (error) {
      c.desk.report(error);
    }
  };
  return (
    <button
      className="path"
      type="button"
      aria-label="choose folder"
      disabled={picking}
      onClick={() => (remote ? setTyping(true) : choose(pick))}
      title={`${path} · /cd dir`}
    >
      <FolderLabel c={c} path={path} />
      <Icon name="down" size={14} />
    </button>
  );
}

interface TelemetryProps {
  c: Composer;
}

function contextLevel(percent: number | null) {
  if (percent === null || percent < 50) {
    return "low";
  }
  return percent >= 80 ? "high" : "mid";
}

function meterAttrs(percent: number | null) {
  if (percent === null) {
    return {};
  }
  return {
    role: "meter" as const,
    "aria-label": "context",
    "aria-valuemin": 0,
    "aria-valuemax": 100,
    "aria-valuenow": Math.round(percent),
  };
}

function Telemetry({ c }: TelemetryProps) {
  const { detail, connection, latencyMs } = c.desk.snapshot();
  const context = detail?.session.context ?? null;
  const stats = footerStats(context, connection === "connected" ? latencyMs : null);
  if (!stats.length) {
    return null;
  }
  const percent = contextPercent(context);
  const level = contextLevel(percent);
  const meter = meterAttrs(percent);
  return (
    <span className="telemetry">
      {stats.map(({ kind, text, title }) => (
        <span
          key={kind}
          data-stat={kind}
          data-level={kind === "context" ? level : undefined}
          title={title}
          {...(kind === "context" ? meter : {})}
        >
          {text}
        </span>
      ))}
    </span>
  );
}

interface LocationProps {
  c: Composer;
  path: string;
  editable: boolean;
  git: GitInfo | null;
}

/** Where the target works: folder (pickable for new sessions), branch with dirty/ahead/behind, clock. */
export function Location({ c, path, editable, git }: LocationProps) {
  return (
    <div className="location">
      {editable ? (
        <FolderButton c={c} path={path} />
      ) : (
        <span className="path" title={path}>
          <FolderLabel c={c} path={path} />
        </span>
      )}
      {git && <Branch info={git} />}
      <Telemetry c={c} />
      {git && <Clock />}
    </div>
  );
}
