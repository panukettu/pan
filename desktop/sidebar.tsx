import {
  memo,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { useAction } from "./actions.ts";
import type { Run } from "./controls.ts";
import type { Workspace } from "./desk.ts";
import { Icon } from "./icons.tsx";
import { hint, type Bindings } from "./keys.ts";
import { Ask, Menu, Toast, type AskSpec, type MenuSpec } from "./sidebar-dialogs.tsx";
import { List, Marks } from "./sidebar-list.tsx";
import {
  ancestors,
  listing,
  readShelf,
  sectioned,
  visibleGroups,
  writeShelf,
  type ListView,
  type Shelf,
} from "./sidebar-model.ts";
import { actions, folderKey, type Ctx, type Derived, type Snap } from "./sidebar-ops.ts";

interface SidebarProps extends Snap {
  run: Run;
  bindings: Bindings;
  theme: string;
  desk: Workspace;
  onSelect: (id: string) => void;
}

function useNow() {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

function useShelf(remote: string) {
  const [shelf, setShelf] = useState(() => readShelf(remote));
  const ref = useRef(shelf);
  const update = useCallback(
    (change: (shelf: Shelf) => Shelf) => {
      ref.current = change(ref.current);
      writeShelf(remote, ref.current);
      setShelf(ref.current);
    },
    [remote],
  );
  const latest = useCallback(() => ref.current, []);
  return { shelf, update, latest };
}

function useOpen() {
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const toggle = useCallback((id: string, force?: boolean) => {
    setOpen((prev) => {
      const want = force ?? !prev.has(id);
      if (want === prev.has(id)) {
        return prev;
      }
      const next = new Set(prev);
      next[want ? "add" : "delete"](id);
      return next;
    });
  }, []);
  const reveal = useCallback((ids: string[]) => {
    setOpen((prev) => (ids.every((id) => prev.has(id)) ? prev : new Set([...prev, ...ids])));
  }, []);
  return { open, toggle, reveal };
}

function useUi(saved: string) {
  const [view, setView] = useState<ListView>("sessions");
  const [filter, setFilter] = useState(saved);
  const [ask, setAsk] = useState<AskSpec | null>(null);
  const [menu, setMenu] = useState<MenuSpec | null>(null);
  const [notice, setNotice] = useState("");
  const handleAskClose = useCallback(() => setAsk(null), []);
  const handleMenuClose = useCallback(() => setMenu(null), []);
  const handleNoticeDone = useCallback(() => setNotice(""), []);
  return {
    view,
    setView,
    filter,
    setFilter,
    ask,
    setAsk,
    menu,
    setMenu,
    notice,
    notify: setNotice,
    handleAskClose,
    handleMenuClose,
    handleNoticeDone,
  };
}

interface DeriveSpec {
  snap: Snap;
  shelf: Shelf;
  view: ListView;
  filter: string;
  open: Set<string>;
  now: number;
}

function derive({ snap, shelf, view, filter, open, now }: DeriveSpec): Derived {
  const { sessions } = snap;
  const list = listing({ sessions, view, filter, shelf, open, now });
  const sections = sectioned(list.rows, now);
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const groups = view === "groups" ? visibleGroups(snap.groups, sessions, filter, now) : [];
  const rows = [
    ...list.categories.flatMap((c) => (open.has(folderKey(c.name)) ? c.rows : [])),
    ...sections.flatMap((s) => s.rows),
  ].map((r) => r.session.id);
  const grouped = groups.flatMap((g) =>
    g.sessionIds.filter((id) => byId.get(id)?.archived === false),
  );
  const order = view === "groups" ? [...new Set(grouped)] : rows;
  const waiting = new Set(snap.pending.map((p) => p.sessionId));
  return { list, sections, groups, order, waiting, byId };
}

/** On a new selection: show its view, open its ancestors and category, and scroll to it. */
function useFollow(ctx: Ctx) {
  const follow = useEffectEvent((selected: string) => {
    const session = ctx.derived.byId.get(selected);
    if (!session) {
      return;
    }
    if (session.archived !== (ctx.view === "archived")) {
      ctx.setView(session.archived ? "archived" : "sessions");
    }
    const up = ancestors(ctx.snap.sessions, selected);
    const name = ctx.shelf.categories[up.at(-1) ?? selected];
    if (session.orchestrator) {
      up.push(selected);
    }
    ctx.reveal(name ? [...up, folderKey(name)] : up);
    requestAnimationFrame(() =>
      document
        .querySelector(`aside .row[data-id="${CSS.escape(selected)}"]`)
        ?.scrollIntoView({ block: "nearest" }),
    );
  });
  const { selected } = ctx.snap;
  useEffect(() => follow(selected), [selected]);
}

function useArchiveMarks({ desk, derived, snap, view }: Ctx) {
  useLayoutEffect(() => {
    const marked = snap.marked.filter(
      (id) => derived.byId.get(id)?.archived === (view === "archived"),
    );
    if (marked.length !== snap.marked.length) {
      desk.mark(marked);
    }
  }, [desk, derived.byId, snap.marked, view]);
}

function useSidebar(snap: SidebarProps): Ctx {
  const { desk, onSelect, bindings } = snap;
  const now = useNow();
  const { shelf, update, latest } = useShelf(snap.remote);
  const ui = useUi(shelf.filter);
  const { open, toggle, reveal } = useOpen();
  const { view, filter } = ui;
  const derived = useMemo(
    () => derive({ snap, shelf, view, filter, open, now }),
    [snap, shelf, view, filter, open, now],
  );
  const ctx: Ctx = {
    ...ui,
    desk,
    snap,
    shelf,
    latest,
    update,
    open,
    toggle,
    reveal,
    derived,
    onSelect,
    bindings,
    now,
  };
  useArchiveMarks(ctx);
  useFollow(ctx);
  useAction((id, args) => actions(ctx)[id]?.(args));
  return ctx;
}

function Brand({ run, bindings }: Pick<SidebarProps, "run" | "bindings">) {
  return (
    <header className="brand">
      <button
        className="new"
        type="button"
        aria-label="new session"
        title={hint(bindings["session.new"])}
        onClick={() => run("session.new")}
      >
        <Icon name="plus" size={16} />
        new
      </button>
      <b>
        <img src="pan.png" alt="" draggable={false} />
        pan
      </b>
    </header>
  );
}

interface CtxProps {
  ctx: Ctx;
}

function DefaultChip({ ctx }: CtxProps) {
  const saved = ctx.shelf.filter;
  const { filter } = ctx;
  if (filter && filter !== saved) {
    return (
      <button
        type="button"
        className="chip"
        aria-label="save as default"
        title="start with this filter"
        onClick={() => ctx.update((shelf) => ({ ...shelf, filter }))}
      >
        save
      </button>
    );
  }
  if (!saved || filter !== saved) {
    return null;
  }
  return (
    <button
      type="button"
      className="chip on"
      aria-label="clear default"
      title="the list starts with this filter · clear it"
      onClick={() => ctx.update((shelf) => ({ ...shelf, filter: "" }))}
    >
      default ×
    </button>
  );
}

function Filter({ ctx, run }: CtxProps & Pick<SidebarProps, "run">) {
  return (
    <div className="filter">
      <label className="search" title='filter · profile · 2d · "phrase" · 10 newest'>
        <Icon name="search" size={16} />
        <input
          aria-label="search sessions"
          type="search"
          placeholder="filter sessions"
          spellCheck={false}
          value={ctx.filter}
          onChange={(event) => ctx.setFilter(event.target.value)}
        />
      </label>
      <DefaultChip ctx={ctx} />
      <button
        type="button"
        aria-label="refresh sessions"
        title="refresh sessions"
        onClick={() => run("session.refresh")}
      >
        <Icon name="refresh" size={16} />
      </button>
    </div>
  );
}

const views: ListView[] = ["sessions", "groups", "archived"];

function counts({ view, derived }: Ctx, tab: ListView) {
  if (tab === "groups") {
    return view === "groups" ? `${derived.groups.length} groups` : "session groups";
  }
  return view === tab
    ? `${derived.list.total} ${tab === "archived" ? "archived" : "sessions"}`
    : "";
}

/** Only while filtering: how many of the view's sessions it shows. */
function Shown({ ctx }: CtxProps) {
  const text = ctx.filter.trim();
  if (!text || ctx.view === "groups") {
    return null;
  }
  const { shown, total } = ctx.derived.list;
  return (
    <p className="shown trim" title={text}>
      {`${shown}/${total} · ${text}`}
    </p>
  );
}

function FolderGlyph() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      aria-hidden="true"
    >
      <path d="M3 6h7l2 2h9v11H3zM3 12h18" />
    </svg>
  );
}

function Views({ ctx }: CtxProps) {
  const { categorized } = ctx.shelf;
  return (
    <div className="views">
      {views.map((view) => (
        <button
          key={view}
          type="button"
          aria-pressed={ctx.view === view}
          title={counts(ctx, view)}
          onClick={() => ctx.setView(view)}
        >
          {view}
        </button>
      ))}
      <button
        type="button"
        className="fold-view"
        aria-label="categories"
        title={`${categorized ? "hide" : "show"} categories`}
        aria-pressed={categorized}
        disabled={ctx.view !== "sessions"}
        onClick={() => ctx.update((shelf) => ({ ...shelf, categorized: !categorized }))}
      >
        <FolderGlyph />
      </button>
    </div>
  );
}

function Utilities({ run, bindings, theme }: Pick<SidebarProps, "run" | "bindings" | "theme">) {
  return (
    <footer className="utilities">
      <button
        className="theme"
        type="button"
        aria-label="choose theme"
        onClick={() => run("settings.theme")}
      >
        <span className="swatch" />
        {theme}
      </button>
      <button
        type="button"
        aria-label="command palette"
        title={`command palette ${hint(bindings["palette.commands"])}`}
        onClick={() => run("palette.commands")}
      >
        <Icon name="commands" />
      </button>
      <button
        type="button"
        aria-label="settings"
        title={`settings ${hint(bindings["settings.open"])}`}
        onClick={() => run("settings.open")}
      >
        <Icon name="settings" />
      </button>
    </footer>
  );
}

function Overlays({ ctx }: CtxProps) {
  return (
    <>
      {ctx.ask && <Ask spec={ctx.ask} onClose={ctx.handleAskClose} />}
      {ctx.menu && <Menu spec={ctx.menu} onClose={ctx.handleMenuClose} />}
      <Toast text={ctx.notice} onDone={ctx.handleNoticeDone} />
    </>
  );
}

function SidebarPanel(props: SidebarProps) {
  const ctx = useSidebar(props);
  const { run, bindings, theme } = props;
  return (
    <aside>
      <Brand run={run} bindings={bindings} />
      <Filter ctx={ctx} run={run} />
      <Views ctx={ctx} />
      <Shown ctx={ctx} />
      <Marks ctx={ctx} />
      <List ctx={ctx} />
      <Utilities run={run} theme={theme} bindings={bindings} />
      <Overlays ctx={ctx} />
    </aside>
  );
}

export const Sidebar = memo(SidebarPanel);
