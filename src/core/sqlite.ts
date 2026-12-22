import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";

/**
 * Opens another program's SQLite store for reading. A WAL store no process has open has no `-wal` file, and
 * SQLite then reads it only as immutable.
 */
export function openReadOnly(path: string) {
  const idle = !existsSync(`${path}-wal`);
  return new Database(idle ? `${pathToFileURL(path).href}?immutable=1` : path, { readonly: true });
}
