import { memo, useEffect, useEffectEvent, useRef, useState } from "react";

import type { FileChange, FolderEntry, PreviewRequest } from "../src/client/client.ts";
import { useAction } from "./actions.ts";
import type { Workspace } from "./desk.ts";
import { Icon } from "./icons.tsx";
import { source } from "./workflow-runs.ts";

interface Props {
  desk: Workspace;
}

interface Root extends Props {
  cwd: string;
  revision: number;
}

type Target = Pick<PreviewRequest, "path" | "kind">;

interface BrowserProps extends Root {
  folder: string;
  enter: (path: string) => void;
  selected: Target | null;
  select: (target: Target | null) => void;
}

function useRead<T>(revision: number, load: () => Promise<T>) {
  const request = useEffectEvent(load);
  const [data, setData] = useState<T>();
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    const read = async () => {
      try {
        const value = await request();
        if (active) {
          setError("");
          setData(value);
        }
      } catch (error_) {
        if (active) {
          setData(undefined);
          setError(error_ instanceof Error ? error_.message : String(error_));
        }
      }
    };
    void read();
    return () => {
      active = false;
    };
  }, [revision]);
  return { data, error };
}

interface EntryProps {
  entry: FolderEntry;
  browser: BrowserProps;
}

function Entry({ entry, browser }: EntryProps) {
  const { folder, select, enter, selected } = browser;
  const path = folder ? `${folder}/${entry.name}` : entry.name;
  return (
    <button
      type="button"
      title={entry.name}
      aria-pressed={selected?.path === path}
      onClick={() => (entry.directory ? enter(path) : select({ path, kind: "file" }))}
    >
      <Icon name={entry.directory ? "folder" : "file"} size={16} />
      <span className="trim">{entry.name}</span>
    </button>
  );
}

function Directory(props: BrowserProps) {
  const { desk, cwd, folder } = props;
  const { data, error } = useRead(props.revision, async () =>
    desk.api.listFolder({ cwd, path: folder }),
  );
  if (!data?.length) {
    return <p>{error || (data ? "empty folder" : "loading…")}</p>;
  }
  return data.map((entry) => <Entry key={entry.name} entry={entry} browser={props} />);
}

interface ChangesProps extends BrowserProps {
  changes: FileChange[];
}
const kinds = ["staged", "unstaged", "untracked"] as const;

function Changes({ changes, select, selected }: ChangesProps) {
  if (!changes.length) {
    return <p>no changes</p>;
  }
  return kinds.map((kind) => {
    const items = changes.filter((change) => change.kind === kind);
    return (
      items.length > 0 && (
        <section key={kind}>
          <h2>
            {kind} · {items.length}
          </h2>
          {items.map(({ path, status }) => (
            <button
              type="button"
              key={path}
              title={path}
              aria-label={`${kind} ${path}`}
              aria-pressed={selected?.path === path && selected.kind === kind}
              onClick={() => select({ path, kind })}
            >
              <b data-status={status}>{status}</b>
              <span className="trim">{path}</span>
            </button>
          ))}
        </section>
      )
    );
  });
}

function patchColor(line: string) {
  if (line.startsWith("@@")) {
    return "hunk";
  }
  if (line.startsWith("+")) {
    return "added";
  }
  return line.startsWith("-") ? "removed" : "";
}

interface PatchProps {
  text: string;
}

function Patch({ text }: PatchProps) {
  const rows = text.split("\n");
  if (rows.length > 5000) {
    return text;
  }
  const start = rows.findIndex((line) => line.startsWith("@@"));
  return rows.slice(Math.max(start, 0)).map((line, i) => (
    <span key={i} className={patchColor(line)}>
      {line}
      {"\n"}
    </span>
  ));
}

interface PreviewProps extends Root {
  target: Target;
  close: () => void;
}

function Preview({ desk, cwd, revision, target, close }: PreviewProps) {
  const { data, error } = useRead(revision, async () => desk.api.previewFile({ cwd, ...target }));
  return (
    <div className="file-preview">
      <div className="file-heading">
        <button type="button" aria-label="back to list" onClick={close}>
          <Icon name="back" size={16} />
        </button>
        <span className="trim" title={target.path}>
          {target.path}
        </span>
        {target.kind !== "file" && <small>{target.kind}</small>}
      </div>
      {data ? (
        <pre>{target.kind === "file" ? data : <Patch text={data} />}</pre>
      ) : (
        <p>{error || "loading…"}</p>
      )}
    </div>
  );
}

function Breadcrumb({ folder, enter, cwd }: BrowserProps) {
  const parent = folder.split("/").slice(0, -1).join("/");
  const name = cwd.split("/").filter(Boolean).at(-1) || "/";
  return (
    <div className="file-heading">
      {folder && (
        <button type="button" aria-label="parent folder" onClick={() => enter(parent)}>
          <Icon name="back" size={16} />
        </button>
      )}
      <span className="trim" title={cwd}>
        {folder ? `${name}/${folder}` : name}
      </span>
    </div>
  );
}

interface TreeProps extends BrowserProps {
  changes?: FileChange[] | null;
  error: string;
}

function Tree(props: TreeProps) {
  const { select, folder, changes, error } = props;
  const selected = currentSelection(props.selected, changes);
  return (
    <div className="file-body">
      <div className="file-tree">
        <Breadcrumb {...props} folder={changes ? "" : folder} />
        <div className="file-list">
          {error && <p>{error}</p>}
          {changes ? (
            <Changes {...props} changes={changes} />
          ) : (
            <Directory key={folder} {...props} />
          )}
        </div>
      </div>
      {selected && (
        <Preview
          key={`${selected.kind}:${selected.path}`}
          {...props}
          target={selected}
          close={() => select(null)}
        />
      )}
    </div>
  );
}

function currentSelection(target: Target | null, changes: FileChange[] | null | undefined) {
  if (!target || target.kind === "file") {
    return target;
  }
  return changes?.some((change) => change.kind === target.kind && change.path === target.path)
    ? target
    : null;
}

function BrowserPanel(root: Root) {
  const { desk, cwd, revision } = root;
  const [folder, setFolder] = useState("");
  const [selected, setSelected] = useState<Target | null>(null);
  const [diff, setDiff] = useState(false);
  const { data, error } = useRead(revision, async () => desk.api.fileChanges(cwd));
  const enter = (path: string) => {
    setFolder(path);
    setSelected(null);
  };
  const tab = (value: boolean) => {
    setDiff(value);
    setSelected(null);
  };
  const props = { ...root, folder, enter, selected, select: setSelected };
  return (
    <>
      <div className="file-tabs">
        <button type="button" aria-pressed={!diff} onClick={() => tab(false)}>
          files
        </button>
        {data && (
          <button type="button" aria-pressed={diff} onClick={() => tab(true)}>
            changes · {data.length}
          </button>
        )}
      </div>
      <Tree {...props} error={error} changes={diff ? data : null} />
    </>
  );
}

const Browser = memo(BrowserPanel);

interface FileActionsProps {
  onRefresh: () => void;
}

function FileActions({ onRefresh }: FileActionsProps) {
  return (
    <div className="file-actions">
      <button type="button" aria-label="refresh files" title="refresh files" onClick={onRefresh}>
        <Icon name="refresh" size={16} />
      </button>
      <button
        type="button"
        aria-label="close files"
        popoverTarget="files"
        popoverTargetAction="hide"
      >
        <Icon name="close" size={16} />
      </button>
    </div>
  );
}

export function Files({ desk }: Props) {
  const [open, setOpen] = useState(false);
  const [revision, setRevision] = useState(0);
  const panel = useRef<HTMLElement>(null);
  const cwd = source(desk)?.cwd ?? desk.snapshot().cwd;
  useAction((id) => {
    if (id === "view.files" && desk.snapshot().host?.capabilities.includes("files")) {
      panel.current?.togglePopover();
    }
  });
  return (
    <section
      ref={panel}
      className="tool-panel"
      id="files"
      popover="auto"
      aria-label="working folder"
      onToggle={(event) => setOpen(event.newState === "open")}
    >
      <FileActions onRefresh={() => setRevision(revision + 1)} />
      {open && cwd && <Browser key={cwd} revision={revision} desk={desk} cwd={cwd} />}
    </section>
  );
}
