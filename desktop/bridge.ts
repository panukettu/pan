import type { RPCSchema } from "electrobun";

import type { PanApi, PanClient, PanEvent, PendingPrompt } from "../src/client/client.ts";
import type { Categories, CategoryPatch } from "../src/shared/categories.ts";
import type { PullRequestAlert } from "../src/types.ts";
import type { Command, KeyFile, SaveKeys } from "./keys.ts";
import type { UpdateSnapshot, UpdateTarget } from "./updater.ts";

export interface Attachment {
  kind: "file" | "image";
  name: string;
  data: string;
}
export interface OpenTarget {
  kind: "editor" | "terminal";
  terminal?: string;
  id: string;
  cwd: string;
}
export const appIcons = [
  { id: "primary", label: "counterform" },
  { id: "secondary", label: "classic pixel pan" },
  { id: "tertiary", label: "swiss" },
] as const;
export type AppIcon = (typeof appIcons)[number]["id"];

interface Native {
  categories: (patch?: CategoryPatch) => Promise<Categories>;
  hostLatency: () => Promise<number | null>;
  connect: PanApi["profiles"];
  saveAttachment: (image: Attachment) => Promise<string>;
  copyText: (text: string) => Promise<void>;
  openLink: (url: string) => Promise<void>;
  reveal: (path: string) => Promise<void>;
  openTarget: (target: OpenTarget) => Promise<void>;
  checkUpdates: () => Promise<UpdateSnapshot>;
  applyUpdate: (target: UpdateTarget) => Promise<UpdateSnapshot>;
  appIcon: (icon?: AppIcon) => Promise<AppIcon>;
}
type Actions = Omit<
  PanApi,
  "wait" | "terminal" | "mcpTools" | "mcpCall" | "previewPrune" | "showReview"
> &
  Native;
export type DesktopApi = Actions & Pick<PanClient, "subscribe">;

export type PromptTarget = Pick<PendingPrompt, "id" | "sessionId" | "at">;
export type NotificationTarget = PromptTarget | PullRequestAlert;
export interface Waiting {
  prompts: PromptTarget[];
  notify: boolean;
}

export function samePrompt(a: PromptTarget, b: PromptTarget) {
  return a.sessionId === b.sessionId && a.id === b.id && a.at === b.at;
}

declare global {
  interface WindowEventMap {
    "pan-open-notification": CustomEvent<NotificationTarget>;
  }
}

export function openNotification(detail: NotificationTarget) {
  globalThis.dispatchEvent(new CustomEvent("pan-open-notification", { detail }));
}

type Requests = {
  [Method in keyof Actions]: {
    params: Method extends "interrupt"
      ? Parameters<Actions[Method]>
      : Parameters<Actions[Method]>[0];
    response: Awaited<ReturnType<Actions[Method]>>;
  };
};

export interface Bridge {
  bun: RPCSchema<{
    messages: { title: string; pullAlerts: PullRequestAlert[]; waiting: Waiting | null };
    requests: Requests & {
      readKeys: { params: undefined; response: KeyFile };
      saveKeys: { params: SaveKeys; response: KeyFile };
      folder: { params: string; response: string };
      project: { params: undefined; response: { cwd: string; remote: string } };
    };
  }>;
  webview: RPCSchema<{
    messages: { event: PanEvent; command: Command; openNotification: NotificationTarget };
  }>;
}

export function webLink(url: string) {
  return URL.canParse(url) && ["https:", "http:"].includes(new URL(url).protocol);
}

const SOURCE =
  /^(?:vscode:\/\/file|file:\/\/)?(?<path>\/[^?#]+)(?:#L(?<line>\d+)(?:C(?<column>\d+))?)?$/iu;

export function sourceLocation(href: string) {
  const match = SOURCE.exec(href)?.groups;
  if (!match?.["path"]) {
    return null;
  }
  try {
    const path = decodeURIComponent(match["path"]);
    if (/^(?:\/\/)|[\\\p{Cc}]/u.test(path)) {
      return null;
    }
    return [path, match["line"], match["column"]].filter(Boolean).join(":");
  } catch {
    return null;
  }
}
