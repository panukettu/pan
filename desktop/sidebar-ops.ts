import type { CurateEntry, CurateRequest, Group, SessionInfo } from "../src/client/client.ts";
import { dispatch } from "./actions.ts";
import type { OpenPull, PullAddress, Workspace } from "./desk.ts";
import { focusCategory, focusedCategory, hideFiles } from "./focus.ts";
import { pullName } from "./github.ts";
import type { Bindings, Command } from "./keys.ts";
import type { AskSpec, MenuSpec } from "./sidebar-dialogs.tsx";
import {
  applyCurated,
  ancestors,
  folderKey,
  type ViewSpec,
  type IsOpen,
  skipCategoryIds,
  tint,
  tints,
  type Tint,
  categoryNames,
  fileUnder,
  neighbour,
  parseFilterArgs,
  renameCategory,
  type Listing,
  type ListView,
  type Section,
  type Shelf,
  type TreeRow,
} from "./sidebar-model.ts";

export type Snap = Pick<
  ReturnType<Workspace["snapshot"]>,
  | "sessions"
  | "selected"
  | "pending"
  | "pendingReviews"
  | "openedPulls"
  | "pulls"
  | "host"
  | "groups"
  | "marked"
  | "shelf"
>;

export interface Derived {
  list: Listing;
  sections: Section[];
  groups: Group[];
  rows: TreeRow[];
  /** session ids as the list shows them, top to bottom */
  order: string[];
  waiting: Set<string>;
  byId: Map<string, SessionInfo>;
}

export interface Ctx {
  desk: Workspace;
  snap: Snap;
  shelf: Shelf;
  latest: () => Shelf;
  update: (change: (shelf: Shelf) => Shelf) => void;
  view: ListView;
  spec: ViewSpec;
  setView: (view: ListView | ((view: ListView) => ListView)) => void;
  pullQuery: string;
  currentPull?: string;
  setPullQuery: (value: string) => void;
  query: string;
  filter: string;
  setFilter: (filter: string) => void;
  open: IsOpen;
  toggle: (id: string, force?: boolean) => void;
  reveal: (ids: string[]) => void;
  derived: Derived;
  editing: RenameTarget | null;
  setEditing: (target: RenameTarget | null) => void;
  ask: AskSpec | null;
  setAsk: (spec: AskSpec | null) => void;
  menu: MenuSpec | null;
  setMenu: (spec: MenuSpec | null) => void;
  notice: string;
  notify: (text: string) => void;
  handleAskClose: () => void;
  handleMenuClose: () => void;
  handleNoticeDone: () => void;
  overlay: boolean;
  hideSidebar: () => void;
  onSelect: (id: string, repeat?: boolean) => void;
  showSidebar: () => void;
  bindings: Bindings;
  now: number;
}

export function matchesPull({ pr, title }: OpenPull, query: string) {
  return `${title} ${pullName(pr)} ${pr.login}`.toLowerCase().includes(query.trim().toLowerCase());
}

export function modified(event: Pick<KeyboardEvent, "altKey" | "metaKey" | "ctrlKey">) {
  return event.altKey || event.metaKey || event.ctrlKey;
}

const finder = ".pull-list:not([hidden])";
const sidebar = "aside > nav";

function listRows(list: Element, folders: ".folder" | "[data-category]") {
  const rows = [
    ...list.querySelectorAll<HTMLElement>(
      `.row, ${folders}, .pull-row, .review-tree :is(summary, button)`,
    ),
  ];
  return rows.filter((row) => !row.closest(".review-tree") || row.checkVisibility());
}

function moveListFocus(event: React.KeyboardEvent<HTMLElement>, list: Element) {
  const rows = listRows(list, ".folder");
  const at = rows.indexOf(event.currentTarget);
  const index = {
    ArrowDown: nextIndex(at, 1, rows.length),
    ArrowUp: nextIndex(at, -1, rows.length),
    Home: 0,
    End: rows.length - 1,
  }[event.key];
  if (index !== undefined) {
    event.preventDefault();
    rows[index]?.focus();
  }
}

function parentRow(row: HTMLElement) {
  const { parent } = row.dataset;
  if (parent) {
    return document.querySelector<HTMLElement>(`aside .row[data-id="${CSS.escape(parent)}"]`);
  }
  const container = row.matches("summary") ? row.closest("details") : row;
  const folder = container?.parentElement?.closest("details");
  return (
    folder?.querySelector("summary") ??
    row.closest("section")?.querySelector<HTMLElement>(".folder, .opened-pull .row")
  );
}

const inactivePull = ".opened-pull .row[aria-current=false]";

function toggleBranch(row: HTMLElement, ctx?: Ctx, force?: boolean) {
  const { fold } = row.dataset;
  if (fold && ctx) {
    if (row.matches(inactivePull)) {
      ctx.toggle(fold, true);
      row.click();
    } else {
      ctx.toggle(fold, force);
    }
  } else if (row.tagName === "SUMMARY") {
    row.click();
  }
}

function branchKey(row: HTMLElement, expand: boolean, ctx?: Ctx) {
  const folder = row.tagName === "SUMMARY" ? row.closest("details") : null;
  const open = folder?.open ?? row.ariaExpanded === "true";
  if (open !== expand) {
    toggleBranch(row, ctx, expand);
  } else if (!expand) {
    parentRow(row)?.focus();
  }
}

function keyList(event: React.KeyboardEvent<HTMLElement>) {
  const { currentTarget: row, key } = event;
  if (modified(event) || event.nativeEvent.isComposing || event.shiftKey) {
    return null;
  }
  if (row.matches("input") && key !== "ArrowDown") {
    return null;
  }
  return row.closest(`${sidebar}, ${finder}`);
}

export function listKeys(event: React.KeyboardEvent<HTMLElement>, ctx?: Ctx) {
  const list = keyList(event);
  if (!list) {
    return;
  }
  const { currentTarget: row, key } = event;
  if (key === " " && ctx && row.dataset["id"]) {
    event.preventDefault();
    toggleMarks(ctx, [row.dataset["id"]]);
  } else if (key === "ArrowRight" || key === "ArrowLeft") {
    event.preventDefault();
    branchKey(row, key === "ArrowRight", ctx);
  } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(key)) {
    moveListFocus(event, list);
  }
}

export function openPull(ctx: Ctx, address?: PullAddress, login?: string) {
  hideFiles();
  if (ctx.overlay) {
    ctx.hideSidebar();
  }
  ctx.desk.openPulls(address, login);
}

export function members(ctx: Ctx, name: string) {
  return ctx.derived.list.categories.find((c) => c.name === name)?.members.map((s) => s.id) ?? [];
}

/** The marked sessions, else the selected one; `id` from a row's menu. */
export function targetsOf(ctx: Ctx, id?: string) {
  const { marked, selected } = ctx.desk.snapshot();
  if (id) {
    return marked.includes(id) ? marked : [id];
  }
  if (marked.length) {
    return marked;
  }
  return selected ? [selected] : [];
}

export function toggleMarks(ctx: Ctx, ids: string[]) {
  const { marked } = ctx.desk.snapshot();
  const all = ids.length > 0 && ids.every((id) => marked.includes(id));
  ctx.desk.mark(all ? marked.filter((id) => !ids.includes(id)) : [...new Set([...marked, ...ids])]);
}

/** Marks exactly these and moves to the composer: the next message goes to all of them. */
export function message(ctx: Ctx, ids: string[]) {
  ctx.desk.mark(ids);
  dispatch("view.focusPrompt");
}

/** Toggles the target sessions and their descendants, independent of the visible tab. */
export async function archive(ctx: Ctx, ids: string[]) {
  const { order, byId } = ctx.derived;
  const states = new Set(ids.map((id) => byId.get(id)?.archived));
  if (states.size !== 1 || states.has(undefined)) {
    ctx.notify(ids.length ? "select active or archived sessions" : "select a session first");
    return;
  }
  const archived = states.has(false);
  try {
    const affected = new Set(await ctx.desk.api.archive({ ids, archived }));
    settle(ctx, { affected, order, archived });
  } catch (error) {
    ctx.desk.report(error);
  }
}

interface Settled {
  affected: Set<string>;
  order: string[];
  archived: boolean;
}

/** Clears marks and moves off a selection that left the view. */
function settle(ctx: Ctx, { affected, order, archived }: Settled) {
  const { selected } = ctx.desk.snapshot();
  ctx.desk.mark([]);
  if (affected.has(selected) && archived !== (ctx.view === "archived")) {
    ctx.onSelect(order.includes(selected) ? neighbour(order, selected, affected) : "");
  }
  ctx.notify(`${archived ? "archived" : "restored"} ${affected.size}`);
}

function renameFolder(ctx: Ctx, from: string, to: string) {
  if (!to) {
    ctx.desk.report("a category needs a name");
    return;
  }
  ctx.update((shelf) => renameCategory(shelf, from, to));
  if (ctx.open(folderKey(from))) {
    ctx.toggle(folderKey(to), true);
  }
  ctx.notify(`category "${to}"`);
}

export type RenameTarget = { id: string } | { category: string };

export async function rename(ctx: Ctx, name: string, target: RenameTarget) {
  if ("category" in target) {
    renameFolder(ctx, target.category, name);
    return;
  }
  try {
    await ctx.desk.api.rename({ id: target.id, name });
  } catch (error) {
    ctx.desk.report(error);
  }
}

function renameTarget(ctx: Ctx): RenameTarget {
  const category = focusedCategory();
  if (category) {
    return { category };
  }
  const row = document.activeElement?.closest<HTMLButtonElement>("aside .row");
  return { id: row?.dataset["id"] ?? ctx.desk.snapshot().selected };
}

export function startRename(ctx: Ctx, target = renameTarget(ctx)) {
  if ("id" in target && !ctx.derived.order.includes(target.id)) {
    const session = ctx.derived.byId.get(target.id);
    if (!session) {
      ctx.notify("select a session first");
      return;
    }
    const up = ancestors(ctx.snap.sessions, target.id);
    const name = ctx.shelf.categories[up.at(-1) ?? target.id];
    ctx.reveal(name ? [...up, folderKey(name)] : up);
    ctx.setView(session.archived ? "archived" : "sessions");
  }
  ctx.showSidebar();
  ctx.setEditing(target);
}

function renameAction(ctx: Ctx, args?: string) {
  const name = args?.trim();
  if (!name) {
    startRename(ctx);
    return;
  }
  const { selected } = ctx.desk.snapshot();
  if (selected) {
    void rename(ctx, name, { id: selected });
  } else {
    ctx.notify("select a session first");
  }
}

/** Files root sessions under `name`; null takes them out (an emptied category goes away). */
export function file(ctx: Ctx, ids: string[], name: string | null, color?: Tint) {
  if (!ids.length) {
    ctx.notify("select a session first");
    return;
  }
  const result = fileUnder(ctx.latest(), ctx.desk.snapshot().sessions, ids, { name, color });
  if (!result.count) {
    ctx.desk.report("sub-sessions stay under their root session");
    return;
  }
  ctx.update(() => result.shelf);
  if (name) {
    revealFolders(ctx, [name], ids[0]);
  }
  ctx.desk.mark([]);
  ctx.notify(name ? `${result.count} in "${name}"` : `uncategorized ${result.count}`);
}

function revealFolders(ctx: Ctx, names: string[], id?: string) {
  const archived = id && ctx.derived.byId.get(id)?.archived;
  const destination = archived ? "archived" : "sessions";
  ctx.setView((view) => (view === ctx.view ? destination : view));
  ctx.reveal(names.map(folderKey));
  const target = archived
    ? `.row[data-id="${CSS.escape(id)}"]`
    : `[data-category="${CSS.escape(names[0] ?? "")}"]`;
  requestAnimationFrame(() =>
    document.querySelector(`aside ${target}`)?.scrollIntoView({ block: "nearest" }),
  );
}

export function askCategory(ctx: Ctx, ids: string[], mode: "move" | "new" = "move") {
  if (!ids.length) {
    ctx.notify("select a session first");
    return;
  }
  const shelf = ctx.latest();
  const names = mode === "new" ? [] : categoryNames(shelf);
  const removable = mode === "move" && ids.some((id) => shelf.categories[id]);
  ctx.setAsk({
    title: mode === "new" ? "new category" : "move to category",
    value: "",
    placeholder: "category name",
    categories: names.map((name) => ({
      name,
      color: tint(shelf, name),
    })),
    extra: removable ? { label: "uncategorize", run: () => file(ctx, ids, null) } : undefined,
    submit: (name, color) => name && file(ctx, ids, name, color),
  });
}

export function setTint(ctx: Ctx, name: string, color: Tint, id?: string) {
  ctx.update((shelf) => ({
    ...shelf,
    categorized: true,
    categoryColors: { ...shelf.categoryColors, [name]: color },
  }));
  revealFolders(ctx, [name], id);
  ctx.notify(`${name} · ${color}`);
}

function colorAction(ctx: Ctx, args?: string) {
  const { sessions, selected } = ctx.desk.snapshot();
  const shelf = ctx.latest();
  const root = ancestors(sessions, selected).at(-1) ?? selected;
  const name = shelf.categories[root];
  if (!name) {
    ctx.notify("select a categorized session");
    return;
  }
  const input = args?.trim().toLowerCase();
  const color = input
    ? tints.find((t) => t === input)
    : tints[(tints.indexOf(tint(shelf, name)) + 1) % tints.length];
  if (color) {
    setTint(ctx, name, color, root);
  } else {
    ctx.notify(tints.join(" · "));
  }
}

function categoryAction(ctx: Ctx, args?: string) {
  const name = args?.trim();
  if (!name) {
    askCategory(ctx, targetsOf(ctx));
    return;
  }
  file(ctx, targetsOf(ctx), name === "--clear" ? null : name);
}

interface Placed {
  placed: number;
  created: string[];
}

function curated(entries: CurateEntry[], { placed, created }: Placed) {
  const ok = entries.filter((entry) => entry.error === null).length;
  const failed = entries.length - ok;
  return [
    failed ? `curated ${ok} (${failed} failed)` : `curated ${ok}`,
    ...(placed ? [`${placed} categorized`] : []),
    ...created.map((name) => `new category "${name}"`),
  ].join(" · ");
}

export async function copyId(ctx: Ctx, id: string) {
  try {
    await ctx.desk.api.copyText(id);
    ctx.notify("copied id");
  } catch (error) {
    ctx.desk.report(error);
  }
}

function showCurated(ctx: Ctx, result: ReturnType<typeof applyCurated>) {
  if (!result.placed) {
    return;
  }
  const current = ctx.latest();
  const added = Object.entries(result.shelf.categories).filter(([id]) => !current.categories[id]);
  ctx.update(() => ({ ...result.shelf, categorized: true }));
  revealFolders(
    ctx,
    added.map(([, name]) => name),
    added[0]?.[0],
  );
}

export async function curate(ctx: Ctx, request: CurateRequest) {
  if (!request.filter && !request.ids?.length) {
    ctx.notify("select a session first");
    return;
  }
  ctx.notify("curating…");
  try {
    const shelf = ctx.latest();
    const { entries } = await ctx.desk.api.curate({
      ...request,
      categories: categoryNames(shelf),
      skipCategoryIds: [...skipCategoryIds(shelf, ctx.desk.snapshot().sessions)],
    });
    const result = applyCurated(ctx.latest(), ctx.desk.snapshot().sessions, entries);
    showCurated(ctx, result);
    ctx.notify(curated(entries, result));
  } catch (error) {
    ctx.notify("");
    ctx.desk.report(error);
  }
}

function focusFilter(ctx: Ctx) {
  requestAnimationFrame(() => {
    const input = document.querySelector<HTMLInputElement>("aside .search input");
    if (input?.getClientRects().length) {
      input.focus();
      input.select();
      return;
    }
    const { search } = ctx.spec;
    ctx.setAsk({
      title: search.placeholder,
      value: ctx.query,
      placeholder: search.example,
      submit: ctx.setFilter,
    });
  });
}

/** `/filter` text; `--set-default`, `--clear-default` and `--clear` manage the saved default. */
function filterAction(ctx: Ctx, args?: string) {
  if (args === undefined) {
    focusFilter(ctx);
    return;
  }
  if (ctx.spec.source === "pulls") {
    ctx.setFilter(args);
    return;
  }
  const next = parseFilterArgs(args, ctx.latest().filter);
  ctx.update((shelf) => ({ ...shelf, filter: next.saved }));
  if (next.filter !== null) {
    ctx.setFilter(next.filter);
  }
}

function showCategory(ctx: Ctx, folder: HTMLButtonElement) {
  if (folder.closest(".wide")) {
    ctx.showSidebar();
  }
  focusCategory(folder);
}

function ancestorIndex(rows: HTMLElement[], ids: string[]) {
  for (const id of ids) {
    const index = rows.findIndex((row) => row.dataset["id"] === id);
    if (index !== -1) {
      return index;
    }
  }
  return -1;
}

function anchorIndex(ctx: Ctx, rows: HTMLElement[], selected: string) {
  if (!selected) {
    return -1;
  }
  const up = ancestors(ctx.snap.sessions, selected);
  const direct = ancestorIndex(rows, [selected, ...up]);
  if (direct !== -1 || !ctx.shelf.categorized || ctx.view !== "sessions") {
    return direct;
  }
  const name = ctx.shelf.categories[up.at(-1) ?? selected];
  return name ? rows.findIndex((row) => row.dataset["category"] === name) : -1;
}

function nextIndex(at: number, delta: number, count: number) {
  if (at === -1) {
    return delta > 0 ? 0 : count - 1;
  }
  return Math.max(0, Math.min(count - 1, at + delta));
}

function sidebarAnchor(ctx: Ctx, rows: HTMLElement[]) {
  if (ctx.spec.source === "sessions") {
    return anchorIndex(ctx, rows, ctx.desk.snapshot().selected);
  }
  return rows.findIndex((row) => row.matches(".opened-pull .row[aria-current=true]"));
}

function adjacentRow(ctx: Ctx, list: Element, delta: number) {
  const rows = listRows(list, "[data-category]");
  const active = document.activeElement;
  const focus = active instanceof HTMLElement ? rows.indexOf(active) : -1;
  const at = focus === -1 && list.matches(sidebar) ? sidebarAnchor(ctx, rows) : focus;
  const index = nextIndex(at, delta, rows.length);
  if (at === index && (focus !== -1 || rows[at]?.ariaCurrent === "true")) {
    return undefined;
  }
  return rows[index];
}

function step(ctx: Ctx, delta: number, repeat: boolean) {
  const browser = !document.activeElement?.closest("aside") && document.querySelector(finder);
  const list = browser || document.querySelector(sidebar);
  const next = list && adjacentRow(ctx, list, delta);
  if (next) {
    activateRow(ctx, next, repeat);
  }
}

function activateRow(ctx: Ctx, next: HTMLElement, repeat: boolean) {
  const { id } = next.dataset;
  if (id) {
    ctx.onSelect(id, repeat);
  } else if (next instanceof HTMLButtonElement && next.dataset["category"]) {
    showCategory(ctx, next);
  } else {
    next.focus();
    if (next.matches(`${inactivePull}, .review-tree button`)) {
      next.click();
    }
  }
}

function toggleChildren(ctx: Ctx) {
  if (ctx.spec.layout === "groups") {
    return;
  }
  const focused = document.querySelector<HTMLElement>("aside nav :focus");
  if (focused?.dataset["fold"]) {
    toggleBranch(focused, ctx);
    return;
  }
  const id = focused?.dataset["id"] ?? ctx.snap.selected;
  const row = ctx.derived.rows.find(({ session }) => session.id === id);
  if (row) {
    toggleRow(ctx, row);
  }
}

function toggleRow(ctx: Ctx, row: TreeRow) {
  const { id, parentId } = row.session;
  if (row.descendants.length) {
    ctx.toggle(id);
  } else if (row.depth && parentId) {
    ctx.toggle(parentId, false);
    ctx.onSelect(parentId);
  } else {
    closeCategory(ctx, id);
  }
}

function closeCategory(ctx: Ctx, id: string) {
  const folder = document
    .querySelector<HTMLButtonElement>(`aside .row[data-id="${CSS.escape(id)}"]`)
    ?.closest(".category")
    ?.querySelector<HTMLButtonElement>("[data-category]");
  const name = folder?.dataset["category"];
  if (folder && name) {
    ctx.toggle(folderKey(name), false);
    showCategory(ctx, folder);
  }
}

function markFocused(ctx: Ctx) {
  const { selected } = ctx.desk.snapshot();
  const folder = focusedCategory();
  if (folder) {
    toggleMarks(ctx, members(ctx, folder));
  } else if (ctx.derived.order.includes(selected)) {
    toggleMarks(ctx, [selected]);
  }
}

const swap = (view: ListView) => (current: ListView) => (current === view ? "sessions" : view);

async function prune(ctx: Ctx) {
  try {
    const { removed, kept } = await ctx.desk.api.pruneWorktrees();
    ctx.notify(`removed ${removed.length} · kept ${kept}`);
  } catch (error) {
    ctx.desk.report(error);
  }
}

function togglePullTree(ctx: Ctx) {
  const focused = document.querySelector<HTMLElement>(
    `aside .review-tree summary:focus, ${inactivePull}:focus`,
  );
  if (focused) {
    toggleBranch(focused, ctx);
  } else if (ctx.currentPull) {
    toggleCurrentPull(ctx, `pull:${ctx.currentPull}`);
  }
}

function toggleCurrentPull(ctx: Ctx, key: string) {
  const row = document.querySelector<HTMLElement>(".opened-pull .row[aria-current=true]");
  if (!row?.checkVisibility()) {
    ctx.setView("pulls");
    ctx.showSidebar();
    ctx.toggle(key, true);
    return;
  }
  if (document.querySelector(".pull-tree:focus-within")) {
    row.focus();
  }
  ctx.toggle(key);
}

type Actions = Partial<Record<Command, (args?: string) => void>>;

function rowActions(ctx: Ctx): Actions {
  if (ctx.spec.source === "pulls" || ctx.desk.snapshot().pulls) {
    return { "session.toggleChildren": () => togglePullTree(ctx) };
  }
  return {
    "session.toggleChildren": () => toggleChildren(ctx),
    "session.mark": () => markFocused(ctx),
    "session.archive": () => void archive(ctx, targetsOf(ctx)),
    "session.rename": (args) => renameAction(ctx, args),
    "session.color": (args) => colorAction(ctx, args),
    "session.category": (args) => categoryAction(ctx, args),
    "session.curate": (args) =>
      void curate(
        ctx,
        args?.trim() ? { filter: args.trim() } : { filter: "", ids: targetsOf(ctx) },
      ),
  };
}

export function actions(ctx: Ctx): Actions {
  return {
    ...rowActions(ctx),
    "host.prune": () => void prune(ctx),
    "session.next": (args) => step(ctx, 1, args === "repeat"),
    "session.previous": (args) => step(ctx, -1, args === "repeat"),
    "session.waiting": () => {
      ctx.setMenu(null);
      ctx.setAsk(null);
    },
    "review.tree": () => togglePullTree(ctx),
    "view.filter": (args) => filterAction(ctx, args),
    "view.groups": () => ctx.setView(swap("groups")),
    "view.archive": () => ctx.setView(swap("archived")),
    "view.categories": () => {
      ctx.update((shelf) => ({ ...shelf, categorized: !shelf.categorized }));
      ctx.setView("sessions");
    },
  };
}
