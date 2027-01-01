import { useCallback, useEffect, useLayoutEffect, useState } from "react";
import { flushSync } from "react-dom";

import type { PermissionMode, StartAgent } from "../src/client/client.ts";
import {
  type DraftAttachment,
  EMPTY_DRAFT,
  type SavedDraft,
  savedDrafts,
} from "../src/shared/drafts.ts";
import { imageType } from "../src/shared/images.ts";
import { editDraft, follow, pack, unpack } from "./composer-held.ts";
import type { Drafts, Store } from "./composer-types.ts";
import type { Workspace } from "./desk.ts";

export const MODES: PermissionMode[] = ["ask", "auto", "full"];
const HISTORY_MAX = 200;
const PATH = /^\/(?:[^/]+\/|[^/]+\.)/u;
/** A pasted word: a backslash-escaped character, a quoted run, or anything but whitespace, quotes and backslashes. */
const WORD = /(?:\\.|'[^']*'|"[^"]*"|[^\s\\'"])+/gu;
const QUOTED = /'(?<single>[^']*)'|"(?<double>[^"]*)"|\\(?<escaped>.)/gu;
/** What the host saves as an image; any other type is attached as a file. */
const RASTER = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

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

function storageKey(remote: string) {
  return remote ? `pan.drafts.remote:${remote}` : "pan.drafts.local";
}

function restoreDrafts(key: string, previous: string | null) {
  if (previous === null) {
    localStorage.removeItem(key);
  } else {
    localStorage.setItem(key, previous);
  }
}

export function appendReview(store: Store, desk: Workspace, text: string, clear: () => void) {
  const { remote, selected } = desk.snapshot();
  const current = store.drafts[selected] ?? EMPTY_DRAFT;
  const entry = { ...current, text: [current.text, text].filter(Boolean).join("\n\n") };
  const drafts = editDraft(store.drafts, selected, entry);
  const key = storageKey(remote);
  const previous = localStorage.getItem(key);
  persist(key, pack({ ...store, drafts }), selected);
  try {
    clear();
  } catch (error) {
    restoreDrafts(key, previous);
    throw error;
  }
  store.edit(selected, () => entry);
}

function persist(key: string, drafts: Store["drafts"], required?: string) {
  const saved = savedDrafts(drafts);
  if (required !== undefined && !Object.hasOwn(saved, required)) {
    throw new Error("review exceeds draft limit");
  }
  if (Object.keys(saved).length) {
    localStorage.setItem(key, JSON.stringify(saved));
  } else {
    localStorage.removeItem(key);
  }
}

export function useStore(desk: Workspace): Store {
  const { remote } = desk.snapshot();
  const storage = storageKey(remote);
  const [state, setState] = useState<Drafts>(() => unpack(loadDrafts(storage)));
  const { drafts, sending, kept } = state;
  useEffect(() => {
    try {
      persist(storage, pack({ drafts, sending, kept }));
    } catch (error) {
      desk.report(error);
    }
  }, [desk, storage, drafts, sending, kept]);
  const [agents, setAgents] = useState<StartAgent[] | null>(null);
  useLayoutEffect(
    () =>
      desk.onLaunch((id) => {
        const { cwd } = desk.snapshot();
        flushSync(() => setState((current) => follow(current, id, { cwd, agents })));
      }),
    [desk, agents],
  );
  const { lines, remember } = useHistory();
  const edit = useCallback(
    (key: string, change: (entry: SavedDraft) => SavedDraft) =>
      setState((current) => ({
        ...current,
        drafts: editDraft(current.drafts, key, change(current.drafts[key] ?? EMPTY_DRAFT)),
      })),
    [],
  );
  return { ...state, update: setState, edit, lines, remember, agents, setAgents };
}

function decode(path: string) {
  try {
    return decodeURI(path);
  } catch {
    return path;
  }
}

function unquoted(word: string) {
  return word.replaceAll(QUOTED, (_, single, double, escaped) =>
    String(single ?? double ?? escaped),
  );
}

/** Pasted text that is only absolute file paths, split on unquoted, unescaped spaces; null otherwise. */
export function pastedPaths(text: string) {
  const parts = (text.trim().match(WORD) ?? []).map((word) =>
    decode(unquoted(word).replace(/^file:\/\//u, "")),
  );
  if (!parts.length || !parts.every((part) => PATH.test(part))) {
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
  return RASTER.has(file.type) || Boolean(imageType(file.name));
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
