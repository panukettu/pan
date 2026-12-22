import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import path from "node:path";

import type { Categories, CategoryPatch } from "../shared/categories.ts";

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

function initialized(db: Database) {
  return db.query("select 1 from sqlite_master where name = 'categories'").get() !== null;
}

function initialize(db: Database, seed: Partial<Categories>) {
  if (initialized(db)) {
    return;
  }
  db.run("create table categories (key text primary key, value text not null)");
  db.run("create table categoryColors (key text primary key, value text not null)");
  sync(db, {
    categories: Object.entries(seed.categories ?? {}),
    categoryColors: Object.entries(seed.categoryColors ?? {}),
  });
}

function open(file: string) {
  const db = new Database(file);
  db.run("pragma busy_timeout = 5000");
  return db;
}

export async function categoryStore(home: string) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const file = path.join(home, "categories.db");
  using db = open(file);
  if (!initialized(db)) {
    chmodSync(file, 0o600);
    const tui = Bun.file(path.join(home, "tui.json"));
    const seed: Partial<Categories> = (await tui.exists()) ? await tui.json() : {};
    db.transaction(initialize).immediate(db, seed);
  }
  return (patch?: CategoryPatch) => {
    using connection = open(file);
    const run = connection.transaction(sync);
    return patch ? run.immediate(connection, patch) : run(connection);
  };
}
