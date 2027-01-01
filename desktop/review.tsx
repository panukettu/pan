import type { CodeView } from "@pierre/diffs";
import type { CodeViewHandle } from "@pierre/diffs/react";
import { useCallback, useContext, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

import type { LineAnchor, Review } from "../src/types.ts";
import { useAction } from "./actions.ts";
import type { ReviewEntry } from "./composer-types.ts";
import { pullKey, type PullPlace, type Workspace, type ReviewTarget } from "./desk.ts";
import { reviewInFront } from "./focus.ts";
import { IconButton, Icon } from "./icons.tsx";
import type { Command } from "./keys.ts";
import { LineAction } from "./pull-file.tsx";
import { Thread } from "./pull-post.tsx";
import { TouchContext } from "./pull-session.ts";
import { MixedFiles } from "./pull-since-picker.tsx";
import { Note } from "./review-comments.tsx";
import { code, useReview, sideOf } from "./review-data.ts";
import { ReviewDiff } from "./review-diff.tsx";
import { selection, useComments } from "./review-notes.ts";
import { ReviewSettings } from "./review-settings.tsx";
import { SourcePicker } from "./review-source.tsx";
import { PullTree, ReviewTree } from "./review-tree.tsx";

interface Props {
  desk: Workspace;
  target: ReviewTarget;
  place?: PullPlace;
  tools?: HTMLDivElement | null;
  initialPath?: string;
  append: (text: string, clear: () => void) => void;
}

function useChoice(name: string, initial = false) {
  const key = `review.${name}`;
  const [enabled, setEnabled] = useState(
    () => (localStorage.getItem(key) ?? String(initial)) === "true",
  );
  const toggle = () => {
    localStorage.setItem(key, String(!enabled));
    setEnabled(!enabled);
  };
  return { enabled, toggle };
}

function useDrawer(compact: boolean) {
  const [drawer, setDrawer] = useState(false);
  useLayoutEffect(() => {
    if (!drawer || !compact) {
      return undefined;
    }
    const escape = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        !event.defaultPrevented &&
        !event.isComposing &&
        reviewInFront()
      ) {
        event.preventDefault();
        event.stopPropagation();
        setDrawer(false);
        document.querySelector<HTMLElement>('.review-view [aria-label="file tree"]')?.focus();
      }
    };
    const away = (event: PointerEvent) => {
      if (
        event.target instanceof Element &&
        !event.target.closest('.review-tree,[aria-label="file tree"]')
      ) {
        setDrawer(false);
      }
    };
    document.addEventListener("keydown", escape);
    document.addEventListener("pointerdown", away, true);
    return () => {
      document.removeEventListener("keydown", escape);
      document.removeEventListener("pointerdown", away, true);
    };
  }, [drawer, compact]);
  return { drawer, setDrawer };
}

export type ReviewLayout = ReturnType<typeof useLayout>;
function useLayout() {
  const container = useRef<HTMLElement>(null);
  const [width, setWidth] = useState(0);
  const { drawer, setDrawer } = useDrawer(width < 940);
  const tree = useChoice("tree", true);
  const thread = useChoice("thread");
  const split = useChoice("split");
  const ignore = useChoice("whitespace");
  const wrap = useChoice("wrap");
  useLayoutEffect(() => {
    const el = container.current;
    if (!el) {
      return undefined;
    }
    const observer = new ResizeObserver(() => setWidth(el.clientWidth));
    observer.observe(el);
    setWidth(el.clientWidth);
    return () => observer.disconnect();
  }, []);
  const narrow = width < 760;
  const compact = width < 940;

  return {
    container,
    thread,
    ignore,
    wrap,
    narrow,
    showTree: compact ? drawer : tree.enabled,
    open: setDrawer,
    toggleTree: compact ? () => setDrawer(!drawer) : tree.toggle,
    split: split.enabled && !narrow,
    toggleSplit: split.toggle,
  };
}

function scrollToItem(
  viewer: CodeViewHandle<string, undefined> | null,
  id: string,
  note?: LineAnchor,
) {
  if (note) {
    viewer?.scrollTo({
      type: "line",
      id,
      side: sideOf(note),
      lineNumber: note.line,
      align: "center",
      behavior: "instant",
    });
  } else {
    viewer?.scrollTo({ type: "item", id, align: "start", behavior: "instant" });
  }
}

interface Destination {
  id: string;
  note?: LineAnchor;
}

function useDestination(
  { review, changes, pending }: ReturnType<typeof useReview>,
  initialPath: string,
) {
  const viewer = useRef<CodeViewHandle<string, undefined>>(null);
  const [destination, setDestination] = useState<Destination | undefined>(
    initialPath ? { id: initialPath } : undefined,
  );

  useLayoutEffect(() => {
    if (!destination || !changes.some((c) => c.file.path === destination.id)) {
      return undefined;
    }
    const frame = requestAnimationFrame(() => {
      const view = viewer.current?.getInstance();
      if (pending && view) {
        const rect = view.getScrollTargetRect({ type: "item", id: destination.id });
        if (!rect || rect.top + view.getHeight() > view.getScrollHeight()) {
          return;
        }
      }
      scrollToItem(viewer.current, destination.id, destination.note);
      setDestination(undefined);
    });
    return () => cancelAnimationFrame(frame);
  }, [changes, pending, destination]);
  const paths = review?.files.map((file) => file.path) ?? [];
  return { viewer, visit: setDestination, paths, destination };
}

function useCollapsed() {
  const [collapsed, setCollapsed] = useState(new Set<string>());
  const toggle = useCallback((id: string) => {
    setCollapsed((previous) => {
      const next = new Set(previous);
      if (!next.delete(id)) {
        next.add(id);
      }
      return next;
    });
  }, []);
  return { collapsed, toggle };
}

function visibleFile(
  view: CodeView<string>,
  changes: ReturnType<typeof useReview>["changes"],
  top: number,
) {
  let low = 0;
  let high = changes.length;
  while (low + 1 < high) {
    const mid = Math.floor((low + high) / 2);
    const change = changes[mid];
    const y = change && view.getTopForItem(change.file.path);
    if (y !== undefined && y <= top + 1) {
      low = mid;
    } else {
      high = mid;
    }
  }
  return changes[low]?.file.path;
}

function useNavigation(data: ReturnType<typeof useReview>, initialPath = "") {
  const { viewer, visit, paths, destination } = useDestination(data, initialPath);
  const [active, setActive] = useState(initialPath);
  const { collapsed, toggle } = useCollapsed();
  const [first = ""] = paths;
  const scroll = useCallback(
    (top: number, view: CodeView<string>) => {
      if (!destination && !view.isAtScrollAnchor({ type: "item", id: active, viewportOffset: 0 })) {
        setActive(visibleFile(view, data.changes, top) ?? first);
      }
    },
    [data.changes, active, destination, first],
  );
  const jump = useCallback(
    (id: string, note?: LineAnchor) => {
      if (collapsed.has(id)) {
        toggle(id);
      }
      setActive(id);
      visit({ id, note });
    },
    [collapsed, toggle, visit],
  );
  const move = (step: number) => {
    const index = Math.max(0, paths.indexOf(active));
    const next = paths[(index + step + paths.length) % paths.length];
    if (next) {
      jump(next);
    }
  };
  const find = () => viewer.current?.openSearch({ mode: "find", scope: "all" });
  const current = paths.includes(active) ? active : first;
  return { active: current, viewer, scroll, toggle, collapsed, jump, move, find };
}

function useScrollPlace(
  container: React.RefObject<HTMLElement | null>,
  pending: boolean,
  place?: PullPlace,
) {
  useLayoutEffect(() => {
    const code = container.current?.querySelector(".review-code");
    if (!place || pending || !code) {
      return undefined;
    }
    const frame = requestAnimationFrame(() => {
      if (place.diff && !code.scrollTop) {
        code.scrollTop = place.diff;
      }
    });
    return () => {
      cancelAnimationFrame(frame);
      place.diff = code.scrollTop;
    };
  }, [container, place, pending]);
}
function useDocument({ desk, target, initialPath, place }: Props) {
  const layout = useLayout();
  const data = useReview(desk, target, layout.ignore.enabled);
  const { remote, selected } = desk.snapshot();
  const source = data.review?.source ?? target.source;
  const key =
    source.kind === "pr"
      ? `review.notes.${JSON.stringify([remote, selected, pullKey(source.pr), "since" in source ? { since: source.since } : source.commit])}`
      : `review.notes.${JSON.stringify([remote, selected, source], Object.keys(source).toSorted())}`;
  const diffs = useMemo(
    () => new Map(data.changes.flatMap((c) => (c.diff ? [[c.file.path, c.diff] as const] : []))),
    [data.changes],
  );
  const notes = useComments(
    desk,
    key,
    target,
    diffs,
    !layout.ignore.enabled && !data.error,
    data.review,
  );
  const nav = useNavigation(data, initialPath);
  useScrollPlace(layout.container, data.pending, place);
  return { desk, target, layout, nav, notes, diffs, data };
}

function useCommentNavigation(
  notes: ReturnType<typeof useComments>,
  nav: ReturnType<typeof useNavigation>,
  split: boolean,
) {
  const [visited, setVisited] = useState<string>();
  const current = notes.current.find((note) => note.id === visited);
  const previous = useRef(split);
  useLayoutEffect(() => {
    if (previous.current !== split && current) {
      nav.jump(current.path, current);
    }
    previous.current = split;
  }, [split, current, nav]);
  const visit = (note: ReviewEntry) => {
    setVisited(note.id);
    nav.jump(note.path, note);
  };
  const move = (step: number) => {
    const index = notes.current.findIndex((n) => n.id === current?.id);
    const count = notes.current.length;
    const start = index === -1 && step < 0 ? 0 : index;
    const next = notes.current[(start + step + count) % count];
    if (next) {
      visit(next);
    }
  };
  return { visit, move };
}

function useRange({ data, layout }: ReturnType<typeof useDocument>) {
  const [range, setRange] = useState<LineAnchor | null>(null);
  const [snapshot, setSnapshot] = useState(data.review);
  const [ignore, setIgnore] = useState(layout.ignore.enabled);
  if (snapshot !== data.review || ignore !== layout.ignore.enabled || (range && data.busy)) {
    setSnapshot(data.review);
    setIgnore(layout.ignore.enabled);
    setRange(null);
  }
  const touch = useContext(TouchContext);
  const choose = useCallback(
    (value: Parameters<typeof selection>[0]) => {
      if (value) {
        touch?.();
      }
      setRange(selection(value));
    },
    [touch],
  );
  return { choose, range };
}

function usePane(props: Props) {
  const documentState = useDocument(props);
  const { desk, nav, notes, diffs } = documentState;
  const { range, choose } = useRange(documentState);
  const { visit, move } = useCommentNavigation(notes, nav, documentState.layout.split);
  const quote = range && code(diffs.get(range.path), range);
  const add = () => {
    if (!range || quote == null) {
      return;
    }
    const draft = notes.add(range, quote);
    visit(draft);
  };
  const compose = () => {
    if (!notes.ready) {
      return;
    }
    try {
      props.append(notes.compose(), notes.clear);
      desk.closeReview();
    } catch (error) {
      desk.report(error);
    }
  };
  return {
    ...documentState,
    tools: props.tools,
    range,
    choose,
    move,
    add,
    compose,
    quote: quote ?? undefined,
    canAdd: quote != null,
  };
}

type Pane = ReturnType<typeof usePane>;

function useCommands({ layout, nav, move, data, compose, add, target }: Pane) {
  useAction((id) => {
    const actions: Partial<Record<Command, () => void>> = {
      "review.find": nav.find,
      "review.nextFile": () => nav.move(1),
      "review.previousFile": () => nav.move(-1),
      "review.nextComment": () => move(1),
      "review.previousComment": () => move(-1),
      "review.tree": target.source.kind === "pr" ? undefined : layout.toggleTree,
      "review.split": layout.toggleSplit,
      "review.thread": layout.thread.toggle,
      "review.whitespace": layout.ignore.toggle,
      "review.wrap": layout.wrap.toggle,
      "review.comment": add,
      "review.compose": compose,
      "review.reload": data.reload,
    };
    actions[id]?.();
  });
}

interface StepsProps {
  kind: "file" | "comment";
  disabled: boolean;
  move: (step: number) => void;
}
function Steps({ kind, disabled, move }: StepsProps) {
  return (
    <>
      <IconButton
        label={`previous ${kind}`}
        disabled={disabled}
        icon="up"
        onClick={() => move(-1)}
      />
      <IconButton label={`next ${kind}`} disabled={disabled} icon="down" onClick={() => move(1)} />
    </>
  );
}

function SelectionActions({ quote, target, range, add, canAdd }: Pane) {
  if (!range) {
    return null;
  }
  const label = target.source.kind === "pr" ? "add local note" : "add comment";
  return (
    <>
      <IconButton
        className="review-add"
        label={label}
        icon="note"
        disabled={!canAdd}
        title={canAdd ? label : "select lines within one hunk"}
        onClick={add}
      />
      <LineAction range={range} quote={quote} />
    </>
  );
}

function commentCount(notes: Pane["notes"]) {
  return notes.current.length + notes.listed.length + (notes.detached?.length ?? 0);
}

function NoteActions(pane: Pane) {
  const { target, notes, move, compose } = pane;
  const count = commentCount(notes);
  const local = target.source.kind !== "pr";
  return (
    <>
      {!local && <SelectionActions {...pane} />}
      {count > 0 && (
        <>
          <span className="note-count" title="comments" aria-label={`comments · ${count}`}>
            <Icon name="conversation" size={16} />
            {count}
          </span>
          <Steps kind="comment" disabled={!notes.current.length} move={move} />
        </>
      )}
      {local && <SelectionActions {...pane} />}
      {notes.ready && (
        <IconButton
          label="add to composer"
          icon="send"
          className="review-compose"
          onClick={compose}
        >
          {local && <span>add to composer</span>}
        </IconButton>
      )}
      {!local && count > 0 && <hr aria-orientation="vertical" />}
    </>
  );
}

function Navigation(pane: Pane) {
  const { target, nav, layout } = pane;
  const local = target.source.kind !== "pr";
  return (
    <div className="review-actions">
      {!local && <NoteActions {...pane} />}
      {local && (
        <IconButton
          icon="sidebar"
          label="file tree"
          disabled={!nav.active}
          onClick={() => layout.toggleTree()}
          aria-pressed={Boolean(nav.active) && layout.showTree}
        />
      )}
      <Steps kind="file" disabled={!nav.active} move={nav.move} />
      <IconButton icon="search" label="find in review" onClick={() => nav.find()} />
      <ReviewSettings layout={layout} />
      {local && <NoteActions {...pane} />}
    </div>
  );
}

function Bar(pane: Pane) {
  if (pane.target.source.kind === "pr") {
    return (
      pane.tools &&
      createPortal(
        <div className="review-controls">
          <div className="review-top">{pane.data.pending && <span>loading…</span>}</div>
          <Navigation {...pane} />
        </div>,
        pane.tools,
      )
    );
  }
  return <LocalBar {...pane} />;
}

function LocalBar(pane: Pane) {
  const { desk, data, target } = pane;
  return (
    <div className="review-controls">
      <div className="review-top">
        <SourcePicker desk={desk} current={data.review?.source ?? target.source} />
        <IconButton
          icon="refresh"
          label="reload review"
          onClick={() => data.reload()}
          disabled={data.busy}
        />
        {data.stale && (
          <button type="button" className="review-stale" onClick={() => data.reload()}>
            changes updated · reload
          </button>
        )}
        {data.pending && <span>loading…</span>}
        <IconButton icon="close" label="close review" onClick={() => desk.closeReview()} />
      </div>
      <div className="review-tools">
        <Navigation {...pane} />
      </div>
    </div>
  );
}

function FileWarnings(review: Review) {
  return (
    <>
      {review.mixed?.length ? <MixedFiles {...review} /> : null}
      {review.unreadable.length > 0 && (
        <div className="review-unreadable" role="alert">
          {review.unreadable.map((path) => (
            <p key={path}>unreadable · {path}</p>
          ))}
        </div>
      )}
    </>
  );
}
function Status({ data, notes }: Pick<Pane, "data" | "notes">) {
  const { review, pending } = data;
  return (
    <>
      {data.error && <p role="alert">{data.error}</p>}
      {review && <FileWarnings {...review} />}
      {data.empty && !pending && !data.error && <p>no changes</p>}
      {!pending && <Listed notes={notes} />}
    </>
  );
}

function Listed({ notes }: Pick<Pane, "notes">) {
  return (
    (notes.listed.length > 0 || Boolean(notes.detached?.length)) && (
      <div className="review-listed">
        {notes.detached?.map((thread) => (
          <Thread key={thread.id + thread.resolved} thread={thread} />
        ))}
        {notes.listed.map((note) => (
          <div key={note.id}>
            <Note note={note} store={notes.store} outdated={notes.outdated.has(note.id)} listed />
          </div>
        ))}
      </div>
    )
  );
}

function FileTree({ data, nav, layout, target }: Pane) {
  const { review } = data;
  if (!review || !nav.active) {
    return null;
  }
  if (target.source.kind === "pr") {
    return <PullTree files={review.files} active={nav.active} jump={nav.jump} />;
  }
  const jump = (id: string) => {
    layout.open(false);
    nav.jump(id);
  };
  return layout.showTree && <ReviewTree files={review.files} active={nav.active} jump={jump} />;
}

function Content(pane: Pane) {
  const { data, nav, layout, notes, choose } = pane;
  const { review, changes } = data;
  return (
    <div className="review-body">
      <FileTree {...pane} />
      <div className="review-doc" tabIndex={-1}>
        <Status data={data} notes={notes} />
        {changes.length > 0 && (
          <ReviewDiff
            key={review?.version}
            {...nav}
            changes={changes}
            comments={notes}
            split={layout.split}
            wrap={layout.wrap.enabled}
            select={choose}
          />
        )}
      </div>
    </div>
  );
}

export function ReviewView(props: Props) {
  const pane = usePane(props);
  useCommands(pane);
  return (
    <section
      aria-label="review"
      ref={pane.layout.container}
      className="review-view"
      data-thread={pane.layout.thread.enabled}
    >
      <Bar {...pane} />
      <Content {...pane} />
    </section>
  );
}
