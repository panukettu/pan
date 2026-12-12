import type { RPCSchema } from "electrobun";

import type { PanClient, PanEvent } from "../src/client/client.ts";

type Actions = Pick<
  PanClient,
  "profiles" | "sessions" | "detail" | "start" | "send" | "interrupt" | "answer"
>;
export type DesktopApi = Actions & Pick<PanClient, "subscribe">;

type Requests = {
  [Method in keyof Actions]: {
    params: Parameters<Actions[Method]>[0];
    response: Awaited<ReturnType<Actions[Method]>>;
  };
};

export interface Bridge {
  bun: RPCSchema<{
    messages: { openLink: string };
    requests: Requests & {
      folder: { params: string; response: string };
      branch: { params: string; response: string };
      project: { params: undefined; response: string };
    };
  }>;
  webview: RPCSchema<{ messages: { event: PanEvent } }>;
}

export function webLink(url: string) {
  return URL.canParse(url) && ["https:", "http:"].includes(new URL(url).protocol);
}
