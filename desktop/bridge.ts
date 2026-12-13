import type { RPCSchema } from "electrobun";

import type { PanApi, PanClient, PanEvent } from "../src/client/client.ts";
import type { Command, KeyFile, SaveKeys } from "./keys.ts";

export interface Attachment {
  name: string;
  data: string;
}
export interface OpenTarget {
  kind: "editor" | "terminal" | "rex";
  id: string;
  cwd: string;
}
interface Native {
  connect: PanApi["profiles"];
  saveImage: (image: Attachment) => Promise<string>;
  copyText: (text: string) => Promise<void>;
  reveal: (path: string) => Promise<void>;
  openTarget: (target: OpenTarget) => Promise<void>;
}
type Actions = Omit<PanApi, "wait" | "terminal"> & Native;
export type DesktopApi = Actions & Pick<PanClient, "subscribe">;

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
    messages: { openLink: string; title: string; waiting: boolean };
    requests: Requests & {
      readKeys: { params: undefined; response: KeyFile };
      saveKeys: { params: SaveKeys; response: KeyFile };
      folder: { params: string; response: string };
      project: { params: undefined; response: { cwd: string; remote: string } };
    };
  }>;
  webview: RPCSchema<{ messages: { event: PanEvent; command: Command } }>;
}

export function webLink(url: string) {
  return URL.canParse(url) && ["https:", "http:"].includes(new URL(url).protocol);
}
