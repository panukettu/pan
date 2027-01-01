import { memo, useEffect, useEffectEvent, useRef, useState } from "react";

import type {
  BranchReview,
  FileChange,
  FolderEntry,
  PreviewRequest,
} from "../src/client/client.ts";
import { errorText } from "../src/shared/errors.ts";
import { useAction } from "./actions.ts";
import { activeSession, type Workspace } from "./desk.ts";
import { Branch, BranchHeading, type BranchTarget } from "./files-branch.tsx";
import { hideFiles } from "./focus.ts";
import { Icon } from "./icons.tsx";

interface Props {
  desk: Workspace;
}

interface Root extends Props {
  cwd: string;
  /** the session the folder belongs to; empty without one */
  session: string;
  revision: number;
}

type FileTarget = Pick<PreviewRequest, "path" | "kind">;
type Target = FileTarget | BranchTarget;
type Tab = "files" | "changes" | "branch";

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
          setError(errorText(error_));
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
      aria-pressed={selected?.kind === "file" && selected.path === path}
      onClick={() => (entry.directory ? enter(path) : select({ path, kind: "file" }))}
    >
      <Icon name={entry.directory ? "folder" : "file"} size={16} />
      <span className="trim">{entry.name}</span>
    </button>
  );
}

interface DirectoryProps extends BrowserProps {
  /** a failed review, shown instead of a folder that fails to list too: a removed worktree */
  reviewError: string;
}

function Directory(props: DirectoryProps) {
  const { desk, cwd, folder, reviewError } = props;
  const { data, error } = useRead(props.revision, async () =>
    desk.api.listFolder({ cwd, path: folder }),
  );
  if (!data?.length) {
    return <p>{(error && reviewError) || error || (data ? "empty folder" : "loading…")}</p>;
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

/** A class per patch line; each file's lines before its first hunk are its header. */
function patchColors(rows: string[]) {
  let header = false;
  return rows.map((line) => {
    header = line.startsWith("diff --git ") || (header && !line.startsWith("@@"));
    return header ? "header" : patchColor(line);
  });
}

interface PatchProps {
  text: string;
  /** a commit's patch names each file it changed */
  headers: boolean;
}

export function Patch({ text, headers }: PatchProps) {
  const rows = text.split("\n");
  if (rows.length > 5000) {
    return text;
  }
  const start = headers ? 0 : rows.findIndex((line) => line.startsWith("@@"));
  const shown = rows.slice(Math.max(start, 0));
  const colors = patchColors(shown);
  return shown.map((line, i) => (
    <span key={i} className={colors[i]}>
      {line}
      {"\n"}
    </span>
  ));
}

interface PreviewProps extends Root {
  target: Target;
  close: () => void;
}

async function readPreview({ desk, cwd, session: id, target }: PreviewProps) {
  if (target.kind === "commit") {
    return desk.api.branchDiff({ id, commit: target.path });
  }
  if (target.kind === "branch") {
    return desk.api.branchDiff({ id, path: target.path });
  }
  return desk.api.previewFile({ cwd, ...target });
}

function Preview(props: PreviewProps) {
  const { revision, target, close } = props;
  const { data, error } = useRead(revision, async () => readPreview(props));
  const name = target.kind === "commit" ? target.name : target.path;
  return (
    <div className="file-preview">
      <div className="file-heading">
        <button type="button" aria-label="back to list" onClick={close}>
          <Icon name="back" size={16} />
        </button>
        <span className={target.kind === "commit" ? "trim subject" : "trim"} title={name}>
          {name}
        </span>
        {target.kind !== "file" && <small>{target.kind}</small>}
      </div>
      {data ? (
        <pre>
          {target.kind === "file" ? data : <Patch text={data} headers={target.kind === "commit"} />}
        </pre>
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

interface TreeProps extends DirectoryProps {
  checkedOut: boolean;
  tab: Tab;
  changes?: FileChange[] | null;
  review?: BranchReview | null;
  error: string;
}

function List(props: TreeProps) {
  const { tab, changes, review } = props;
  if (tab === "branch") {
    return review && <Branch {...props} review={review} />;
  }
  if (tab === "changes") {
    return changes && <Changes {...props} changes={changes} />;
  }
  return <Directory key={props.folder} {...props} />;
}

function Heading(props: TreeProps) {
  const { tab, review, folder } = props;
  if (tab === "branch") {
    return review && <BranchHeading review={review} />;
  }
  return <Breadcrumb {...props} folder={tab === "files" ? folder : ""} />;
}

function inReview(target: BranchTarget, review?: BranchReview | null) {
  const listed = target.kind === "commit" ? review?.commits : review?.files;
  return listed?.some((row) => ("id" in row ? row.id : row.path) === target.path) ?? false;
}

function tabOf({ kind }: Target): Tab {
  if (kind === "file") {
    return "files";
  }
  return kind === "commit" || kind === "branch" ? "branch" : "changes";
}

/** Whether the shown tab still lists what the preview shows: a refresh or a removed worktree may drop it. */
function listed(target: Target, { tab, changes, review }: TreeProps) {
  if (tabOf(target) !== tab) {
    return false;
  }
  if (target.kind === "commit" || target.kind === "branch") {
    return inReview(target, review);
  }
  if (target.kind === "file") {
    return true;
  }
  return changes?.some((change) => change.kind === target.kind && change.path === target.path);
}

function OpenReview({ desk, cwd, checkedOut, tab, selected }: TreeProps) {
  if (tab === "files" || !checkedOut || !desk.snapshot().host?.capabilities.includes("review")) {
    return null;
  }
  const open = () => {
    hideFiles();
    if (selected?.kind === "commit") {
      desk.openReview({ kind: "commit", cwd, commit: selected.path });
    } else {
      desk.openReview({ kind: tab === "branch" ? "branch" : "uncommitted", cwd });
    }
  };
  return (
    <button type="button" className="open-review" onClick={open}>
      open in review
    </button>
  );
}

function Tree(props: TreeProps) {
  const { select, error } = props;
  const selected = props.selected && listed(props.selected, props) ? props.selected : null;
  return (
    <div className="file-body">
      <div className="file-tree">
        <Heading {...props} />
        <OpenReview {...props} selected={selected} />
        <div className="file-list">
          {error && <p>{error}</p>}
          <List {...props} />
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

async function readReview({ desk, session }: Root) {
  const reviewed = session && desk.snapshot().host?.capabilities.includes("branchReview");
  return reviewed ? desk.api.branchReview(session) : null;
}

interface Reads {
  changes?: FileChange[] | null;
  review?: BranchReview | null;
  /** each tab's failed read, shown on that tab only */
  errors: Record<Tab, string>;
  /** until the branch is read: it decides the first tab */
  loading: boolean;
  /** false once the worktree is removed, remembered while a review fails to read */
  checkedOut: boolean;
}

/** The last review's answer stands while a refresh fails: a removed worktree stays removed. */
function useCheckedOut(review?: BranchReview | null) {
  const [known, setKnown] = useState(true);
  const now = review === undefined ? known : review?.checkedOut !== false;
  if (now !== known) {
    setKnown(now);
  }
  return now;
}

function useReads(root: Root): Reads {
  const { desk, cwd, revision } = root;
  const changes = useRead(revision, async () => desk.api.fileChanges(cwd));
  const branch = useRead(revision, async () => readReview(root));
  return {
    changes: changes.data,
    review: branch.data,
    errors: { files: "", changes: changes.error, branch: branch.error },
    loading: branch.data === undefined && !branch.error,
    checkedOut: useCheckedOut(branch.data),
  };
}

/** Tabs with something to show; a removed worktree leaves only its branch. */
function available({ changes, review, errors, checkedOut }: Reads): Record<Tab, boolean> {
  return {
    files: checkedOut,
    changes: Boolean(changes || errors.changes),
    branch: Boolean(review || errors.branch),
  };
}

/** The picked tab while it has something to show, else the first that does. */
function shownTab(picked: Tab | null, reads: Reads): Tab {
  const tabs = available(reads);
  if (picked && tabs[picked]) {
    return picked;
  }
  return tabs.files ? "files" : "branch";
}

/** Without a pick, the tab shown last stays while it can: a failed refresh keeps Branch. */
function useShownTab(picked: Tab | null, reads: Reads) {
  const [last, setLast] = useState<Tab | null>(null);
  const shown = shownTab(picked ?? last, reads);
  if (shown !== last) {
    setLast(shown);
  }
  return shown;
}

interface TabProps {
  tab: Tab;
  shown: Tab;
  count?: number;
  pick: (tab: Tab) => void;
}

function TabButton({ tab, shown, count, pick }: TabProps) {
  return (
    <button type="button" aria-pressed={tab === shown} onClick={() => pick(tab)}>
      {count === undefined ? tab : `${tab} · ${count}`}
    </button>
  );
}

type TabBarProps = Reads & Pick<TabProps, "shown" | "pick">;

function TabBar(props: TabBarProps) {
  const { changes, review, shown, pick } = props;
  const tabs = { shown, pick };
  const shows = available(props);
  return (
    <div className="file-tabs">
      {shows.files && <TabButton {...tabs} tab="files" />}
      {shows.changes && <TabButton {...tabs} tab="changes" count={changes?.length} />}
      {shows.branch && <TabButton {...tabs} tab="branch" count={review?.files.length} />}
    </div>
  );
}

function useBrowsing() {
  const [folder, setFolder] = useState("");
  const [selected, setSelected] = useState<Target | null>(null);
  const [picked, setPicked] = useState<Tab | null>(null);
  const enter = (path: string) => {
    setFolder(path);
    setSelected(null);
  };
  const pick = (tab: Tab) => {
    setPicked(tab);
    setSelected(null);
  };
  return { folder, selected, picked, enter, pick, select: setSelected };
}

function BrowserPanel(root: Root) {
  const { picked, pick, ...browsing } = useBrowsing();
  const reads = useReads(root);
  const shown = useShownTab(picked, reads);
  return (
    <>
      <TabBar {...reads} shown={shown} pick={pick} />
      {reads.loading ? (
        <div className="file-body">
          <p>loading…</p>
        </div>
      ) : (
        <Tree
          {...root}
          {...browsing}
          tab={shown}
          error={reads.errors[shown]}
          checkedOut={reads.checkedOut}
          reviewError={reads.errors.branch}
          changes={reads.changes}
          review={reads.review}
        />
      )}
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

function workingFolder(desk: Workspace) {
  const session = activeSession(desk);
  return { cwd: session?.cwd ?? desk.snapshot().cwd, session: session?.id ?? "" };
}

/** Counts refreshes: asked for, and after each turn of the selected session. */
function useRevision(desk: Workspace) {
  const [revision, setRevision] = useState(0);
  const running = desk.snapshot().detail?.session.state === "running";
  const [wasRunning, setWasRunning] = useState(running);
  if (running !== wasRunning) {
    setWasRunning(running);
    if (!running) {
      setRevision(revision + 1);
    }
  }
  return { revision, refresh: () => setRevision(revision + 1) };
}

export function Files({ desk }: Props) {
  const [open, setOpen] = useState(false);
  const { revision, refresh } = useRevision(desk);
  const panel = useRef<HTMLElement>(null);
  const folder = workingFolder(desk);
  useAction((id) => {
    const { host, pulls } = desk.snapshot();
    if (id === "view.files" && !pulls && host?.capabilities.includes("files")) {
      panel.current?.togglePopover();
    }
  });
  return (
    <section
      ref={panel}
      className="tool-panel"
      id="files"
      popover="manual"
      aria-label="working folder"
      onToggle={(event) => setOpen(event.newState === "open")}
    >
      <FileActions onRefresh={refresh} />
      {open && folder.cwd && (
        <Browser
          key={`${folder.session}:${folder.cwd}`}
          revision={revision}
          desk={desk}
          {...folder}
        />
      )}
    </section>
  );
}
