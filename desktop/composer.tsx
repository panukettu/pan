import {
  type ReactNode,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import {
  attachmentRanges,
  EMPTY_DRAFT,
  removeAttachment,
  type SavedDraft,
  syncAttachments,
} from "../src/shared/drafts.ts";
import { useAction } from "./actions.ts";
import { appendReview, useStore } from "./composer-draft.ts";
import { Attachments, Glyph, HistorySearch, Review, Suggestions } from "./composer-extras.tsx";
import { FollowupTray, KeptDrafts } from "./composer-followups.tsx";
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
  pickSuggestion,
  running,
  sendTitle,
  submit,
  typeText,
} from "./composer-logic.ts";
import { SUGGESTIONS_ID, useSuggestions } from "./composer-slash.ts";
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
import { focusComposer } from "./focus.ts";
import { Icon } from "./icons.tsx";
import { PullRequests } from "./pull-requests.tsx";
import { ReviewWorkers } from "./review-diff.tsx";
import { ReviewView } from "./review.tsx";

export type { Project } from "./composer-types.ts";

interface PaneProps extends Project {
  desk: Workspace;
  children: ReactNode;
}

const NOTICE_MS = 2600;
const NO_RECALL: Recall = { index: -1, stash: EMPTY_DRAFT };

interface Panels {
  owner: { key: string };
  recall: Recall;
  searching: boolean;
  review: Enhance | null;
  tuning: string;
  highlight: Highlight;
  dismissed: string | null;
  cursor: number | null;
  sending: boolean;
  notice: string;
}

function initialPanels(key: string): Panels {
  return {
    owner: { key },
    recall: NO_RECALL,
    searching: false,
    review: null,
    tuning: "",
    highlight: { text: "", index: 0 },
    dismissed: null,
    cursor: null,
    sending: false,
    notice: "",
  };
}

function usePanels(key: string) {
  const [panels, setPanels] = useState(() => initialPanels(key));
  const { owner, notice } = panels;
  if (owner.key !== key) {
    setPanels(initialPanels(key));
  }
  const update = useCallback(
    (change: Partial<Panels> | ((state: Panels) => Partial<Panels>)) => {
      setPanels((current) => {
        if (current.owner !== owner) {
          return current;
        }
        return { ...current, ...(typeof change === "function" ? change(current) : change) };
      });
    },
    [owner],
  );
  const setReview: Composer["setReview"] = (change) =>
    update(({ review }) => ({ review: typeof change === "function" ? change(review) : change }));
  useEffect(() => {
    const timer = notice ? setTimeout(() => update({ notice: "" }), NOTICE_MS) : undefined;
    return () => clearTimeout(timer);
  }, [notice, update]);
  return {
    ...panels,
    setRecall: (recall: Recall) => update({ recall }),
    setSearching: (searching: boolean) => update({ searching }),
    setReview,
    setTuning: (tuning: string) => update({ tuning }),
    setHighlight: (highlight: Highlight) => update({ highlight }),
    setCursor: (cursor: number) => update({ cursor }),
    dismiss: (dismissed: string) => update({ dismissed }),
    setSending: (sending: boolean) => update({ sending }),
    notify: (notice: string) => update({ notice }),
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
  const refs = { model: useRef(null), file: useRef(null), input: useRef(null) };
  const key = desk.snapshot().selected;
  const panels = usePanels(key);
  const entry = store.drafts[key] ?? EMPTY_DRAFT;
  const edit: Edit = (change, at = key) => store.edit(at, change);
  const settings = launch(desk, project, store);
  const choices = useSuggestions(
    desk,
    entry.text,
    panels.cursor ?? entry.text.length,
    settings.cwd,
    offerOf(desk),
  );
  const rows = panels.dismissed === entry.text ? [] : choices;
  const held = panels.highlight.text === entry.text ? panels.highlight.index : 0;
  return {
    ...panels,
    ...settings,
    desk,
    project,
    store,
    key,
    entry,
    edit,
    rows,
    refs,
    active: Math.max(0, Math.min(held, rows.length - 1)),
    setText: (text, cursor) => {
      panels.setCursor(cursor ?? text.length);
      edit((current) => syncAttachments(current, text));
    },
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

function draftContents(entry: SavedDraft) {
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const { start, end, kind } of attachmentRanges(entry)) {
    parts.push(entry.text.slice(cursor, start));
    parts.push(
      <mark key={start} data-kind={kind}>
        {entry.text.slice(start, end)}
      </mark>,
    );
    cursor = end;
  }
  parts.push(entry.text.slice(cursor));
  return parts;
}

function Input({ c }: { c: Composer }) {
  const { entry, refs, rows, active } = c;
  const mirror = useRef<HTMLDivElement>(null);
  return (
    <div className="entry">
      <div className="draft-mirror" ref={mirror} aria-hidden="true">
        {draftContents(entry)}
      </div>
      <textarea
        ref={refs.input}
        rows={1}
        placeholder={placeholder(c)}
        aria-label="message"
        aria-activedescendant={rows.length ? `${SUGGESTIONS_ID}-${active}` : undefined}
        aria-controls={rows.length ? SUGGESTIONS_ID : undefined}
        spellCheck={!isCommand(entry.text)}
        value={entry.text}
        onScroll={(event) => {
          if (mirror.current) {
            mirror.current.scrollTop = event.currentTarget.scrollTop;
          }
        }}
        onChange={(event) => {
          typeText(c, event.target);
          c.setRecall(NO_RECALL);
          c.setReview(null);
        }}
        onSelect={(event) => c.setCursor(event.currentTarget.selectionStart)}
        onPaste={(event) => paste(c, event)}
        onKeyDown={(event) => keyDown(c, event)}
      />
    </div>
  );
}

function Picker({ c }: { c: Composer }) {
  const { remote } = c.desk.snapshot();
  return (
    <label className="tool" title={remote ? "files need a local host" : "attach image or file"}>
      <Icon name="image" size={17} />
      <input
        ref={c.refs.file}
        type="file"
        multiple
        aria-label="attach image or file"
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
        title={sendTitle(c)}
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
      <Input c={c} />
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
  if (!entry.attachments.length && !marked.length && !notice) {
    return null;
  }
  return (
    <div className="tray-line">
      {marked.length > 0 && <Recipients key={c.key} desk={c.desk} />}
      {entry.attachments.length > 0 && (
        <Attachments
          items={entry.attachments}
          onRemove={(item) => c.edit((current) => removeAttachment(current, item))}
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
    focusComposer({ force: true });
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
            pickSuggestion(c, row);
            focusComposer({ force: true });
          }}
        />
      )}
      {c.searching && <RecallPanel c={c} />}
      {review && (
        <Review
          pending={review.pending}
          onKeep={() => c.setReview(null)}
          onRestore={() => {
            c.edit(() => review.original);
            c.setReview(null);
          }}
        />
      )}
      <FollowupTray c={c} />
      <KeptDrafts c={c} />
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

interface PromptProps {
  c: Composer;
  loading: boolean;
}

function Prompt({ c, loading }: PromptProps) {
  const session = c.desk.snapshot().detail?.session;
  const path = session?.cwd ?? c.cwd;
  const git = useGit(c, loading ? "" : path, running(c));
  const { zone, dragging } = useDrop(c);
  useEffect(() => {
    if (!loading) {
      focusComposer();
    }
  }, [loading]);
  return (
    <footer
      ref={zone}
      style={loading ? { display: "none" } : undefined}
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

function useReviewReturn(desk: Workspace) {
  const { selected, review, pulls } = desk.snapshot();
  const previous = useRef({ review: review ?? pulls, selected });
  useLayoutEffect(() => {
    if (previous.current.review && !review && !pulls && previous.current.selected === selected) {
      focusComposer({ force: true, selected });
    }
    previous.current = { review: review ?? pulls, selected };
  }, [review, pulls, selected]);
}

function reviewPanel(desk: Workspace, append: (text: string, clear: () => void) => void) {
  const { review, pulls, host } = desk.snapshot();
  if (pulls && host?.capabilities.includes("github")) {
    return <PullRequests desk={desk} address={pulls.address} append={append} />;
  }
  if (review && host?.capabilities.includes("review")) {
    return <ReviewView key={review.id} target={review} desk={desk} append={append} />;
  }
  return null;
}

/** The thread with its composer: launch choices or the session's settings above, the prompt below. */
export function SessionPane({ desk, children, ...project }: PaneProps) {
  const store = useStore(desk);
  const c = useComposer(desk, project, store);
  useAction((id) => action(c, id));
  const { selected, detail } = desk.snapshot();
  const loading = Boolean(selected && !detail);
  const append = (text: string, clear: () => void) => appendReview(store, desk, text, clear);
  useReviewReturn(desk);
  return (
    <div className="session-area">
      <ReviewWorkers>{reviewPanel(desk, append)}</ReviewWorkers>
      <div className="session-column">
        {!loading && <Header c={c} />}
        <div className={selected ? "thread" : "home"}>{children}</div>
        {!loading && <Tray c={c} />}
        <Prompt c={c} loading={loading} />
      </div>
    </div>
  );
}
