import { useCallback, useEffect, useState } from "react";

import type { PermissionMode, StartAgent } from "../src/client/client.ts";
import {
  type DraftAttachment,
  EMPTY_DRAFT,
  type SavedDraft,
  savedDrafts,
} from "../src/shared/drafts.ts";
import { imageType } from "../src/shared/images.ts";
import type { Store } from "./composer-types.ts";
import type { Workspace } from "./desk.ts";

export const MODES: PermissionMode[] = ["ask", "auto", "full"];
const HISTORY_MAX = 200;
const PATH = /^\/(?:[^/]+\/|[^/]+\.)/u;
const UNESCAPED_SPACE = /(?<!\\)\s+/u;

/** `model@effort`, either part optional; empty when neither is set. */
export function agentLabel({ model, effort }: Omit<StartAgent, "profile">) {
  return [model, effort && `@${effort}`].filter(Boolean).join("");
}

function useHistory() {
  const [lines, setLines] = useState<string[]>([]);
  const remember = useCallback((text: string) => {
    const line = text.trim();
    if (line) {
      setLines((previous) =>
        [line, ...previous.filter((entry) => entry !== line)].slice(0, HISTORY_MAX),
      );
    }
  }, []);
  return { lines, remember };
}

function loadDrafts(key: string): Store["drafts"] {
  try {
    return savedDrafts(JSON.parse(localStorage.getItem(key) ?? "{}"));
  } catch {
    return {};
  }
}

function persist(key: string, drafts: Store["drafts"]) {
  const saved = savedDrafts(drafts);
  if (Object.keys(saved).length) {
    localStorage.setItem(key, JSON.stringify(saved));
  } else {
    localStorage.removeItem(key);
  }
}

function editDraft(all: Store["drafts"], key: string, next: SavedDraft) {
  const { [key]: previous, ...updated } = all;
  if (next === previous) {
    return all;
  }
  return next.text ? { ...updated, [key]: next } : updated;
}

export function useStore(desk: Workspace): Store {
  const { remote } = desk.snapshot();
  const storage = remote ? `pan.drafts.remote:${remote}` : "pan.drafts.local";
  const [drafts, setDrafts] = useState(() => loadDrafts(storage));
  useEffect(() => {
    try {
      persist(storage, drafts);
    } catch (error) {
      desk.report(error);
    }
  }, [desk, storage, drafts]);
  const [agents, setAgents] = useState<StartAgent[] | null>(null);
  const { lines, remember } = useHistory();
  const edit = useCallback(
    (key: string, change: (entry: SavedDraft) => SavedDraft) =>
      setDrafts((all) => editDraft(all, key, change(all[key] ?? EMPTY_DRAFT))),
    [],
  );
  return { drafts, edit, lines, remember, agents, setAgents };
}

function decode(path: string) {
  try {
    return decodeURI(path);
  } catch {
    return path;
  }
}

/** Pasted text that is only absolute file paths, split on unescaped spaces; null otherwise. */
export function pastedPaths(text: string) {
  const parts = text
    .trim()
    .split(UNESCAPED_SPACE)
    .map((part) => decode(part.replace(/^file:\/\//u, "").replaceAll(String.raw`\ `, " ")));
  if (!parts.every((part) => PATH.test(part))) {
    return null;
  }
  return parts;
}

export function fromPath(path: string): DraftAttachment {
  return {
    kind: imageType(path) ? "image" : "file",
    path,
    name: path.slice(path.lastIndexOf("/") + 1),
  };
}

async function dataUrl(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("load", () =>
      typeof reader.result === "string"
        ? resolve(reader.result)
        : reject(new Error("unreadable attachment")),
    );
    reader.addEventListener("error", () =>
      reject(reader.error ?? new Error("unreadable attachment")),
    );
    reader.readAsDataURL(file);
  });
}

function imageName(file: File, index: number) {
  if (file.name && imageType(file.name)) {
    return file.name;
  }
  const extension = file.type.split("/")[1]?.replace("jpeg", "jpg") ?? "png";
  return `pasted-${Date.now()}-${index}.${extension}`;
}

function isImage(file: File) {
  return file.type.startsWith("image/") || Boolean(imageType(file.name));
}

/** The host path of a dropped file where the webview exposes one (WebKit doesn't). */
function filePath(file: File) {
  const path: unknown = Reflect.get(file, "path");
  return typeof path === "string" && path.startsWith("/") ? path : "";
}

export async function saveFiles(desk: Workspace, files: File[]) {
  return Promise.all(
    files.map(async (file, index): Promise<DraftAttachment> => {
      const source = filePath(file);
      if (source) {
        return fromPath(source);
      }
      const kind = isImage(file) ? "image" : "file";
      const name = kind === "image" ? imageName(file, index) : file.name;
      const data = await dataUrl(file);
      const path = await desk.api.saveAttachment({ name, data, kind });
      return { kind, path, name, ...(kind === "image" && { preview: data }) };
    }),
  );
}
