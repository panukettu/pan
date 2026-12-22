import { Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** A writer can truncate its WAL between commits while keeping the shared-memory index open. */
export function openReadOnly(path: string) {
  const wal = statSync(`${path}-wal`, { throwIfNoEntry: false });
  const live = wal && (wal.size > 0 || existsSync(`${path}-shm`));
  const source = live ? path : `${pathToFileURL(path).href}?immutable=1`;
  return new Database(source, { readonly: true });
}
