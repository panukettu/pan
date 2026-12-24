import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import path from "node:path";

import type { Categories, CategoryPatch } from "../shared/categories.ts";
import {
  type DraftSize,
  DRAFT_LIMITS,
  type DraftLimits,
  draftsWithinLimits,
  filledDrafts,
  type SavedDraft,
} from "../shared/drafts.ts";

export function clientHome(home: string, remote: string) {
  return remote ? path.join(home, "remote", `host-${encodeURIComponent(remote)}`) : home;
}

interface Row {
  key: string;
  value: string;
}

function read(db: Database, table: keyof Categories) {
  const rows = db.query<Row, []>(`select key, value from ${table}`).all();
  return Object.fromEntries(rows.map(({ key, value }) => [key, value]));
}

function update(db: Database, table: keyof Categories, patch: CategoryPatch) {
  const conflict = patch.importOnly ? "ignore" : "replace";
  const put = db.query(`insert or ${conflict} into ${table} values (?, ?)`);
  const remove = db.query(`delete from ${table} where key = ?`);
  for (const [key, value] of patch[table]) {
    if (value === null) {
      remove.run(key);
    } else {
      put.run(key, value);
    }
  }
}

function sync(db: Database, patch?: CategoryPatch): Categories {
  if (patch) {
    update(db, "categories", patch);
    update(db, "categoryColors", patch);
    db.run("delete from categoryColors where key not in (select value from categories)");
  }
  return { categories: read(db, "categories"), categoryColors: read(db, "categoryColors") };
}

interface Seed extends Partial<Categories> {
  drafts?: Record<string, SavedDraft>;
}

function hasTable(db: Database, table: string) {
  return db.query("select 1 from sqlite_master where name = ?").get(table) !== null;
}

function createCategories(db: Database, seed: Seed) {
  if (hasTable(db, "categories")) {
    return;
  }
  db.run("create table categories (key text primary key, value text not null)");
  db.run("create table categoryColors (key text primary key, value text not null)");
  sync(db, {
    categories: Object.entries(seed.categories ?? {}),
    categoryColors: Object.entries(seed.categoryColors ?? {}),
  });
}

/** Each draft as JSON. Saving a draft gives it a new `seq`, so the largest is the latest. */
function createDrafts(db: Database, seed: Seed) {
  if (hasTable(db, "drafts")) {
    return;
  }
  db.run(
    "create table drafts (seq integer primary key, key text not null unique, value text not null)",
  );
  const drafts = Object.entries(filledDrafts(Object.entries(seed.drafts ?? {})));
  saveDrafts(
    db,
    { put: drafts.map(([key, draft]) => [key, JSON.stringify(draft)]), remove: [] },
    DRAFT_LIMITS,
  );
}

function open(file: string) {
  const db = new Database(file);
  db.run("pragma busy_timeout = 5000");
  return db;
}

/** The database with `table` in it. The transaction that creates the table imports what tui.json held. */
async function prepare(home: string, table: string, create: typeof createDrafts) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const file = path.join(home, "categories.db");
  using db = open(file);
  if (!hasTable(db, table)) {
    chmodSync(file, 0o600);
    const tui = Bun.file(path.join(home, "tui.json"));
    const seed: Seed = (await tui.exists()) ? await tui.json() : {};
    db.transaction(create).immediate(db, seed);
  }
  return file;
}

export async function categoryStore(home: string) {
  const file = await prepare(home, "categories", createCategories);
  return (patch?: CategoryPatch) => {
    using connection = open(file);
    const run = connection.transaction(sync);
    return patch ? run.immediate(connection, patch) : run(connection);
  };
}

type DraftRow = [key: string, value: string];

export interface DraftPatch {
  put: DraftRow[];
  /** removed only while the row still holds this value */
  remove: DraftRow[];
}

/** Returns the rows dropped. */
function applyDraftLimits(db: Database, limits: DraftLimits) {
  const rows = readDrafts(db);
  const sizes = [...rows].map(([key, value]): DraftSize => ({ key, size: value.length }));
  const kept = new Set(draftsWithinLimits(sizes, limits));
  const dropped = new Map([...rows].filter(([key]) => !kept.has(key)));
  const drop = db.query("delete from drafts where key = ?");
  for (const key of dropped.keys()) {
    drop.run(key);
  }
  return dropped;
}

function readDrafts(db: Database) {
  const rows = db.query<Row, []>("select key, value from drafts order by seq").all();
  return new Map(rows.map(({ key, value }) => [key, value]));
}

function saveDrafts(db: Database, { put, remove }: DraftPatch, limits: DraftLimits) {
  const removal = db.query("delete from drafts where key = ? and value = ?");
  for (const row of remove) {
    removal.run(...row);
  }
  const rows = readDrafts(db);
  const held = new Map([...rows].filter(([key]) => put.some(([id]) => id === key)));
  const replacement = db.query("insert or replace into drafts (key, value) values (?, ?)");
  for (const row of put) {
    replacement.run(...row);
  }
  return { dropped: applyDraftLimits(db, limits), held };
}

export async function draftStore(home: string, limits = DRAFT_LIMITS) {
  const file = await prepare(home, "drafts", createDrafts);
  return {
    read: () => {
      using db = open(file);
      return readDrafts(db);
    },
    /** returns the rows dropped for the limits, and what the rows put held before */
    save: (patch: DraftPatch) => {
      using db = open(file);
      return db.transaction(saveDrafts).immediate(db, patch, limits);
    },
  };
}

export type DraftStore = Awaited<ReturnType<typeof draftStore>>;
