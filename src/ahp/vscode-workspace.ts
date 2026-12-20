import { statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { wire } from "../shared/wire.ts";
import { filePath } from "./fs.ts";

interface WindowState {
  folder?: string;
  workspaceIdentifier?: { configURIPath?: string };
}

interface Storage {
  windowsState?: { lastActiveWindow?: WindowState };
}

interface Folder {
  path?: string;
  uri?: string;
}

interface WorkspaceFile {
  folders?: Folder[];
}

export function vscodeUserDirectory() {
  if (process.platform === "darwin") {
    return path.join(homedir(), "Library", "Application Support", "Code", "User");
  }
  if (process.platform === "win32") {
    const appData = process.env["APPDATA"];
    return appData ? path.join(appData, "Code", "User") : undefined;
  }
  const config = process.env["XDG_CONFIG_HOME"] || path.join(homedir(), ".config");
  return path.join(config, "Code", "User");
}

function storagePath() {
  const user = vscodeUserDirectory();
  return user && path.join(user, "globalStorage", "storage.json");
}

function directory(folder: Folder, base?: string) {
  try {
    const dir = base && folder.path ? path.resolve(base, folder.path) : filePath(folder.uri ?? "");
    return statSync(dir).isDirectory() ? [pathToFileURL(dir).href] : [];
  } catch {
    return [];
  }
}

async function workspaceFolders(uri?: string) {
  if (!uri) {
    return undefined;
  }
  const file = filePath(uri);
  if (!file.endsWith(".code-workspace") || !statSync(file).isFile()) {
    return undefined;
  }
  const { folders } = wire<WorkspaceFile>(Bun.JSONC.parse(await Bun.file(file).text()));
  const base = path.dirname(file);
  const roots = folders?.flatMap((folder) => directory(folder, base));
  return roots?.length ? roots : undefined;
}

async function lastActiveWindow(storage = storagePath()): Promise<WindowState> {
  if (!storage) {
    return {};
  }
  const data = wire<Storage>(await Bun.file(storage).json());
  return data.windowsState?.lastActiveWindow ?? {};
}

export async function vscodeWorkspace(storage?: string) {
  try {
    const { folder, workspaceIdentifier } = await lastActiveWindow(storage);
    const dirs = folder ? directory({ uri: folder }) : [];
    return dirs.length ? dirs : await workspaceFolders(workspaceIdentifier?.configURIPath);
  } catch {
    return undefined;
  }
}
