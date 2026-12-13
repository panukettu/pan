import { useCallback, useState } from "react";

import type { PermissionMode, StartAgent } from "../src/client/client.ts";
import { imageType } from "../src/shared/images.ts";
import type { DraftEntry, Picture, Store } from "./composer-types.ts";
import type { Workspace } from "./desk.ts";

export const EMPTY: DraftEntry = { text: "", images: [] };
export const MODES: PermissionMode[] = ["ask", "auto", "full"];
const HISTORY_MAX = 200;
const PATH = /^\/./u;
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

/** Drafts per target, prompts and commands sent this run (newest first, memory only), and the launch choices. */
export function useStore(): Store {
  const [drafts, setDrafts] = useState<Record<string, DraftEntry>>({});
  const [chosen, setChosen] = useState<PermissionMode | null>(null);
  const [agents, setAgents] = useState<StartAgent[] | null>(null);
  const { lines, remember } = useHistory();
  const edit = useCallback(
    (key: string, change: (entry: DraftEntry) => DraftEntry) =>
      setDrafts((all) => ({ ...all, [key]: change(all[key] ?? EMPTY) })),
    [],
  );
  return { drafts, edit, lines, remember, chosen, setChosen, agents, setAgents };
}

function decode(path: string) {
  try {
    return decodeURI(path);
  } catch {
    return path;
  }
}

/** Pasted text that is only absolute image paths, split on unescaped spaces; null otherwise. */
export function imagePaths(text: string) {
  const parts = text
    .trim()
    .split(UNESCAPED_SPACE)
    .map((part) => decode(part.replace(/^file:\/\//u, "").replaceAll(String.raw`\ `, " ")));
  if (!parts[0] || !parts.every((part) => PATH.test(part) && imageType(part))) {
    return null;
  }
  return parts;
}

export function fromPath(path: string): Picture {
  return { path, name: path.slice(path.lastIndexOf("/") + 1), preview: "" };
}

async function dataUrl(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("load", () =>
      typeof reader.result === "string"
        ? resolve(reader.result)
        : reject(new Error("unreadable image")),
    );
    reader.addEventListener("error", () => reject(reader.error ?? new Error("unreadable image")));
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

/** Non-image files: their paths, and the names of those without one. */
export function otherFiles(files: File[]) {
  const others = files.filter((file) => !isImage(file));
  return {
    paths: others.map(filePath).filter(Boolean),
    missing: others.filter((file) => !filePath(file)).map((file) => file.name),
  };
}

/** Saves browser images where the host can read them. */
export async function saveImages(desk: Workspace, files: File[]) {
  return Promise.all(
    files.filter(isImage).map(async (file, index) => {
      const data = await dataUrl(file);
      const name = imageName(file, index);
      const path = await desk.api.saveImage({ name, data });
      return { path, name, preview: data };
    }),
  );
}
