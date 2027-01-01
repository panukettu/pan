import {
  memo,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useState,
  useRef,
} from "react";

import { shortcutLabel } from "../src/shared/format.ts";
import { useAction } from "./actions.ts";
import type { Run } from "./controls.ts";
import { pullKey, type Workspace } from "./desk.ts";
import { isCategoryFocused } from "./focus.ts";
import { pullAddress } from "./github.ts";
import { IconButton, Icon } from "./icons.tsx";
import type { Bindings } from "./keys.ts";
import { PullDots } from "./pull-dots.tsx";
import { usePullActivity } from "./pull-news.ts";
import { Ask, Menu, Toast, type AskSpec, type MenuSpec } from "./sidebar-dialogs.tsx";
import { List, Marks, ReviewDot } from "./sidebar-list.tsx";
import {
  ancestors,
  filtered,
  listing,
  sectioned,
  visibleGroups,
  type ListView,
  type Shelf,
} from "./sidebar-model.ts";
import {
  actions,
  openPull,
  matchesPull,
  folderKey,
  type Ctx,
  type Derived,
  type Snap,
} from "./sidebar-ops.ts";

interface SidebarProps extends Snap, Pick<Ctx, "onSelect" | "showSidebar"> {
  overlay: boolean;
  run: Run;
  bindings: Bindings;
  desk: Workspace;
}

function useNow() {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  return now;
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
  const [query, setQuery] = useState(saved);
  const [pullQuery, setPullQuery] = useState("");
  const [editing, setEditing] = useState<Ctx["editing"]>(null);
  const [ask, setAsk] = useState<AskSpec | null>(null);
  const [menu, setMenu] = useState<MenuSpec | null>(null);
  const [notice, setNotice] = useState("");
  const handleAskClose = useCallback(() => setAsk(null), []);
  const handleMenuClose = useCallback(() => setMenu(null), []);
  const handleNoticeDone = useCallback(() => setNotice(""), []);
  return {
    view,
    setView,
    query,
    pullQuery,
    setPullQuery,
    filter: query.trim() || saved,
    setFilter: setQuery,
    editing,
    setEditing,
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

interface DeriveSpec extends Pick<Snap, "sessions" | "groups" | "pending"> {
  shelf: Shelf;
  view: ListView;
  filter: string;
  open: Set<string>;
  now: number;
}

function editingView(ui: ReturnType<typeof useUi>, sessions: Snap["sessions"], now: number) {
  const { editing, filter, view } = ui;
  if (!editing || !("id" in editing) || !filter) {
    return { view, filter };
  }
  const shown = filtered(sessions, view, filter, now).some((row) => row.id === editing.id);
  return { view, filter: shown ? filter : "" };
}

function derive(spec: DeriveSpec): Derived {
  const { sessions, shelf, view, filter, open, now } = spec;
  const list = listing({ sessions, view, filter, shelf, open, now });
  const sections = sectioned(list.rows, now);
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const groups = view === "groups" ? visibleGroups(spec.groups, sessions, filter, now) : [];
  const rows = [
    ...list.categories.flatMap((c) => (open.has(folderKey(c.name)) ? c.rows : [])),
    ...sections.flatMap((s) => s.rows),
  ];
  const grouped = groups.flatMap((g) =>
    g.sessionIds.filter((id) => byId.get(id)?.archived === false),
  );
  const order = view === "groups" ? [...new Set(grouped)] : rows.map((r) => r.session.id);
  const waiting = new Set(spec.pending.map((p) => p.sessionId));
  return { list, sections, groups, rows, order, waiting, byId };
}

function useCurrentPull({ pulls }: Snap) {
  const { accounts } = usePullActivity();
  const login = pulls?.alertLogin ?? accounts.active?.login;
  return pulls?.address && login ? pullKey({ ...pulls.address, login }) : undefined;
}

function followPull(ctx: Ctx) {
  ctx.setView("pulls");
  if (!ctx.currentPull || !ctx.pullQuery) {
    return;
  }
  const item = ctx.snap.openedPulls.find((row) => pullKey(row.pr) === ctx.currentPull);
  if (!item || !matchesPull(item, ctx.pullQuery)) {
    ctx.setPullQuery("");
  }
}

function followSession(ctx: Ctx, selected: string, view: ListView) {
  if (view !== ctx.view) {
    ctx.setView(view);
  }
  const session = ctx.derived.byId.get(selected);
  if (!session) {
    return undefined;
  }
  if (session.archived !== (view === "archived")) {
    ctx.setView(session.archived ? "archived" : "sessions");
  }
  const up = ancestors(ctx.snap.sessions, selected);
  const name = ctx.shelf.categories[up.at(-1) ?? selected];
  ctx.reveal(name ? [...up, folderKey(name)] : up);
  const frame = requestAnimationFrame(() => {
    if (!isCategoryFocused()) {
      document
        .querySelector(`aside .row[data-id="${CSS.escape(selected)}"]`)
        ?.scrollIntoView({ block: "nearest" });
    }
  });
  return () => cancelAnimationFrame(frame);
}
/** On a new selection: show its view, open its ancestors and category, and scroll to it. */
function useFollow(ctx: Ctx) {
  const previous = useRef<ListView>("sessions");
  const { selected, pulls } = ctx.snap;
  const last = useRef(selected);
  useLayoutEffect(() => {
    if (ctx.view !== "pulls") {
      previous.current = ctx.view;
    }
  }, [ctx.view]);
  const reselect = useEffectEvent((id: string) => {
    if (id !== selected || ctx.view !== "pulls" || ctx.desk.snapshot().pulls) {
      return;
    }
    followSession(ctx, id, previous.current);
  });
  useLayoutEffect(() => ctx.desk.onSelect(reselect), [ctx.desk]);
  const follow = useEffectEvent(() => {
    const changed = last.current !== selected;
    last.current = selected;
    if (pulls) {
      followPull(ctx);
      return undefined;
    }
    if (changed) {
      return followSession(ctx, selected, previous.current);
    }
    ctx.setView(previous.current);
    return undefined;
  });
  useLayoutEffect(() => follow(), [selected, pulls]);
}

function useArchiveMarks({ desk, derived, snap, view }: Ctx) {
  useLayoutEffect(() => {
    const marked = snap.marked.filter(
      (id) => view !== "pulls" && derived.byId.get(id)?.archived === (view === "archived"),
    );
    if (marked.length !== snap.marked.length) {
      desk.mark(marked);
    }
  }, [desk, derived.byId, snap.marked, view]);
}

function useSidebar(snap: SidebarProps): Ctx {
  const { desk, onSelect, bindings, sessions, groups, pending } = snap;
  const now = useNow();
  const { shelf } = snap;
  const ui = useUi(shelf.filter.trim());
  const { open, toggle, reveal } = useOpen();
  const { view, filter } = editingView(ui, sessions, now);
  const derived = useMemo(
    () => derive({ sessions, groups, pending, shelf, view, filter, open, now }),
    [sessions, groups, pending, shelf, view, filter, open, now],
  );
  const ctx: Ctx = {
    ...ui,
    currentPull: useCurrentPull(snap),
    overlay: snap.overlay,
    hideSidebar: () => snap.run("view.toggleSidebar"),
    filter,
    desk,
    snap,
    shelf,
    latest: desk.latestShelf,
    update: desk.updateShelf,
    open,
    toggle,
    reveal,
    derived,
    onSelect,
    showSidebar: snap.showSidebar,
    bindings,
    now,
  };
  useArchiveMarks(ctx);
  useFollow(ctx);
  useAction((id, args) => actions(ctx)[id]?.(args));
  return ctx;
}

function Launch({ run, bindings }: Pick<SidebarProps, "run" | "bindings">) {
  return (
    <header className="launch">
      <b className="brand">
        <img src="pan.png" alt="" draggable={false} />
        pan
      </b>
      <button
        className="new"
        type="button"
        aria-label="new session"
        title={shortcutLabel(bindings["session.new"])}
        onClick={() => run("session.new")}
      >
        <Icon name="plus" size={14} />
        new
      </button>
      <button
        type="button"
        title={shortcutLabel(bindings["flow.chestrator"])}
        onClick={() => run("flow.chestrator")}
      >
        <Icon name="plus" size={14} />
        panchestrate
      </button>
    </header>
  );
}

interface CtxProps {
  ctx: Ctx;
}

function DefaultChip({ ctx }: CtxProps) {
  const saved = ctx.shelf.filter.trim();
  const { filter } = ctx;
  if (filter && filter !== saved) {
    return (
      <button
        type="button"
        className="chip"
        aria-label="save as default"
        title="save as default"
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
      title="clear default"
      onClick={() => {
        ctx.update((shelf) => ({ ...shelf, filter: "" }));
        ctx.setFilter("");
      }}
    >
      default ×
    </button>
  );
}

function Filter({ ctx }: CtxProps) {
  const pulls = ctx.view === "pulls";
  const submit = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (!pulls || event.key !== "Enter" || event.nativeEvent.isComposing) {
      return;
    }
    const address = pullAddress(ctx.pullQuery.trim());
    if (address) {
      event.preventDefault();
      ctx.setPullQuery("");
      openPull(ctx, address);
    }
  };
  return (
    <label
      className="search"
      title={pulls ? "filter or open PR by URL" : 'filter · profile · 2d · "phrase" · 10 newest'}
    >
      <Icon name="search" size={16} />
      <input
        aria-label={pulls ? "search pull requests" : "search sessions"}
        type="search"
        placeholder={pulls ? "filter PRs" : "filter sessions"}
        spellCheck={false}
        value={pulls ? ctx.pullQuery : ctx.query}
        onKeyDown={submit}
        onChange={(event) => (pulls ? ctx.setPullQuery : ctx.setFilter)(event.target.value)}
      />
    </label>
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

function Shown({ ctx }: CtxProps) {
  const text = ctx.filter;
  const { shown, total } = ctx.derived.list;
  const count = ctx.view === "groups" ? ctx.derived.groups.length : `${shown}/${total}`;
  return (
    <p className="shown trim" title={text}>
      {`${count} · ${text}`}
    </p>
  );
}

type ViewProps = CtxProps & Pick<SidebarProps, "run">;

function ViewTools({ ctx, run }: ViewProps) {
  if (ctx.view === "pulls") {
    return (
      <div className="view-tools">
        <IconButton icon="search" label="find pull requests" onClick={() => openPull(ctx)} />
      </div>
    );
  }
  const { categorized } = ctx.shelf;
  return (
    <div className="view-tools">
      <button
        type="button"
        aria-label="categories"
        title={`${categorized ? "hide" : "show"} categories`}
        aria-pressed={categorized}
        disabled={ctx.view !== "sessions"}
        onClick={() => ctx.update((shelf) => ({ ...shelf, categorized: !categorized }))}
      >
        <Icon name="categories" size={16} />
      </button>
      <button
        type="button"
        aria-label="refresh sessions"
        title={`refresh sessions ${shortcutLabel(ctx.bindings["session.refresh"])}`}
        onClick={() => run("session.refresh")}
      >
        <Icon name="refresh" size={16} />
      </button>
    </div>
  );
}

function PullTab({ ctx }: CtxProps) {
  if (!ctx.snap.host?.capabilities.includes("github")) {
    return null;
  }
  return (
    <IconButton
      icon="pulls"
      label="opened pull requests"
      aria-pressed={ctx.view === "pulls"}
      onClick={() => {
        ctx.setView("pulls");
        if (!ctx.snap.openedPulls.length && !ctx.snap.pulls?.address) {
          openPull(ctx);
        }
      }}
    >
      <PullDots />
    </IconButton>
  );
}

function Views({ ctx, run }: ViewProps) {
  return (
    <div className="views">
      {views.map((view) => (
        <button
          key={view}
          type="button"
          aria-pressed={ctx.view === view}
          aria-label={view}
          title={counts(ctx, view) || view}
          onClick={() => ctx.setView(view)}
        >
          {view === "archived" ? (
            <>
              <Icon name="archive" size={15} />
              <span>archived</span>
            </>
          ) : (
            view
          )}
          {view === "sessions" && <ReviewDot ctx={ctx} />}
        </button>
      ))}
      <PullTab ctx={ctx} />
      <ViewTools ctx={ctx} run={run} />
    </div>
  );
}

function Utilities({ run, bindings, ctx }: CtxProps & Pick<SidebarProps, "run" | "bindings">) {
  return (
    <footer className="utilities">
      <Filter ctx={ctx} />
      <button
        type="button"
        aria-label="command palette"
        title={`command palette ${shortcutLabel(bindings["palette.commands"])}`}
        onClick={() => run("palette.commands")}
      >
        <Icon name="commands" />
      </button>
      <button
        type="button"
        aria-label="settings"
        title={`settings ${shortcutLabel(bindings["settings.open"])}`}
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
  if (ctx.view === "pulls" && !props.host?.capabilities.includes("github")) {
    ctx.setView("sessions");
  }
  const { run, bindings } = props;
  return (
    <aside>
      <Launch run={run} bindings={bindings} />
      <Views ctx={ctx} run={run} />
      <List ctx={ctx} />
      {ctx.view !== "pulls" && <Marks ctx={ctx} />}
      {ctx.view !== "pulls" && ctx.filter && (
        <div className="filter">
          <Shown ctx={ctx} />
          <DefaultChip ctx={ctx} />
        </div>
      )}
      <Utilities run={run} ctx={ctx} bindings={bindings} />
      <Overlays ctx={ctx} />
    </aside>
  );
}

export const Sidebar = memo(SidebarPanel);
