import type { CurateEntry, Group, SessionInfo } from "../src/client/client.ts";
import type { Categories } from "../src/shared/categories.ts";
import {
  descendantsOf,
  filterChange,
  groupMatches,
  knownSources,
  newestTrees,
  parseFilter,
  rootsOf,
  sessionMatches,
} from "../src/shared/filter.ts";

export type ListView = "sessions" | "groups" | "archived" | "pulls";

export interface ViewSpec {
  layout: "tree" | "groups" | "pulls";
  label: string;
  empty: string;
  source: "sessions" | "pulls";
  search: {
    label: string;
    title: string;
    placeholder: string;
    example: string;
  };
}

const sessionView = {
  label: "sessions",
  source: "sessions",
  search: {
    label: "search sessions",
    title: 'filter · profile · 2d · "phrase" · 10 newest',
    placeholder: "filter sessions",
    example: 'codex 2d "phrase" 10',
  },
} as const;

export const views: Record<ListView, ViewSpec> = {
  sessions: { ...sessionView, layout: "tree", empty: "no sessions" },
  groups: { ...sessionView, layout: "groups", empty: "no groups yet" },
  archived: { ...sessionView, layout: "tree", empty: "nothing archived" },
  pulls: {
    layout: "pulls",
    label: "opened pull requests",
    empty: "no opened pull requests",
    source: "pulls",
    search: {
      label: "search pull requests",
      title: "filter or open PR by URL",
      placeholder: "filter PRs",
      example: "",
    },
  },
};

export type IsOpen = (key: string) => boolean;

export function isOpen(folds: Map<string, boolean>, key: string) {
  return folds.get(key) ?? key.startsWith("pull:");
}

export const folderKey = (name: string) => `category:${name}`;

export const tints = [
  "slate",
  "none",
  "purple",
  "blue",
  "cyan",
  "green",
  "yellow",
  "orange",
  "red",
] as const;
export type Tint = (typeof tints)[number];

export interface Shelf extends Categories {
  categorized: boolean;
  /** the filter the list starts with */
  filter: string;
}

export interface TreeRow {
  session: SessionInfo;
  depth: number;
  /** hidden or shown under this row */
  descendants: SessionInfo[];
  open: boolean;
}

export interface Section {
  key: (typeof buckets)[number];
  rows: TreeRow[];
}

const buckets = ["active", "today", "yesterday", "earlier"] as const;

export interface CategoryBlock {
  name: string;
  members: SessionInfo[];
  rows: TreeRow[];
  updatedAt: number;
}

export interface Listing {
  categories: CategoryBlock[];
  rows: TreeRow[];
  /** sessions in the view before the filter, collapsed children not counted */
  total: number;
  shown: number;
}

const empty: Shelf = { categorized: false, categories: {}, categoryColors: {}, filter: "" };

export function shelfKey(remote: string) {
  return `pan.sidebar.${remote || "local"}`;
}

export function readShelf(remote: string): Shelf {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(shelfKey(remote)) ?? "null");
    if (!raw || typeof raw !== "object") {
      return empty;
    }
    const saved = { ...empty, colors: {}, ...raw };
    return { ...saved, categoryColors: saved.colors };
  } catch {
    return empty;
  }
}

export function writeShelf(remote: string, shelf: Shelf) {
  const { categorized, filter } = shelf;
  localStorage.setItem(shelfKey(remote), JSON.stringify({ categorized, filter }));
}

export const categoryNames = (shelf: Shelf) => [...new Set(Object.values(shelf.categories))];

function inView(view: ListView, session: SessionInfo) {
  return !session.ephemeral && (view === "archived" ? session.archived : !session.archived);
}

export function filtered(sessions: SessionInfo[], view: ListView, filter: string, now: number) {
  const parsed = parseFilter(filter, knownSources(sessions));
  const matched = sessions.filter((s) => inView(view, s) && sessionMatches(parsed, s, now));
  return parsed.limit === null ? matched : newestTrees(matched, parsed.limit);
}

function walk(
  session: SessionInfo,
  children: Map<string, SessionInfo[]>,
  open: IsOpen,
  depth: number,
  seen: Set<string>,
): TreeRow[] {
  seen.add(session.id);
  const descendants = descendantsOf(session.id, children);
  const self = { session, depth, descendants, open: open(session.id) };
  if (!self.open) {
    return [self];
  }
  const under = (children.get(session.id) ?? []).filter((c) => !seen.has(c.id));
  return [self, ...under.flatMap((c) => walk(c, children, open, depth + 1, seen))];
}

export function tree(sessions: SessionInfo[], open: IsOpen, roots = rootsOf(sessions)) {
  const children = Map.groupBy(sessions, (s) => s.parentId ?? "");
  const seen = new Set<string>();
  return roots.flatMap((s) => walk(s, children, open, 0, seen));
}

interface ListSpec {
  sessions: SessionInfo[];
  view: ListView;
  filter: string;
  shelf: Shelf;
  open: IsOpen;
  now: number;
}

function folders(rows: TreeRow[], shelf: Shelf) {
  let name = "";
  const placed = Map.groupBy(rows, (row) => {
    if (row.depth === 0) {
      name = shelf.categories[row.session.id] ?? "";
    }
    return name;
  });
  const categories = [...placed]
    .filter(([category]) => category)
    .map(([category, items]) => {
      const members = items.filter((row) => row.depth === 0).map((row) => row.session);
      return {
        name: category,
        members,
        rows: items,
        updatedAt: Math.max(...members.map((m) => m.updatedAt)),
      };
    })
    .toSorted((a, b) => b.updatedAt - a.updatedAt);
  return { categories, rows: placed.get("") ?? [] };
}

export function listing({ sessions, view, filter, shelf, open, now }: ListSpec): Listing {
  const rows = tree(filtered(sessions, view, filter, now), open);
  const total = filter
    ? tree(
        sessions.filter((s) => inView(view, s)),
        open,
      ).length
    : rows.length;
  const counts = { total, shown: rows.length };
  if (!shelf.categorized || view !== "sessions") {
    return { categories: [], rows, ...counts };
  }
  return { ...folders(rows, shelf), ...counts };
}

function bucket(session: SessionInfo, now: number): Section["key"] {
  if (["running", "waiting", "starting"].includes(session.state)) {
    return "active";
  }
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  if (session.updatedAt >= midnight) {
    return "today";
  }
  return session.updatedAt >= midnight - 86_400_000 ? "yesterday" : "earlier";
}

/** Top-level rows by age (working ones first), each keeping its open sub-rows under it. */
export function sectioned(rows: TreeRow[], now: number): Section[] {
  const found = new Map<Section["key"], TreeRow[]>();
  let key: Section["key"] = "earlier";
  for (const row of rows) {
    if (row.depth === 0) {
      key = bucket(row.session, now);
    }
    const list = found.get(key) ?? [];
    list.push(row);
    found.set(key, list);
  }
  return buckets.flatMap((name) => {
    const list = found.get(name);
    return list ? [{ key: name, rows: list }] : [];
  });
}

/** Groups with an unarchived session, matching the filter, newest first. */
export function visibleGroups(
  groups: Group[],
  sessions: SessionInfo[],
  filter: string,
  now: number,
) {
  const parsed = parseFilter(filter, knownSources(sessions));
  const active = sessions.filter((s) => !s.ephemeral && !s.archived);
  const ids = new Set(active.map((s) => s.id));
  return groups
    .filter((g) => g.sessionIds.some((id) => ids.has(id)) && groupMatches(parsed, g, active, now))
    .toSorted((a, b) => b.createdAt - a.createdAt)
    .slice(0, parsed.limit ?? undefined);
}

export function isRoot(sessions: SessionInfo[], id: string) {
  const parentId = sessions.find((s) => s.id === id)?.parentId;
  return !parentId || !sessions.some((s) => s.id === parentId);
}

interface Destination {
  name: string | null;
  color?: Tint;
}

/** Puts root sessions in `name` (null takes them out); returns the shelf and how many moved. */
export function fileUnder(
  shelf: Shelf,
  sessions: SessionInfo[],
  ids: string[],
  { name, color }: Destination,
) {
  const roots = ids.filter((id) => isRoot(sessions, id));
  const moved = new Set(roots);
  const kept = Object.entries(shelf.categories).filter(([id]) => !moved.has(id));
  const added = name ? roots.map((id) => [id, name]) : [];
  const categories = Object.fromEntries([...kept, ...added]);
  const names = new Set(Object.values(categories));
  const colors = Object.entries(shelf.categoryColors).filter(([key]) => names.has(key));
  if (name && color && !categoryNames(shelf).includes(name)) {
    colors.push([name, color]);
  }
  return {
    shelf: {
      ...shelf,
      categories,
      categoryColors: Object.fromEntries(colors),
      categorized: Boolean(name) || shelf.categorized,
    },
    count: roots.length,
  };
}

/** Renames a category; an existing name merges them. */
export function renameCategory(shelf: Shelf, from: string, to: string): Shelf {
  const categories = Object.fromEntries(
    Object.entries(shelf.categories).map(([id, name]) => [id, name === from ? to : name]),
  );
  const colors = Object.fromEntries(
    Object.entries(shelf.categoryColors).filter(([key]) => key !== from),
  );
  const color = shelf.categoryColors[from];
  if (
    color &&
    Object.hasOwn(shelf.categoryColors, from) &&
    (from === to || !categoryNames(shelf).includes(to))
  ) {
    return { ...shelf, categories, categoryColors: { ...colors, [to]: color } };
  }
  return { ...shelf, categories, categoryColors: colors };
}

export function tint(shelf: Shelf, name: string) {
  return tints.find((color) => color === shelf.categoryColors[name]) ?? "slate";
}

export function skipCategoryIds(shelf: Shelf, sessions: SessionInfo[]) {
  const skip = new Set(Object.keys(shelf.categories));
  const listed = new Set(sessions.map((s) => s.id));
  for (const session of sessions) {
    if (session.parentId && listed.has(session.parentId)) {
      skip.add(session.id);
    }
  }
  return skip;
}

export function applyCurated(shelf: Shelf, sessions: SessionInfo[], entries: CurateEntry[]) {
  const known = new Map(categoryNames(shelf).map((n) => [n.toLowerCase(), n]));
  const skip = skipCategoryIds(shelf, sessions);
  const created: string[] = [];
  const placed = entries.flatMap(({ id, category }) => {
    if (!category || skip.has(id)) {
      return [];
    }
    const key = category.toLowerCase();
    if (!known.has(key)) {
      known.set(key, category);
      created.push(category);
    }
    return [[id, known.get(key) ?? category] as const];
  });
  const categories = { ...shelf.categories, ...Object.fromEntries(placed) };
  return { shelf: { ...shelf, categories }, placed: placed.length, created };
}

/** Nearest session outside `removed`, below then above `current`. */
export function neighbour(order: string[], current: string, removed: Set<string>) {
  const at = Math.max(0, order.indexOf(current));
  return (
    order.slice(at + 1).find((id) => !removed.has(id)) ??
    order.slice(0, at).findLast((id) => !removed.has(id)) ??
    ""
  );
}

export function ancestors(sessions: SessionInfo[], id: string) {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const found: string[] = [];
  let parent = byId.get(id)?.parentId;
  while (parent && byId.has(parent) && !found.includes(parent)) {
    found.push(parent);
    parent = byId.get(parent)?.parentId;
  }
  return found;
}

/** The list filter a `/filter` line sets (null keeps it), and the saved default after it. */
export function parseFilterArgs(args: string, saved: string) {
  const change = filterChange(args);
  return {
    filter: change.filter ?? null,
    saved: change.defaultFilter === undefined ? saved : (change.defaultFilter ?? ""),
  };
}

export function percent(session: SessionInfo) {
  const { context } = session;
  return context?.windowTokens
    ? Math.round((100 * context.usedTokens) / context.windowTokens)
    : null;
}
