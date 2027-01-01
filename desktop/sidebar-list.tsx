import {
  createContext,
  memo,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
  type SyntheticEvent,
} from "react";

import type { Group, SessionInfo } from "../src/client/client.ts";
import { ago, shortcutLabel, tildify } from "../src/shared/format.ts";
import { pullKey, type OpenPull, title } from "./desk.ts";
import { focusCategory } from "./focus.ts";
import { pullName } from "./github.ts";
import { Icon, Mark } from "./icons.tsx";
import { PullDots, PullStatus } from "./pull-dots.tsx";
import { usePullLayout } from "./pull-layout.ts";
import type { MenuItem } from "./sidebar-dialogs.tsx";
import {
  categoryNames,
  isRoot,
  percent,
  tint,
  tints,
  type CategoryBlock,
  type TreeRow,
} from "./sidebar-model.ts";
import {
  archive,
  openPull,
  matchesPull,
  modified,
  moveListFocus,
  askCategory,
  rename,
  startRename,
  type RenameTarget,
  copyId,
  curate,
  file,
  folderKey,
  message,
  setTint,
  targetsOf,
  toggleMarks,
  type Ctx,
} from "./sidebar-ops.ts";

interface CtxProps {
  ctx: Ctx;
}

/** The newest ctx, for handlers of rows that memo kept from re-rendering. */
const Live = createContext<RefObject<Ctx> | null>(null);

function useLive(ctx: Ctx) {
  const live = useContext(Live);
  return () => live?.current ?? ctx;
}

interface RowProps extends CtxProps {
  row: TreeRow;
  live: () => Ctx;
}

type Indicator = "waiting" | "running" | "error" | "elsewhere" | "live" | "";

const described: Record<Indicator, string> = {
  waiting: "waiting for you",
  running: "running",
  error: "error",
  elsewhere: "open in its cli",
  live: "live",
  "": "not attached",
};

function indicator(session: SessionInfo, waiting: Set<string>): Indicator {
  if (waiting.has(session.id) || session.state === "waiting") {
    return "waiting";
  }
  if (session.state === "running" || session.state === "starting") {
    return "running";
  }
  if (session.state === "error") {
    return "error";
  }
  if (session.busyElsewhere) {
    return "elsewhere";
  }
  return session.attached ? "live" : "";
}

function tooltip(session: SessionInfo) {
  const fill = percent(session);
  const effort = session.effort ? `@${session.effort}` : "";
  const engine = session.model
    ? `${session.model}${effort}${fill === null ? "" : ` ${fill}%`}`
    : "";
  return [title(session), tildify(session.cwd), engine, session.status, session.id]
    .filter(Boolean)
    .join("\n");
}

function subline(session: SessionInfo, kind: Indicator) {
  if ((kind === "running" || kind === "waiting") && session.status) {
    return session.status;
  }
  return `${session.profile} · ${session.cwd.split("/").at(-1) || "/"}`;
}

function openMenu(ctx: Ctx, event: React.MouseEvent, label: string, items: MenuItem[]) {
  event.preventDefault();
  const rect = event.currentTarget.getBoundingClientRect();
  const pointer = event.clientX || event.clientY;
  ctx.setMenu({
    x: pointer ? event.clientX : rect.left,
    y: pointer ? event.clientY : rect.bottom,
    label,
    items,
  });
}

function destinations(ctx: Ctx, ids: string[]): MenuItem[] {
  const roots = ids.filter((id) => isRoot(ctx.snap.sessions, id));
  if (!roots.length) {
    return [];
  }
  const label = roots.length > 1 ? `category ${roots.length}` : "category";
  const names = categoryNames(ctx.shelf).toSorted((a, b) => a.localeCompare(b));
  if (!names.length) {
    return [{ label, run: () => askCategory(ctx, roots) }];
  }
  const assigned = new Set(roots.map((id) => ctx.shelf.categories[id]));
  const choices = names.map((name) => ({
    label: name,
    color: tint(ctx.shelf, name),
    active: assigned.size === 1 && assigned.has(name),
    run: () => file(ctx, roots, name),
  }));
  return [
    {
      label,
      submenu: [
        ...choices,
        { label: "new category", create: true, run: () => askCategory(ctx, roots, "new") },
        ...(roots.some((id) => ctx.shelf.categories[id])
          ? [{ label: "uncategorize", run: () => file(ctx, roots, null) }]
          : []),
      ],
    },
  ];
}

function foldItems(ctx: Ctx, row: TreeRow): MenuItem[] {
  if (!row.descendants.length) {
    return [];
  }
  return [
    {
      label: `${row.open ? "hide" : "show"} sub-sessions`,
      hint: shortcutLabel(ctx.bindings["session.toggleChildren"]),
      run: () => ctx.toggle(row.session.id),
    },
  ];
}

function renameItem(ctx: Ctx, target: RenameTarget): MenuItem {
  return {
    label: "rename",
    hint: shortcutLabel(ctx.bindings["session.rename"]),
    run: () => startRename(ctx, target),
  };
}

function sessionItems(ctx: Ctx, row: TreeRow): MenuItem[] {
  const { session } = row;
  const ids = targetsOf(ctx, session.id);
  const many = ids.length > 1 ? ` ${ids.length}` : "";
  const keys = ctx.bindings;
  const archived = ctx.view === "archived";
  const marked = ctx.snap.marked.includes(session.id);
  return [
    {
      label: marked ? "unmark" : "mark",
      hint: shortcutLabel(keys["session.mark"]),
      run: () => toggleMarks(ctx, [session.id]),
    },
    renameItem(ctx, { id: session.id }),
    ...(archived
      ? []
      : [
          ...destinations(ctx, ids),
          {
            label: `curate${many}`,
            hint: shortcutLabel(keys["session.curate"]),
            run: () => void curate(ctx, { filter: "", ids }),
          },
        ]),
    ...foldItems(ctx, row),
    { label: "copy id", run: () => void copyId(ctx, session.id) },
    {
      label: `${archived ? "restore" : "archive"}${many}`,
      hint: shortcutLabel(keys["session.archive"]),
      danger: !archived,
      run: () => void archive(ctx, ids),
    },
  ];
}

function categoryItems(ctx: Ctx, block: CategoryBlock): MenuItem[] {
  const ids = block.members.map((s) => s.id);
  const all = ids.every((id) => ctx.snap.marked.includes(id));
  return [
    ...tints.map((color) => ({
      label: color,
      swatch: true,
      active: tint(ctx.shelf, block.name) === color,
      run: () => setTint(ctx, block.name, color),
    })),
    { label: "message all", run: () => message(ctx, ids) },
    { label: all ? "unmark all" : "mark all", run: () => toggleMarks(ctx, ids) },
    renameItem(ctx, { category: block.name }),
    { label: "curate", run: () => void curate(ctx, { filter: "", ids }) },
    { label: "uncategorize", run: () => file(ctx, ids, null) },
    { label: "archive", danger: true, run: () => void archive(ctx, ids) },
  ];
}

interface MoreProps extends Pick<RowProps, "live"> {
  label: string;
  items: () => MenuItem[];
}

function More({ live, label, items }: MoreProps) {
  return (
    <button
      type="button"
      className="actions"
      aria-haspopup="menu"
      aria-label={`actions · ${label}`}
      tabIndex={-1}
      onClick={(event) => openMenu(live(), event, label, items())}
    >
      ⋯
    </button>
  );
}

function foldTone(descendants: SessionInfo[], waiting: Set<string>) {
  const busy = descendants.map((d) => indicator(d, waiting));
  return (["waiting", "running"] as const).find((kind) => busy.includes(kind)) ?? "";
}

interface FoldProps {
  open: boolean;
  count: number;
  noun: string;
  tone?: string;
  login?: string;
  toggle: () => void;
}

function FoldButton({ open, count, noun, tone = "", login, toggle }: FoldProps) {
  const action = `${open ? "hide" : "show"} ${count} ${noun}${count === 1 ? "" : "s"}`;
  const label = login ? `${action} · ${login}` : action;
  return (
    <button
      type="button"
      className={open ? "fold" : `fold ${tone}`}
      aria-expanded={open}
      aria-label={label}
      title={label}
      onClick={toggle}
    >
      <Icon name="down" size={14} />
      {!open && count}
    </button>
  );
}

function Fold({ ctx, row, live }: RowProps) {
  const { session, descendants, open } = row;
  return (
    <FoldButton
      open={open}
      count={descendants.length}
      noun="sub-session"
      tone={foldTone(descendants, ctx.derived.waiting)}
      toggle={() => live().toggle(session.id)}
    />
  );
}

function hasReview(ctx: Ctx, row: TreeRow) {
  const pending = ctx.snap.pendingReviews;
  return (
    pending.has(row.session.id) || (!row.open && row.descendants.some((d) => pending.has(d.id)))
  );
}

function reviewHidden(ctx: Ctx) {
  const pending = ctx.snap.pendingReviews;
  if (!pending.size) {
    return false;
  }
  if (ctx.view === "pulls") {
    return true;
  }
  const { list, order } = ctx.derived;
  if (ctx.view === "groups") {
    return !order.some((id) => pending.has(id));
  }
  return (
    !list.rows.some((row) => hasReview(ctx, row)) &&
    !list.categories.some((block) => block.rows.some((row) => hasReview(ctx, row)))
  );
}

export function ReviewDot({ ctx }: CtxProps) {
  if (!reviewHidden(ctx)) {
    return null;
  }
  return (
    <span className="pull-dots">
      <span title="review waiting" />
    </span>
  );
}

function ReviewBadge() {
  return <b className="review-badge">review</b>;
}

function Subtitle({ ctx, row }: CtxProps & { row: TreeRow }) {
  const { session } = row;
  const folders = ctx.shelf.categorized && ctx.view === "sessions";
  const category = !folders && ctx.shelf.categories[session.id];
  return (
    <small className="trim">
      {hasReview(ctx, row) && <ReviewBadge />}
      {category && (
        <span className="filed" data-tint={tint(ctx.shelf, category)}>
          {category} ·{" "}
        </span>
      )}
      {subline(session, indicator(session, ctx.derived.waiting))}
    </small>
  );
}

function Row({ ctx, row, live }: RowProps) {
  const { session } = row;
  const { id, provider, updatedAt } = session;
  const marked = ctx.snap.marked.includes(id);
  const kind = indicator(session, ctx.derived.waiting);
  const working = kind === "running" || kind === "waiting";
  return (
    <button
      type="button"
      className={working ? "row working" : "row"}
      data-id={id}
      data-provider={provider}
      aria-expanded={row.descendants.length ? row.open : undefined}
      data-marked={marked || undefined}
      aria-current={ctx.snap.selected === id}
      title={tooltip(session)}
      onClick={() => live().onSelect(id)}
      onKeyDown={(event) => listKeys(live(), event)}
      onContextMenu={(event) => openMenu(live(), event, title(session), sessionItems(live(), row))}
    >
      {marked ? (
        <span className="check" aria-hidden="true">
          ✓
        </span>
      ) : (
        <Mark provider={provider} />
      )}
      <span className="trim name">{`${session.orchestrator ? "◈ " : ""}${title(session)}`}</span>
      <time>{ago(updatedAt, ctx.now)}</time>
      <Subtitle ctx={ctx} row={row} />
      <span className={`status ${kind}`} title={described[kind]} />
      {marked && <span className="sr"> · marked</span>}
    </button>
  );
}

interface RenameProps extends CtxProps {
  target: RenameTarget;
  value: string;
  depth?: number;
}

function focusRenamedCategory(name: string) {
  const folder = document.querySelector<HTMLButtonElement>(
    `aside [data-category="${CSS.escape(name)}"]`,
  );
  if (folder && document.activeElement === document.body) {
    focusCategory(folder);
  }
}

function renameKey(event: React.KeyboardEvent<HTMLInputElement>, target: RenameTarget) {
  if (event.nativeEvent.isComposing || !["Enter", "Escape"].includes(event.key)) {
    return;
  }
  event.preventDefault();
  const input = event.currentTarget;
  if (event.key === "Escape") {
    input.value = input.defaultValue;
  }
  const name = input.value.trim();
  input.parentElement?.querySelector<HTMLButtonElement>(".row, .folder")?.focus();
  if ("category" in target && name !== target.category) {
    requestAnimationFrame(() => focusRenamedCategory(name));
  }
}

function Rename({ ctx, target, value, depth = 0 }: RenameProps) {
  const ref = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  return (
    <input
      className="rename"
      style={{ marginLeft: depth * 14 }}
      ref={ref}
      aria-label={"category" in target ? "rename category" : "rename session"}
      spellCheck={false}
      defaultValue={value}
      onKeyDown={(event) => renameKey(event, target)}
      onBlur={(event) => {
        ctx.setEditing(null);
        const name = event.currentTarget.value.trim();
        if (name !== value) {
          void rename(ctx, name, target);
        }
      }}
    />
  );
}

function editingSession(ctx: Ctx, id: string) {
  return ctx.editing && "id" in ctx.editing && ctx.editing.id === id ? ctx.editing : null;
}

interface ItemProps extends CtxProps {
  row: TreeRow;
  indent?: number;
}

/** Everything an item renders; handlers read the live ctx instead. */
function rendered({ ctx, row, indent = 0 }: ItemProps) {
  const { session, descendants } = row;
  const { waiting } = ctx.derived;
  return [
    session,
    row.depth + indent,
    row.open,
    descendants.length,
    foldTone(descendants, waiting),
    waiting.has(session.id),
    hasReview(ctx, row),
    ctx.snap.marked.includes(session.id),
    ctx.snap.selected === session.id,
    editingSession(ctx, session.id),
    ago(session.updatedAt, ctx.now),
    ctx.shelf,
    ctx.view,
  ];
}

function sameItem(before: ItemProps, after: ItemProps) {
  const next = rendered(after);
  return rendered(before).every((value, index) => Object.is(value, next[index]));
}

function SessionItem({ ctx, row, indent = 0 }: ItemProps) {
  const live = useLive(ctx);
  const depth = row.depth + indent;
  const target = editingSession(ctx, row.session.id);
  return (
    <div className="item" style={{ paddingLeft: depth * 14 }}>
      {depth > 0 && <span className="guide" style={{ left: depth * 14 - 6 }} />}
      <Row ctx={ctx} row={row} live={live} />
      {target && <Rename ctx={ctx} target={target} value={row.session.name ?? ""} depth={depth} />}
      {row.descendants.length > 0 && <Fold ctx={ctx} row={row} live={live} />}
      <More live={live} label={title(row.session)} items={() => sessionItems(live(), row)} />
    </div>
  );
}

const Item = memo(SessionItem, sameItem);

function clearFocus(event: SyntheticEvent<HTMLButtonElement>) {
  delete event.currentTarget.dataset["focus"];
}

function categoryLabel(name: string, n: number, marked: boolean) {
  return `${name} · ${n} session${n === 1 ? "" : "s"}${marked ? " · marked" : ""}`;
}

function toggleFolder(ctx: Ctx, key: string, target: HTMLButtonElement) {
  target.focus();
  ctx.toggle(key);
}

interface CategoryProps extends CtxProps {
  block: CategoryBlock;
}

function CategoryHeader({ ctx, block }: CategoryProps) {
  const key = folderKey(block.name);
  const open = ctx.open.has(key);
  const n = block.members.length;
  const marked = block.members.every((s) => ctx.snap.marked.includes(s.id));
  const items = () => categoryItems(ctx, block);
  const color = tint(ctx.shelf, block.name);
  return (
    <div className="item">
      <button
        type="button"
        className="folder"
        data-category={block.name}
        data-tint={color}
        aria-expanded={open}
        aria-label={categoryLabel(block.name, n, marked)}
        onMouseDown={clearFocus}
        onBlur={clearFocus}
        onClick={(event) => toggleFolder(ctx, key, event.currentTarget)}
        onKeyDown={(event) => listKeys(ctx, event)}
        onContextMenu={(event) => openMenu(ctx, event, block.name, items())}
      >
        <span className="glyph" aria-hidden="true">
          {caret(marked, open)}
        </span>
        <span className="trim">{block.name}</span>
        {!open && block.rows.some((row) => hasReview(ctx, row)) && <ReviewBadge />}
        <small>{n}</small>
      </button>
      {ctx.editing && "category" in ctx.editing && ctx.editing.category === block.name && (
        <Rename ctx={ctx} target={ctx.editing} value={block.name} />
      )}
      <More live={() => ctx} label={block.name} items={items} />
    </div>
  );
}

function Category({ ctx, block }: CategoryProps) {
  return (
    <section className="category" data-tint={tint(ctx.shelf, block.name)}>
      <CategoryHeader ctx={ctx} block={block} />
      {ctx.open.has(folderKey(block.name)) &&
        block.rows.map((row) => <Item key={row.session.id} ctx={ctx} row={row} indent={1} />)}
    </section>
  );
}

function caret(marked: boolean, open: boolean) {
  if (marked) {
    return "✓";
  }
  return open ? "▾" : "▸";
}

function members(ctx: Ctx, group: Group): TreeRow[] {
  return group.sessionIds.flatMap((id) => {
    const session = ctx.derived.byId.get(id);
    return session && !session.archived
      ? [{ session, depth: 0, descendants: [], open: false }]
      : [];
  });
}

function GroupBlock({ ctx, group }: CtxProps & { group: Group }) {
  const rows = members(ctx, group);
  const ids = rows.map((r) => r.session.id);
  const marked = ids.every((id) => ctx.snap.marked.includes(id));
  const name = group.title || "group";
  return (
    <section className="group">
      <div className="item">
        <button
          type="button"
          className="folder"
          aria-pressed={marked}
          aria-label={`${name} · ${ids.length} sessions`}
          title="click marks the group · double-click messages it"
          onClick={() => toggleMarks(ctx, ids)}
          onDoubleClick={() => message(ctx, ids)}
          onKeyDown={(event) => listKeys(ctx, event)}
        >
          <span className="glyph" aria-hidden="true">
            {marked ? "✓" : "◇"}
          </span>
          <span className="trim">{name}</span>
          <time>{ago(group.createdAt, ctx.now)}</time>
        </button>
      </div>
      {rows.map((row) => (
        <Item key={row.session.id} ctx={ctx} row={row} indent={1} />
      ))}
    </section>
  );
}

function empty({ view, filter, pullQuery }: Ctx) {
  if ((view === "pulls" ? pullQuery : filter).trim()) {
    return "no matches";
  }
  return {
    pulls: "no opened pull requests",
    sessions: "no sessions",
    groups: "no groups yet",
    archived: "nothing archived",
  }[view];
}

function Tree({ ctx }: CtxProps) {
  const { list, sections } = ctx.derived;
  return (
    <>
      {list.categories.map((block) => (
        <Category key={block.name} ctx={ctx} block={block} />
      ))}
      {sections.map(({ key, rows }) => (
        <section key={key}>
          <h2>{key}</h2>
          {rows.map((row) => (
            <Item key={row.session.id} ctx={ctx} row={row} />
          ))}
        </section>
      ))}
    </>
  );
}

/** Arrows move focus; →/← open and close sub-sessions or a category; space marks. */
function listKeys(ctx: Ctx, event: React.KeyboardEvent<HTMLButtonElement>) {
  if (modified(event)) {
    return;
  }
  moveListFocus(event);
  rowKey(ctx, event, event.currentTarget);
}

function rowKey(ctx: Ctx, event: React.KeyboardEvent, current: HTMLButtonElement) {
  const { id, category } = current.dataset;
  const key = id ?? (category === undefined ? "" : folderKey(category));
  if (event.key === " " && id) {
    event.preventDefault();
    toggleMarks(ctx, [id]);
  } else if (
    ["ArrowRight", "ArrowLeft"].includes(event.key) &&
    key &&
    current.hasAttribute("aria-expanded")
  ) {
    event.preventDefault();
    ctx.toggle(key, event.key === "ArrowRight");
  }
}

function LiveCtx({ ctx, children }: CtxProps & { children: ReactNode }) {
  const live = useRef(ctx);
  useLayoutEffect(() => {
    live.current = ctx;
  });
  return <Live value={live}>{children}</Live>;
}

interface PullRowProps extends CtxProps {
  item: OpenPull;
  current: boolean;
  login?: string;
}

function usePullRow({ ctx, item: { pr }, current }: PullRowProps) {
  const { pulls } = ctx.snap;
  const [collapsed, setCollapsed] = useState<typeof pulls>();
  const { setTree, count } = usePullLayout();
  const open = current && collapsed !== pulls;
  const row = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (current) {
      row.current?.scrollIntoView({ block: "nearest" });
    }
  }, [current, pulls, pr]);
  const expand = () => {
    if (!current) {
      openPull(ctx, pr, pr.login);
    } else {
      setCollapsed(undefined);
    }
  };
  const fold = () => (open ? setCollapsed(pulls) : expand());
  const key = (event: React.KeyboardEvent) => {
    if (modified(event)) {
      return;
    }
    moveListFocus(event);
    if (event.key === "ArrowRight" && !open) {
      expand();
    } else if (event.key === "ArrowLeft" && open) {
      fold();
    } else {
      return;
    }
    event.preventDefault();
  };
  return { row, open, key, expand, fold, setTree, count, foldable: current && count > 0 };
}

function RemovePull({ ctx, item: { pr }, login }: PullRowProps) {
  const label = login ? `${pullName(pr)} · ${login}` : pullName(pr);
  const remove = (event: React.MouseEvent<HTMLButtonElement>) => {
    const section = event.currentTarget.closest("section");
    const next = section?.nextElementSibling ?? section?.previousElementSibling;
    const target =
      next?.querySelector<HTMLButtonElement>(".row") ??
      document.querySelector<HTMLInputElement>("aside .search input");
    ctx.desk.removePull(pr);
    target?.focus();
  };
  return (
    <button
      type="button"
      className="remove-pull"
      title="remove from opened pull requests"
      aria-label={`remove ${label}`}
      onClick={remove}
    >
      <Icon name="close" size={14} />
    </button>
  );
}

function PullRow(props: PullRowProps) {
  const { ctx, item, current } = props;
  const { pr, title, state, checks } = item;
  const { row, open, key, expand, fold, setTree, count, foldable } = usePullRow(props);
  return (
    <section>
      <div className="item opened-pull">
        <button
          ref={row}
          type="button"
          className="row"
          aria-current={current}
          aria-expanded={foldable ? open : undefined}
          title={`${title} · ${pullName(pr)} · ${pr.login}`}
          onClick={current && ctx.overlay ? ctx.hideSidebar : expand}
          onKeyDown={key}
        >
          <PullStatus value={state} />
          <span className="name trim">
            <bdi>{title}</bdi>
          </span>
          <PullStatus value={checks} />
          <small className="trim">
            {props.login && <bdi>{props.login} · </bdi>}
            <bdi>{pullName(pr)}</bdi> <PullDots pr={pr} />
          </small>
        </button>
        {foldable && (
          <FoldButton open={open} count={count} noun="file" login={props.login} toggle={fold} />
        )}
        <RemovePull {...props} />
      </div>
      {open && <div className="pull-tree" tabIndex={-1} ref={setTree} />}
    </section>
  );
}

function OpenedPulls({ ctx }: CtxProps) {
  const { openedPulls } = ctx.snap;
  const byName = Map.groupBy(openedPulls, (item) => pullName(item.pr).toLowerCase());
  const rows = openedPulls.filter((item) => matchesPull(item, ctx.pullQuery));
  return (
    <nav aria-label="opened pull requests">
      {rows.map((item) => (
        <PullRow
          ctx={ctx}
          key={pullKey(item.pr)}
          current={ctx.currentPull === pullKey(item.pr)}
          login={
            (byName.get(pullName(item.pr).toLowerCase())?.length ?? 0) > 1
              ? item.pr.login
              : undefined
          }
          item={item}
        />
      ))}
      {!rows.length && <h2>{empty(ctx)}</h2>}
    </nav>
  );
}

export function List({ ctx }: CtxProps) {
  if (ctx.view === "pulls") {
    return <OpenedPulls ctx={ctx} />;
  }
  const { view, derived } = ctx;
  const nothing = view === "groups" ? !derived.groups.length : !derived.list.shown;
  return (
    <nav aria-label="sessions">
      <LiveCtx ctx={ctx}>
        {view === "groups" ? (
          derived.groups.map((group) => <GroupBlock key={group.id} ctx={ctx} group={group} />)
        ) : (
          <Tree ctx={ctx} />
        )}
      </LiveCtx>
      {nothing && <h2>{empty(ctx)}</h2>}
    </nav>
  );
}

export function Marks({ ctx }: CtxProps) {
  const { marked } = ctx.snap;
  if (!marked.length) {
    return null;
  }
  const archived = ctx.view === "archived";
  const classes = archived ? "marks archived" : "marks";
  return (
    <div className={classes} role="toolbar" aria-label="marked sessions">
      <span>{marked.length} marked</span>
      {!archived && (
        <button type="button" onClick={() => askCategory(ctx, marked)}>
          category
        </button>
      )}
      {!archived && (
        <button type="button" onClick={() => void curate(ctx, { filter: "", ids: marked })}>
          curate
        </button>
      )}
      <button type="button" onClick={() => void archive(ctx, marked)}>
        {archived ? "restore" : "archive"}
      </button>
      <button
        type="button"
        aria-label="clear marks"
        title="clear marks"
        onClick={() => ctx.desk.mark([])}
      >
        <Icon name="close" size={14} />
      </button>
    </div>
  );
}
