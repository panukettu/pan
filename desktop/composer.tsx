import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react";

import { useAction } from "./actions.ts";
import { EMPTY, useStore } from "./composer-draft.ts";
import { Attachments, Glyph, HistorySearch, Review, Suggestions } from "./composer-extras.tsx";
import { useGit } from "./composer-git.ts";
import { Location } from "./composer-location.tsx";
import {
  action,
  applyPermissions,
  attachFiles,
  readOnly,
  canSend,
  drop,
  enhance,
  isCommand,
  keyDown,
  paste,
  running,
  submit,
} from "./composer-logic.ts";
import { SUGGESTIONS_ID, suggest } from "./composer-slash.ts";
import { Agents, Mode, Recipients, SessionTune } from "./composer-tune.tsx";
import type {
  Composer,
  Edit,
  Enhance,
  Highlight,
  Offer,
  Project,
  Recall,
  Store,
} from "./composer-types.ts";
import type { Workspace } from "./desk.ts";
import { Icon } from "./icons.tsx";

export type { Project } from "./composer-types.ts";

interface PaneProps extends Project {
  desk: Workspace;
  children: ReactNode;
}

const ACCEPT = "image/png,image/jpeg,image/gif,image/webp";
const NOTICE_MS = 2600;
const NO_RECALL: Recall = { index: -1, stash: "" };

function useNotice() {
  const [notice, setNotice] = useState("");
  useEffect(() => {
    const timer = notice ? setTimeout(() => setNotice(""), NOTICE_MS) : undefined;
    return () => clearTimeout(timer);
  }, [notice]);
  return [notice, setNotice] as const;
}

function usePanels() {
  const [recall, setRecall] = useState(NO_RECALL);
  const [searching, setSearching] = useState(false);
  const [review, setReview] = useState<Enhance | null>(null);
  const [tuning, setTuning] = useState("");
  const [highlight, setHighlight] = useState<Highlight>({ text: "", index: 0 });
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  return {
    recall,
    setRecall,
    searching,
    setSearching,
    review,
    setReview,
    tuning,
    setTuning,
    highlight,
    setHighlight,
    dismissed,
    setDismissed,
    sending,
    setSending,
  };
}

function offerOf(desk: Workspace): Offer {
  const { detail, profiles } = desk.snapshot();
  return {
    commands: detail?.commands ?? [],
    models: detail?.models ?? [],
    model: detail?.session.model ?? null,
    profiles: profiles.map((profile) => profile.id),
  };
}

function available(desk: Workspace, store: Store) {
  const { profiles } = desk.snapshot();
  if (store.agents) {
    const chosen = store.agents.filter((agent) => profiles.some((p) => p.id === agent.profile));
    if (chosen.length || !store.agents.length) {
      return chosen;
    }
  }
  const active = profiles.find((profile) => profile.id === "codex") ?? profiles[0];
  return active ? [{ profile: active.id }] : [];
}

function launch(desk: Workspace, project: Project, store: Store) {
  const { cwd, launchPermissions } = desk.snapshot();
  return {
    permissions: launchPermissions,
    agents: available(desk, store),
    cwd: cwd || project.initialFolder,
  };
}

function useComposer(desk: Workspace, project: Project, store: Store): Composer {
  const panels = usePanels();
  const [notice, notify] = useNotice();
  const refs = { model: useRef(null), file: useRef(null), input: useRef(null) };
  const key = desk.snapshot().selected;
  const entry = store.drafts[key] ?? EMPTY;
  const edit: Edit = (change, at = key) => store.edit(at, change);
  const rows = panels.dismissed === entry.text ? [] : suggest(entry.text, offerOf(desk));
  const held = panels.highlight.text === entry.text ? panels.highlight.index : 0;
  return {
    ...panels,
    ...launch(desk, project, store),
    desk,
    project,
    store,
    key,
    entry,
    edit,
    rows,
    notice,
    notify,
    refs,
    active: Math.max(0, Math.min(held, rows.length - 1)),
    dismiss: panels.setDismissed,
    setText: (text) => edit((current) => ({ ...current, text })),
  };
}

function placeholder(c: Composer) {
  const { marked, detail } = c.desk.snapshot();
  if (marked.length) {
    return `message ${marked.length} marked…`;
  }
  if (readOnly(c)) {
    return "/command";
  }
  return detail ? "reply…" : "what’s cooking?";
}

function Input({ c }: { c: Composer }) {
  const { entry, refs, rows, active } = c;
  useEffect(() => {
    if (!document.activeElement?.matches("aside [data-category]")) {
      refs.input.current?.focus();
    }
  }, [refs.input]);
  return (
    <textarea
      ref={refs.input}
      rows={1}
      placeholder={placeholder(c)}
      aria-label="message"
      aria-activedescendant={rows.length ? `${SUGGESTIONS_ID}-${active}` : undefined}
      aria-controls={rows.length ? SUGGESTIONS_ID : undefined}
      spellCheck={!isCommand(entry.text)}
      value={entry.text}
      readOnly={c.desk.sending()}
      onChange={(event) => {
        c.setText(event.target.value);
        c.setRecall(NO_RECALL);
        c.setReview(null);
      }}
      onPaste={(event) => paste(c, event)}
      onKeyDown={(event) => keyDown(c, event)}
    />
  );
}

function Picker({ c }: { c: Composer }) {
  const { remote } = c.desk.snapshot();
  return (
    <label className="tool" title={remote ? "images need a local host" : "attach image"}>
      <Icon name="image" size={17} />
      <input
        ref={c.refs.file}
        type="file"
        accept={ACCEPT}
        multiple
        aria-label="attach image"
        disabled={Boolean(remote)}
        onChange={(event) => {
          const files = [...(event.target.files ?? [])];
          event.target.value = "";
          void attachFiles(c, files);
        }}
      />
    </label>
  );
}

function Tools({ c }: { c: Composer }) {
  return (
    <div className="tools">
      <Picker c={c} />
      <button
        type="button"
        className="tool"
        aria-label="enhance prompt"
        title="enhance prompt"
        disabled={Boolean(c.review?.pending)}
        onClick={() => void enhance(c)}
      >
        <Glyph name="spark" />
      </button>
      <button
        type="button"
        className="tool"
        aria-label="prompt history"
        title="prompt history"
        onClick={() => c.setSearching(true)}
      >
        <Glyph name="history" />
      </button>
    </div>
  );
}

function SendButton({ c }: { c: Composer }) {
  const { desk } = c;
  return (
    <>
      {running(c) && !readOnly(c) && (
        <button
          type="button"
          className="tool"
          aria-label="interrupt"
          title="interrupt"
          disabled={!desk.canRespond()}
          onClick={() => void desk.respond()}
        >
          <Icon name="stop" size={20} />
        </button>
      )}
      <button
        type="button"
        className="send"
        disabled={!canSend(c)}
        aria-label="send"
        aria-busy={desk.sending()}
        onClick={() => void submit(c)}
      >
        <Icon name="send" size={22} />
      </button>
    </>
  );
}

function Command({ c }: { c: Composer }) {
  const session = c.desk.snapshot().detail?.session;
  const shell = c.entry.text.trimStart().startsWith("!");
  return (
    <div className="command">
      <span className="chevron" aria-hidden="true">
        {shell ? "$" : "❯"}
      </span>
      <div className="entry" data-draft={c.entry.text}>
        <Input c={c} />
      </div>
      <Tools c={c} />
      {readOnly(c) ? (
        <span className="locked">read only</span>
      ) : (
        <Mode
          value={session?.permissions ?? c.permissions}
          onChange={(mode) => void applyPermissions(c, mode)}
        />
      )}
      <SendButton c={c} />
    </div>
  );
}

function TrayLine({ c }: { c: Composer }) {
  const { entry, notice } = c;
  const { marked } = c.desk.snapshot();
  if (!entry.images.length && !marked.length && !notice) {
    return null;
  }
  return (
    <div className="tray-line">
      {marked.length > 0 && <Recipients desk={c.desk} />}
      {entry.images.length > 0 && (
        <Attachments
          images={entry.images}
          onRemove={(image) =>
            c.edit((current) => ({
              ...current,
              images: current.images.filter((picture) => picture.path !== image.path),
            }))
          }
        />
      )}
      <p className="notice" role="status">
        {notice}
      </p>
    </div>
  );
}

function RecallPanel({ c }: { c: Composer }) {
  const back = () => {
    c.setSearching(false);
    c.refs.input.current?.focus();
  };
  return (
    <HistorySearch
      lines={c.store.lines}
      onClose={back}
      onPick={(line) => {
        c.setText(line);
        back();
      }}
    />
  );
}

function Tray({ c }: { c: Composer }) {
  const { rows, active, review } = c;
  return (
    <div className="tray">
      {rows.length > 0 && (
        <Suggestions
          rows={rows}
          active={active}
          onPick={(row) => {
            c.setText(row.value);
            c.refs.input.current?.focus();
          }}
        />
      )}
      {c.searching && <RecallPanel c={c} />}
      {review && (
        <Review
          pending={review.pending}
          onKeep={() => c.setReview(null)}
          onRestore={() => {
            c.setText(review.original);
            c.setReview(null);
          }}
        />
      )}
      <TrayLine c={c} />
    </div>
  );
}

function within(node: HTMLElement | null, target: EventTarget | null) {
  return target instanceof Node && Boolean(node?.contains(target));
}

/** Files dragged over the composer: highlighted, then attached on drop. */
function useDrop(c: Composer) {
  const zone = useRef<HTMLElement>(null);
  const [dragging, setDragging] = useState(false);
  const onDrop = useEffectEvent((event: DragEvent) => {
    setDragging(false);
    drop(c, event);
  });
  useEffect(() => {
    const node = zone.current;
    const over = (event: DragEvent) =>
      setDragging(Boolean(event.dataTransfer?.types.includes("Files")));
    const leave = (event: DragEvent) => setDragging(within(node, event.relatedTarget));
    node?.addEventListener("dragover", over);
    node?.addEventListener("dragleave", leave);
    node?.addEventListener("drop", onDrop);
    return () => {
      node?.removeEventListener("dragover", over);
      node?.removeEventListener("dragleave", leave);
      node?.removeEventListener("drop", onDrop);
    };
  }, []);
  return { zone, dragging };
}

function Prompt({ c }: { c: Composer }) {
  const session = c.desk.snapshot().detail?.session;
  const path = session?.cwd ?? c.cwd;
  const git = useGit(c, path, running(c));
  const { zone, dragging } = useDrop(c);
  return (
    <footer
      ref={zone}
      className={git ? "compose git" : "compose"}
      data-drop={dragging || undefined}
    >
      <Location c={c} path={path} editable={!session} git={git} />
      <Command c={c} />
    </footer>
  );
}

function Header({ c }: { c: Composer }) {
  const { detail } = c.desk.snapshot();
  if (detail) {
    return <SessionTune desk={c.desk} detail={detail} modelRef={c.refs.model} />;
  }
  return (
    <Agents
      desk={c.desk}
      agents={c.agents}
      onChange={(agents) => c.store.setAgents(agents)}
      tuning={c.tuning}
      onTuning={(profile) => c.setTuning(profile)}
    />
  );
}

interface BodyProps {
  desk: Workspace;
  project: Project;
  store: Store;
  children: ReactNode;
}

function Body({ desk, project, store, children }: BodyProps) {
  const c = useComposer(desk, project, store);
  useAction((id) => action(c, id));
  const { selected, detail } = desk.snapshot();
  const loading = selected && !detail;
  return (
    <>
      {!loading && <Header c={c} />}
      <div className={selected ? "thread" : "home"}>{children}</div>
      {!loading && <Tray c={c} />}
      {!loading && <Prompt c={c} />}
    </>
  );
}

/** The thread with its composer: launch choices or the session's settings above, the prompt below. */
export function SessionPane({ desk, children, ...project }: PaneProps) {
  const store = useStore();
  return (
    <Body key={desk.snapshot().selected} desk={desk} project={project} store={store}>
      {children}
    </Body>
  );
}
