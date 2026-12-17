import type { CurateEntry, Group, SessionInfo } from "../src/client/client.ts";
import {
  descendantsOf,
  groupMatches,
  knownSources,
  newestTrees,
  parseFilter,
  rootsOf,
  sessionMatches,
} from "../src/shared/filter.ts";

export type ListView = "sessions" | "groups" | "archived";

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

/** Desktop-only list prefs, kept per host in localStorage. */
export interface Shelf {
  colors: Record<string, Tint>;
  categorized: boolean;
  /** root session id → its category; a category exists while a session is in it */
  categories: Record<string, string>;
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

const empty: Shelf = { categorized: false, categories: {}, colors: {}, filter: "" };

export function shelfKey(remote: string) {
  return `pan.sidebar.${remote || "local"}`;
}

export function readShelf(remote: string): Shelf {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(shelfKey(remote)) ?? "null");
    return raw && typeof raw === "object" ? { ...empty, ...raw } : empty;
  } catch {
    return empty;
  }
}

export function writeShelf(remote: string, shelf: Shelf) {
  localStorage.setItem(shelfKey(remote), JSON.stringify(shelf));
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
  open: Set<string>,
  depth: number,
  seen: Set<string>,
): TreeRow[] {
  seen.add(session.id);
  const descendants = descendantsOf(session.id, children, new Set(seen));
  const self = { session, depth, descendants, open: open.has(session.id) };
  if (!self.open) {
    return [self];
  }
  const under = (children.get(session.id) ?? []).filter((c) => !seen.has(c.id));
  return [self, ...under.flatMap((c) => walk(c, children, open, depth + 1, seen))];
}

export function tree(sessions: SessionInfo[], open: Set<string>, roots = rootsOf(sessions)) {
  const children = Map.groupBy(sessions, (s) => s.parentId ?? "");
  const seen = new Set<string>();
  return roots.flatMap((s) => walk(s, children, open, 0, seen));
}

interface ListSpec {
  sessions: SessionInfo[];
  view: ListView;
  filter: string;
  shelf: Shelf;
  open: Set<string>;
  now: number;
}

function folders(shown: SessionInfo[], roots: SessionInfo[], shelf: Shelf, open: Set<string>) {
  const placed = Map.groupBy(roots, (s) => shelf.categories[s.id] ?? "");
  const categories = [...placed]
    .filter(([name]) => name)
    .map(([name, members]) => ({
      name,
      members,
      rows: tree(shown, open, members),
      updatedAt: Math.max(...members.map((m) => m.updatedAt)),
    }))
    .toSorted((a, b) => b.updatedAt - a.updatedAt);
  return { categories, loose: placed.get("") ?? [] };
}

export function listing({ sessions, view, filter, shelf, open, now }: ListSpec): Listing {
  const shown = filtered(sessions, view, filter, now);
  const total = tree(
    sessions.filter((s) => inView(view, s)),
    open,
  ).length;
  const roots = rootsOf(shown);
  if (!shelf.categorized || view !== "sessions") {
    const rows = tree(shown, open, roots);
    return { categories: [], rows, total, shown: rows.length };
  }
  const { categories, loose } = folders(shown, roots, shelf, open);
  const rows = tree(shown, open, loose);
  const count = categories.reduce((sum, c) => sum + c.rows.length, rows.length);
  return { categories, rows, total, shown: count };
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
  const colors = Object.entries(shelf.colors).filter(([key]) => names.has(key));
  if (name && color && !categoryNames(shelf).includes(name)) {
    colors.push([name, color]);
  }
  return {
    shelf: {
      ...shelf,
      categories,
      colors: Object.fromEntries(colors),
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
  const colors = Object.fromEntries(Object.entries(shelf.colors).filter(([key]) => key !== from));
  const color = shelf.colors[from];
  if (
    color &&
    Object.hasOwn(shelf.colors, from) &&
    (from === to || !categoryNames(shelf).includes(to))
  ) {
    return { ...shelf, categories, colors: { ...colors, [to]: color } };
  }
  return { ...shelf, categories, colors };
}

export function tint(shelf: Shelf, name: string) {
  return tints.find((color) => color === shelf.colors[name]) ?? "slate";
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

/** `--set-default X`, `--clear-default`, `--clear`, or a filter. */
export function parseFilterArgs(args: string, saved: string) {
  const text = args.trim();
  if (text === "--clear") {
    return { filter: "", saved: "" };
  }
  if (text === "--clear-default") {
    return { filter: null, saved: "" };
  }
  const set = /^--set-default\s*(?<rest>.*)$/su.exec(text)?.groups?.["rest"];
  if (set !== undefined) {
    return { filter: set.trim(), saved: set.trim() };
  }
  return { filter: text, saved };
}

export function percent(session: SessionInfo) {
  const { context } = session;
  return context?.windowTokens
    ? Math.round((100 * context.usedTokens) / context.windowTokens)
    : null;
}
