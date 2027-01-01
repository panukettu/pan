import { expect, test } from "bun:test";
import { pathToFileURL } from "node:url";

import {
  type ActionEnvelope,
  type ChatAction,
  chatReducer,
  type ChatState,
  MessageKind,
  type SessionState,
} from "@microsoft/agent-host-protocol";
import { AhpClient } from "@microsoft/agent-host-protocol/client";
import { WebSocketTransport } from "@microsoft/agent-host-protocol/ws";

import { ActionType as A, ToolCallConfirmationReason } from "../src/ahp/enums.ts";
import { startHost, until } from "./host.ts";

const channel = "ahp-session:/chosen";
const clientId = "vscode";

async function dial(port: number, onAction: (envelope: ActionEnvelope) => void) {
  const url = `ws://127.0.0.1:${port}/ahp?tkn=vscode`;
  const client = new AhpClient(await WebSocketTransport.connect(url), { requestTimeoutMs: 3000 });
  client.connect();
  const observe = async () => {
    for await (const { event } of client.events()) {
      if (event.type === "action") onAction(event.params);
    }
  };
  void observe();
  return client;
}

async function subscribe<T>(client: AhpClient, uri: string) {
  return (await client.subscribe(uri)).result.snapshot!.state as T;
}

/** Each turn as VS Code shows it: the prompt, and the reply's text. */
function turns({ turns: all }: ChatState) {
  return all.map(({ message, responseParts }) => [
    message.text,
    responseParts.flatMap((part) => (part.kind === "markdown" ? [part.content] : [])).join(""),
  ]);
}

test("a VS Code turn waits for its approval, and a dropped editor catches up once", async () => {
  await using host = startHost();
  let chat: ChatState | undefined;
  let lastSeenServerSeq = 0;
  const apply = (envelope: ActionEnvelope) => {
    expect(envelope.serverSeq).toBeGreaterThan(lastSeenServerSeq);
    lastSeenServerSeq = envelope.serverSeq;
    if (chat && envelope.channel === chat.resource) {
      chat = chatReducer(chat, envelope.action as ChatAction);
    }
  };
  let client = await dial(host.port, apply);
  await client.initialize({ clientId, protocolVersions: ["1.0.0"] });
  const workingDirectories = [pathToFileURL(host.home).href];
  await client.request("createSession", { channel, provider: "codex", workingDirectories });
  const uri = (await subscribe<SessionState>(client, channel)).defaultChat!;
  chat = await subscribe<ChatState>(client, uri);

  const turnId = crypto.randomUUID();
  const message = { text: "PERMIT rm build", origin: { kind: MessageKind.User } };
  const startedAt = new Date().toISOString();
  client.dispatch(uri, { type: A.ChatTurnStarted, turnId, startedAt, message });
  await until(() => JSON.stringify(chat).includes("rm -rf build"), "the approval");
  expect(await host.pan.pending()).toHaveLength(1);
  const confirmed = ToolCallConfirmationReason.UserAction;
  const approval = { turnId, toolCallId: "p1", approved: true, confirmed } as const;
  client.dispatch(uri, { type: A.ChatToolCallConfirmed, ...approval });
  await until(() => chat!.turns.length, "the reply");
  const first = ["PERMIT rm build", "codex heard: PERMIT rm build (allow)"];
  expect(turns(chat)).toEqual([first]);
  expect(host.world.opened.map((open) => open.cwd)).toEqual([host.home]);

  await client.shutdown();
  const [session] = await host.pan.sessions();
  await host.pan.send({ ids: [session!.id], text: "FAST elsewhere" });
  client = await dial(host.port, apply);
  const subscriptions = [channel, uri];
  const missed = await client.reconnect({ clientId, lastSeenServerSeq, subscriptions });
  if (missed.type === "replay") missed.actions.forEach(apply);
  const both = [first, ["FAST elsewhere", "codex heard: FAST elsewhere"]];
  expect(turns(chat)).toEqual(both);
  expect(turns(await subscribe<ChatState>(client, uri))).toEqual(both);
  expect(host.sent()).toEqual(["PERMIT rm build", "FAST elsewhere"]);
  await client.shutdown();
});
