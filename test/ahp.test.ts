import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdir, symlink } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  type ActionType,
  type CreateSessionParams,
  type SessionActiveClient,
  type ToolCallResult,
  MessageKind,
  chatReducer,
  type ChatState,
  type ChatAction,
  type Message,
  type ActionEnvelope,
} from "@microsoft/agent-host-protocol";
import {
  AhpClient,
  AhpStateMirror,
  type SubscriptionEvent,
} from "@microsoft/agent-host-protocol/client";
import { WebSocketTransport } from "@microsoft/agent-host-protocol/ws";

import { Channels } from "../src/ahp/channels.ts";
import {
  ActionType as A,
  ChatMoveDestinationKind,
  PendingMessageKind,
  ChatInputAnswerState,
  ChatInputAnswerValueKind,
  ChatInputResponseKind,
  ContentEncoding,
  MessageAttachmentKind,
  ResourceWriteMode,
  SessionStatus,
  ToolCallConfirmationReason,
  ToolResultContentType,
  ToolCallCancellationReason,
  ResponsePartKind,
} from "../src/ahp/enums.ts";
import { ahpHandler } from "../src/ahp/server.ts";
import { Session } from "../src/ahp/session.ts";
import { toolItem } from "../src/core/items.ts";
import { Pan } from "../src/core/pan.ts";
import { mcpHttpHandler } from "../src/mcp/server.ts";
import { serve } from "../src/server/server.ts";
import type {
  Driver,
  DriverSink,
  DriverEvent,
  OpenOptions,
  McpRelayCallResult,
} from "../src/types.ts";
import { fakeDrivers, tempHome, testConfig, type FakeWorld } from "./fake-driver.ts";

const root = "ahp-root://";
const channel = "ahp-session:/chosen";
const clientId = "vscode";
const handshake = { clientId, protocolVersions: ["1.2.0", "1.0.0"], initialSubscriptions: [root] };
const origin = { kind: MessageKind.User };
let pan: Pan;
let world: FakeWorld;
let codex: Driver;
let server: ReturnType<typeof serve>;
let ahp: ReturnType<typeof ahpHandler>;
let client: AhpClient;
let url: string;
let cwd: string;
let vscodeStoragePath: string;
let mirror: AhpStateMirror;
let events: SubscriptionEvent[];

beforeEach(async () => {
  const fake = fakeDrivers();
  world = fake.world;
  codex = fake.drivers.codex;
  const config = testConfig(tempHome());
  config.profiles.push(
    { id: "claude-pk", provider: "claude" },
    { id: "claude_pk", provider: "claude" },
  );
  cwd = pathToFileURL(config.home).href;
  pan = new Pan({
    config,
    drivers: fake.drivers,
    bridge: (token) => ({
      url: `http://127.0.0.1:${server.port}/mcp`,
      headers: { authorization: "Bearer secret", "x-pan-session": token },
      instructions: "",
    }),
  });
  vscodeStoragePath = path.join(config.home, "storage.json");
  ahp = ahpHandler(pan, { vscodeStoragePath });
  server = serve(pan, 0, {
    token: "secret",
    ahp,
    mcp: mcpHttpHandler(pan, { clientTools: ahp.clientTools }),
  });
  url = `ws://127.0.0.1:${server.port}/ahp?tkn=secret`;
  mirror = new AhpStateMirror();
  events = [];
  client = await connect();
});

async function connect() {
  const peer = new AhpClient(await WebSocketTransport.connect(url), { requestTimeoutMs: 1500 });
  peer.connect();
  void observe(peer);
  return peer;
}

async function observe(peer: AhpClient) {
  for await (const { event } of peer.events()) {
    events.push(event);
    if (event.type === "action" && !event.params.rejectionReason) mirror.apply(event.params);
  }
}

afterEach(async () => {
  await client.shutdown();
  ahp.dispose();
  await server.stop(true);
  await pan.dispose();
});

async function until(check: () => boolean) {
  const end = Date.now() + 1800;
  while (!check() && Date.now() < end) await Bun.sleep(5);
  expect(check()).toBe(true);
}

function actions(): ActionEnvelope[] {
  return events.flatMap((e) => (e.type === "action" ? [e.params] : []));
}

async function seen(type: ActionType) {
  await until(() => actions().some((e) => e.action.type === type));
  return actions().findLast((e) => e.action.type === type)!;
}

async function initialize() {
  const result = await client.initialize(handshake);
  for (const snapshot of result.snapshots) mirror.applySnapshot(snapshot);
  return result;
}

async function snapshot(uri: string) {
  const { result } = await client.subscribe(uri);
  expect(result.snapshot?.resource).toBe(uri);
  mirror.applySnapshot(result.snapshot!);
  return result.snapshot!.state;
}

async function createSession(params: Omit<CreateSessionParams, "channel"> = {}) {
  expect(
    await client.request("createSession", { channel, provider: "codex", ...params }),
  ).toBeNull();
  await snapshot(channel);
  return mirror.getSession(channel)!;
}

async function draft(provider = "codex", activeClient?: SessionActiveClient) {
  await initialize();
  const session = await createSession({
    provider,
    workingDirectories: [cwd],
    ...(activeClient ? { activeClient } : {}),
  });
  const chat = session.defaultChat!;
  expect(chat).toStartWith("ahp-chat:/");
  return (await snapshot(chat)) as ChatState;
}

function start(chat: ChatState, text: string, extra: Partial<Message> = {}) {
  const turnId = crypto.randomUUID();
  client.dispatch(chat.resource, {
    type: A.ChatTurnStarted,
    turnId,
    startedAt: new Date().toISOString(),
    message: { text, origin, ...extra },
  });
  return turnId;
}

function nextFrame(socket: WebSocket) {
  return new Promise<unknown>((resolve) =>
    socket.addEventListener("message", (event) => resolve(JSON.parse(String(event.data))), {
      once: true,
    }),
  );
}

async function electronSocket() {
  const socket = new WebSocket(url, { headers: { origin: "vscode-file://vscode-app" } });
  await new Promise<void>((resolve, reject) => {
    socket.onopen = () => resolve();
    socket.onerror = reject;
  });
  return socket;
}

test("Electron handshake, heartbeat, unknown notifications and inline snapshots", async () => {
  const socket = await electronSocket();
  const base = { jsonrpc: "2.0", params: { channel: root } };
  socket.send(JSON.stringify({ ...base, id: 1, method: "ping" }));
  expect(await nextFrame(socket)).toMatchObject({ id: 1, result: null });
  socket.send(
    JSON.stringify({
      ...base,
      id: 2,
      method: "initialize",
      params: { ...base.params, ...handshake, _meta: { unknown: true } },
    }),
  );
  expect(await nextFrame(socket)).toMatchObject({ id: 2, result: { protocolVersion: "1.0.0" } });
  for (const method of ["setClientManagedSettingsPermissions", "root/configChanged"])
    socket.send(JSON.stringify({ ...base, method }));
  socket.send(
    JSON.stringify({
      ...base,
      id: 3,
      method: "subscribe",
      params: { ...base.params, flowControl: { receive: {} } },
    }),
  );
  expect(await nextFrame(socket)).toMatchObject({
    id: 3,
    result: { snapshot: { resource: root } },
  });
  socket.send(JSON.stringify({ ...base, id: 4, method: "bogus" }));
  expect(await nextFrame(socket)).toMatchObject({ id: 4, error: { code: -32601 } });
  socket.send(new Uint8Array([0]));
  expect(
    await new Promise<number>((resolve) => {
      socket.onclose = (e) => resolve(e.code);
    }),
  ).toBe(4002);
});

test("negotiates only 1.0.0 and offers usable profiles without sign-in", async () => {
  await expect(
    client.initialize({ ...handshake, protocolVersions: ["1.2.0"] }),
  ).rejects.toMatchObject({ code: -32005, data: { supportedVersions: ["1.0.0"] } });
  expect(await initialize()).toMatchObject({
    protocolVersion: "1.0.0",
    serverInfo: { name: "pan" },
    defaultDirectory: pathToFileURL(homedir()).href,
  });
  const { agents } = mirror.root;
  expect(new Set(agents.map((a) => a.provider)).size).toBe(pan.config.profiles.length + 1);
  expect(agents.find((a) => a.provider === "panchestrator")?.displayName).toBe("Panchestrator");
  for (const agent of agents) {
    expect(agent.provider).not.toContain("-");
    expect(agent.protectedResources).toEqual([]);
    expect(agent.models.length).toBeGreaterThan(0);
    expect(agent.models.every((m) => m.supportsVision)).toBe(true);
  }
  expect(await client.request("resolveSessionConfig", { channel: root })).toMatchObject({
    values: { mode: "interactive" },
  });
  expect(await client.request("authenticate", { channel: root, token: "", resource: "" })).toEqual(
    {},
  );
});

async function saveWindow(folder?: string, configURIPath?: string) {
  const lastActiveWindow = { folder, workspaceIdentifier: { configURIPath } };
  await Bun.write(vscodeStoragePath, JSON.stringify({ windowsState: { lastActiveWindow } }));
}

test("createSession launches in VS Code's last active folder while the picker starts at home", async () => {
  const project = path.join(pan.config.home, "my project");
  await mkdir(project);
  await saveWindow(cwd + "/my project");
  expect((await initialize()).defaultDirectory).toBe(pathToFileURL(homedir()).href);
  const session = await createSession();
  const directories = [pathToFileURL(project).href];
  expect(session.workingDirectories).toEqual(directories);
  const { items } = await client.request("listSessions", { channel: root });
  expect(items[0]?.workingDirectories).toEqual(directories);
  start((await snapshot(session.defaultChat!)) as ChatState, "FAST");
  await seen(A.ChatTurnComplete);
  expect(world.opened[0]?.cwd).toBe(project);
});

test("createSession resolves local JSONC workspace folders in order for an empty directory list", async () => {
  const project = path.join(pan.config.home, "src");
  await mkdir(project);
  const file = path.join(pan.config.home, "configs", "pan.code-workspace");
  await Bun.write(
    file,
    `{
    // Paths are relative to the workspace file.
    "folders": [
      { "path": "../missing" },
      { "path": "../src" },
      { "uri": "vscode-remote://host/project" },
      { "path": "pan.code-workspace" },
      { "uri": "${cwd}" },
    ]
  }`,
  );
  await saveWindow(cwd + "/gone", pathToFileURL(file).href);
  await initialize();
  const session = await createSession({ workingDirectories: [] });
  expect(session.workingDirectories).toEqual([pathToFileURL(project).href, cwd]);
});

test("createSession falls back to home when the active workspace file is malformed", async () => {
  const file = path.join(pan.config.home, "broken.code-workspace");
  await Bun.write(file, '{"folders": [');
  await saveWindow(undefined, pathToFileURL(file).href);
  await initialize();
  expect((await createSession()).workingDirectories).toEqual([pathToFileURL(homedir()).href]);
});

test("createSession keeps explicit directories ahead of VS Code's last active folder", async () => {
  await saveWindow(cwd);
  await initialize();
  const workingDirectories = [pathToFileURL(tempHome()).href + "/", pathToFileURL(tempHome()).href];
  const session = await createSession({ workingDirectories });
  expect(session.workingDirectories).toEqual(workingDirectories);
});

for (const state of ["missing", "malformed", "stale"]) {
  test(`createSession falls back to home for ${state} VS Code storage`, async () => {
    if (state === "malformed") await Bun.write(vscodeStoragePath, "{");
    if (state === "stale") await saveWindow(cwd + "/gone");
    await initialize();
    expect((await createSession()).workingDirectories).toEqual([pathToFileURL(homedir()).href]);
  });
}

test("hydrates Pan turns and follows another client's live turn", async () => {
  const {
    sessions: [session],
  } = await pan.start({ agents: [{ profile: "codex" }], cwd: pan.config.home, text: "FAST STEPS" });
  await initialize();
  const id = "pan_" + Buffer.from(session!.id).toString("base64url");
  const chat = "ahp-chat:/" + id;
  const uri = "ahp-session:/" + id;
  expect((await client.request("listSessions", { channel: root })).items[0]).toMatchObject({
    resource: uri,
    defaultChat: chat,
  });
  await snapshot(uri);
  expect(await snapshot(chat)).toMatchObject({
    turns: [{ message: { text: "FAST STEPS" }, state: "complete" }],
  });
  await pan.send({ ids: [session!.id], text: "FAST external" });
  await seen(A.ChatTurnComplete);
  expect(actions().find((e) => e.action.type === A.ChatTurnStarted)).toMatchObject({
    channel: chat,
    action: { message: { text: "FAST external" } },
  });
  expect(await client.request("fetchTurns", { channel: chat })).toEqual({});
  expect((await seen(A.ChatTurnsLoaded)).action).toMatchObject({ turns: [] });
});

function checkStream(chat: ChatState, turnId: string) {
  let state = chat;
  for (const envelope of actions().filter((e) => e.channel === chat.resource))
    state = chatReducer(state, envelope.action as ChatAction);
  expect(state.turns[0]?.id).toBe(turnId);
  expect(state.turns[0]?.responseParts).toContainEqual({
    kind: ResponsePartKind.Reasoning,
    id: "r",
    content: "thinking",
  });
  expect(state.turns[0]?.responseParts).toContainEqual(
    expect.objectContaining({ kind: "markdown", content: "claude heard: SLOW STEPS" }),
  );
  expect(state.turns[0]?.responseParts).toContainEqual(
    expect.objectContaining({
      kind: "toolCall",
      toolCall: expect.objectContaining({ status: "completed" }),
    }),
  );
}

test("binds a draft once, streams reasoning, tools and text, refreshes models", async () => {
  const chat = await draft("claude_pk");
  expect((await client.request("listSessions", { channel: root })).items[0]?.resource).toBe(
    channel,
  );
  const turnId = start(chat, "SLOW STEPS", {
    model: { id: "fake-opus", config: { reasoningEffort: "high" } },
    attachments: [
      {
        type: MessageAttachmentKind.Resource,
        label: "image",
        uri: cwd + "/pic.png",
        contentType: "image/png",
      },
    ],
  });
  await until(() => world.sent.length === 1);
  expect(world.opened[0]?.profile.id).toBe("claude-pk");
  expect(world.sent[0]?.images).toEqual([pan.config.home + "/pic.png"]);
  const sink = [...world.sinks.values()][0]!;
  sink({ type: "item", item: { kind: "reasoning", id: "r", text: "", at: Date.now() } });
  sink({ type: "delta", itemId: "r", text: "thinking" });
  sink({ type: "models", models: [{ name: "opus", id: "v1", label: "Opus", efforts: ["high"] }] });
  await seen(A.ChatTurnComplete);
  checkStream(chat, turnId);
  expect(
    mirror.root.agents.find((a) => a.provider === "claude_pk")?.models[0]?.supportsVision,
  ).toBe(true);
  expect(
    mirror.root.agents.find((a) => a.provider === "claude_pk")?.models[0]?.configSchema?.properties[
      "reasoningEffort"
    ]?.enum,
  ).toEqual(["high"]);
  expect(events).toContainEqual(
    expect.objectContaining({
      type: "sessionSummaryChanged",
      params: expect.objectContaining({
        session: channel,
        changes: expect.objectContaining({ status: SessionStatus.Idle }),
      }),
    }),
  );
  expect(
    (await client.request("listSessions", { channel: root })).items.map((s) => s.resource),
  ).toEqual([channel]);
});

test("Panchestrator synchronous first turn and follow-up stay on one session", async () => {
  pan.config.permissions = "auto";
  pan.config.panchestrator.permissions = "ask";
  const chat = await draft("panchestrator");
  start(chat, "FAST");
  await seen(A.ChatTurnComplete);
  expect(world.opened[0]?.permissions).toBe("ask");
  start(chat, "again", { model: { id: "fake-haiku" } });
  await until(() => actions().filter((e) => e.action.type === A.ChatTurnComplete).length === 2);
  expect(await pan.sessions()).toMatchObject([{ orchestrator: true, model: "fake-haiku" }]);
  expect(world.opened).toHaveLength(1);
});

test("permission confirmations unblock the driver", async () => {
  const chat = await draft();
  const turnId = start(chat, "PERMIT");
  const ready = await seen(A.ChatToolCallReady);
  expect(ready.action).toMatchObject({ confirmationTitle: "Bash" });
  expect(ready.action).not.toHaveProperty("confirmed");
  await seen(A.SessionInputNeededSet);
  client.dispatch(chat.resource, {
    type: A.ChatToolCallConfirmed,
    turnId,
    toolCallId: "p1",
    approved: true,
    confirmed: ToolCallConfirmationReason.UserAction,
  });
  await seen(A.ChatTurnComplete);
  expect(actions().map((e) => e.action.type)).toContain(A.SessionInputNeededRemoved);
  expect(JSON.stringify(actions())).toContain("(allow)");
});

function question(sink: DriverSink, event: DriverEvent) {
  if (event.type === "prompt") {
    sink({
      type: "prompt",
      prompt: {
        ...event.prompt,
        kind: "question",
        title: "Color?",
        options: [{ kind: "answer", id: "blue", label: "Blue" }],
      },
    });
  } else {
    sink(event);
  }
}

test("question selections are sent to Pan", async () => {
  const { open } = codex;
  codex.open = async (opts, sink) => open(opts, (event) => question(sink, event));
  const chat = await draft();
  start(chat, "PERMIT");
  const input = await seen(A.ChatInputRequested);
  expect(input.action).toMatchObject({ request: { id: "p1", questions: [{ message: "Color?" }] } });
  client.dispatch(chat.resource, {
    type: A.ChatInputCompleted,
    requestId: "p1",
    response: ChatInputResponseKind.Accept,
    answers: {
      p1: {
        state: ChatInputAnswerState.Submitted,
        value: { kind: ChatInputAnswerValueKind.Selected, value: "blue" },
      },
    },
  });
  await seen(A.ChatTurnComplete);
  expect(await pan.pending()).toEqual([]);
  expect(JSON.stringify(actions())).toContain("(blue)");
});

test("cancels, renames, archives and releases a bound session", async () => {
  const chat = await draft();
  const turnId = start(chat, "SLOW");
  await until(() => world.sent.length === 1);
  client.dispatch(chat.resource, { type: A.ChatTurnCancelled, turnId, duration: 0 });
  await seen(A.ChatTurnCancelled);
  expect(actions().map((e) => e.action.type)).not.toContain(A.ChatError);
  client.dispatch(channel, { type: A.SessionTitleChanged, title: "named" });
  client.dispatch(channel, { type: A.SessionIsArchivedChanged, isArchived: true });
  await seen(A.SessionIsArchivedChanged);
  expect(await pan.sessions()).toMatchObject([{ name: "named", archived: true, state: "error" }]);
  await client.request("disposeSession", { channel });
  expect(world.alive.size).toBe(0);
  expect(events).toContainEqual({
    type: "sessionRemoved",
    params: { channel: root, session: channel },
  });
});

test("reconnect replays only subscribed actions with origin and reports missing channels", async () => {
  await draft();
  const { clientSeq } = client.dispatch(channel, { type: A.SessionIsReadChanged, isRead: true });
  const read = await seen(A.SessionIsReadChanged);
  expect(read.origin).toEqual({ clientId, clientSeq });
  await client.shutdown();
  client = await connect();
  const args = {
    clientId,
    lastSeenServerSeq: read.serverSeq - 1,
    subscriptions: [channel, "ahp-chat:/unknown"],
  };
  await expect(client.reconnect({ ...args, clientId: "unknown" })).rejects.toMatchObject({
    code: -32008,
  });
  expect(await client.reconnect(args)).toMatchObject({
    type: "replay",
    actions: [read],
    missing: ["ahp-chat:/unknown"],
  });
});

test("file resources support byte offsets, binary data and safe creation", async () => {
  await initialize();
  const dir = cwd + "/files";
  const uri = dir + "/file";
  const write = { uri, data: "ac", encoding: ContentEncoding.Utf8, createOnly: true };
  await client.resourceMkdir({ uri: dir });
  await client.resourceWrite(write);
  await expect(client.resourceWrite(write)).rejects.toMatchObject({ code: -32010 });
  await client.resourceWrite({
    uri,
    data: "Yg==",
    encoding: ContentEncoding.Base64,
    mode: ResourceWriteMode.Insert,
    position: 1,
  });
  await client.resourceWrite({
    uri,
    data: "d",
    encoding: ContentEncoding.Utf8,
    mode: ResourceWriteMode.Append,
  });
  expect(await client.resourceRead({ uri, encoding: ContentEncoding.Utf8 })).toMatchObject({
    data: "abcd",
  });
  expect(await client.resourceRead({ uri, encoding: ContentEncoding.Base64 })).toMatchObject({
    data: "YWJjZA==",
  });
  expect(await client.resourceResolve({ uri })).toMatchObject({ type: "file", size: 4 });
  expect(await client.resourceList({ uri: dir })).toEqual({
    entries: [{ name: "file", type: "file" }],
  });
  await client.resourceCopy({ source: uri, destination: uri + "2" });
  await client.resourceMove({ source: uri + "2", destination: uri + "3" });
  await client.resourceDelete({ uri: dir, recursive: true });
  await expect(client.resourceResolve({ uri })).rejects.toMatchObject({ code: -32008 });
  await expect(client.resourceRead({ uri: "https://example.com" })).rejects.toMatchObject({
    code: -32602,
  });
});

test("an existing active turn is hydrated once and can be completed outside VS Code", async () => {
  await initialize();
  await pan.start({ agents: [{ profile: "codex" }], cwd: pan.config.home, text: "PERMIT" });
  const [session] = (await client.request("listSessions", { channel: root })).items;
  await snapshot(session!.resource);
  await until(() =>
    events.some(
      (e) =>
        e.type === "sessionSummaryChanged" && e.params.changes.status === SessionStatus.InputNeeded,
    ),
  );
  const chat = session!.defaultChat!;
  expect(await snapshot(chat)).toMatchObject({
    turns: [],
    activeTurn: { message: { text: "PERMIT" } },
  });
  const [prompt] = await pan.pending();
  await pan.answer({ sessionId: prompt!.sessionId, promptId: "p1", optionId: "allow" });
  await seen(A.ChatTurnComplete);
  const confirmation = await seen(A.ChatToolCallConfirmed);
  expect(confirmation.origin).toBeUndefined();
  expect(confirmation.action).toMatchObject({ approved: true });
  expect(await snapshot(chat)).toMatchObject({ turns: [{ state: "complete" }] });
});

test("draft state, interactive permission changes and rejection echoes", async () => {
  const first = await draft();
  const chat = first.resource;
  client.dispatch(channel, { type: A.SessionConfigChanged, config: { mode: "autopilot" } });
  client.dispatch(channel, {
    type: A.SessionActiveClientSet,
    activeClient: { clientId, tools: [] },
  });
  client.dispatch(first.resource, { type: A.ChatDraftChanged, draft: { text: "unsent", origin } });
  expect(await snapshot(chat)).toMatchObject({ turns: [], draft: { text: "unsent" } });
  start(first, "FAST");
  await seen(A.ChatTurnComplete);
  expect(mirror.getSession(channel)?.activeClients).toEqual([{ clientId, tools: [] }]);
  expect(world.opened[0]?.permissions).toBe("full");
  client.dispatch(channel, { type: A.SessionConfigChanged, config: { mode: "interactive" } });
  client.dispatch(channel, { type: A.SessionActiveClientRemoved, clientId });
  const { clientSeq } = client.dispatch(chat, {
    type: A.ChatTurnComplete,
    turnId: "bogus",
    duration: 1,
  });
  await until(() =>
    actions().some((e) => e.origin?.clientSeq === clientSeq && Boolean(e.rejectionReason)),
  );
  expect((await pan.sessions())[0]?.permissions).toBe("ask");
  expect(mirror.getSession(channel)?.activeClients).toEqual([]);
});

test("reconnect after history overflow returns current snapshots", async () => {
  const { serverSeq } = await initialize();
  for (let i = 0; i < 2100; i += 1) {
    client.dispatch(root, { type: A.RootConfigChanged, config: { counter: i } });
  }
  await client.request("listSessions", { channel: root });
  await client.shutdown();
  client = await connect();
  expect(
    await client.reconnect({ clientId, lastSeenServerSeq: serverSeq, subscriptions: [root] }),
  ).toMatchObject({
    type: "snapshot",
    snapshots: [{ resource: root, state: { config: { values: { counter: 2099 } } } }],
  });
});

test("insert creates a file, append position counts from EOF, and copies honor failIfExists", async () => {
  await initialize();
  const uri = cwd + "/insert";
  const args = { uri, encoding: ContentEncoding.Utf8 };
  await client.resourceWrite({ ...args, data: "ac", mode: ResourceWriteMode.Insert });
  await client.resourceWrite({ ...args, data: "b", mode: ResourceWriteMode.Append, position: 1 });
  expect((await client.resourceRead(args)).data).toBe("abc");
  await client.resourceWrite({ ...args, data: "!", mode: ResourceWriteMode.Truncate, position: 1 });
  expect((await client.resourceRead(args)).data).toBe("a!");
  const copy = { source: uri, destination: uri + ".bak", failIfExists: true };
  await client.resourceCopy(copy);
  await expect(client.resourceMove(copy)).rejects.toMatchObject({ code: -32010 });
  expect((await client.resourceRead(args)).data).toBe("a!");
});

test("secondary chats and moves are rejected without changing Pan history", async () => {
  await pan.start({ agents: [{ profile: "codex" }], cwd: pan.config.home, text: "FAST first" });
  await initialize();
  const [session] = (await client.request("listSessions", { channel: root })).items;
  const chat = "ahp-chat:/another";
  await expect(
    client.request("createChat", {
      channel: session!.resource,
      chat,
      initialMessage: { text: "FAST next", origin },
    }),
  ).rejects.toMatchObject({ code: -32602 });
  await expect(
    client.request("moveChat", {
      channel: session!.defaultChat!,
      destination: { kind: ChatMoveDestinationKind.NewSession },
    }),
  ).rejects.toMatchObject({ code: -32602 });
  expect(world.sent).toHaveLength(1);
  expect(await snapshot(session!.defaultChat!)).toMatchObject({
    turns: [{ message: { text: "FAST first" } }],
  });
});

test("plan mode starts a read-only profile session and errors end its turn", async () => {
  const chat = await draft();
  client.dispatch(channel, { type: A.SessionConfigChanged, config: { mode: "plan" } });
  const turnId = start(chat, "CRASH");
  const error = await seen(A.ChatError);
  expect(error.action).toMatchObject({ turnId, part: { error: { message: "crashed" } } });
  expect(world.opened[0]?.readOnly).toBe(true);
  const changes = events.filter((e) => e.type === "sessionSummaryChanged").at(-1)?.params.changes;
  expect(changes?.status).toBe(SessionStatus.Error);
  expect(changes).not.toHaveProperty("resource");
});

test("external releases remove the live session and an unsubscribed chat receives no more turns", async () => {
  const chat = await draft();
  start(chat, "FAST");
  await seen(A.ChatTurnComplete);
  const [session] = await pan.sessions();
  await client.unsubscribe(chat.resource);
  await client.request("listSessions", { channel: root });
  await pan.send({ ids: [session!.id], text: "FAST elsewhere" });
  await pan.release(session!.id);
  await client.request("listSessions", { channel: root });
  expect(events).toContainEqual({
    type: "sessionRemoved",
    params: { channel: root, session: channel },
  });
  expect(actions().filter((e) => e.action.type === A.ChatTurnStarted)).toHaveLength(1);
});

test("rejected permissions reach the driver and stay cancelled in the transcript", async () => {
  const chat = await draft();
  const turnId = start(chat, "PERMIT");
  await seen(A.ChatToolCallReady);
  client.dispatch(chat.resource, {
    type: A.ChatToolCallConfirmed,
    turnId,
    toolCallId: "p1",
    approved: false,
    reason: ToolCallCancellationReason.Denied,
  });
  await seen(A.ChatTurnComplete);
  expect(JSON.stringify(actions())).toContain("(deny)");
  const state = (await snapshot(chat.resource)) as ChatState;
  expect(state.turns[0]?.responseParts[0]).toMatchObject({
    kind: "toolCall",
    toolCall: { status: "cancelled" },
  });
});

test("file context reaches the driver and embedded images are temporary", async () => {
  const chat = await draft();
  await Bun.write(pan.config.home + "/context.txt", "context data");
  start(chat, "SLOW", {
    attachments: [
      { type: MessageAttachmentKind.Resource, label: "context", uri: cwd + "/context.txt" },
      {
        type: MessageAttachmentKind.EmbeddedResource,
        label: "picture",
        contentType: "image/png",
        data: "YWJjZA==",
      },
    ],
  });
  await until(() => world.sent.length === 1);
  const image = Bun.file(world.sent[0]!.images[0]!);
  expect(await image.text()).toBe("abcd");
  expect(world.sent[0]?.text).toContain("context data");
  await seen(A.ChatTurnComplete);
  expect(await image.exists()).toBe(false);
});

test("Panchestrator requires a bridge and never offers plan mode", async () => {
  pan.config.bridge = false;
  await initialize();
  expect(mirror.root.agents.map((a) => a.provider)).not.toContain("panchestrator");
  pan.config.bridge = true;
  const config = await client.request("resolveSessionConfig", {
    channel: root,
    provider: "panchestrator",
  });
  expect(config.schema.properties["mode"]?.enum).toEqual(["interactive", "autopilot"]);
});

test("interactive defaults stay ask and external permission changes update the client", async () => {
  const chat = await draft();
  start(chat, "FAST");
  await seen(A.ChatTurnComplete);
  expect(world.opened[0]?.permissions).toBe("ask");
  const [session] = await pan.sessions();
  await pan.configure({ id: session!.id, permissions: "full" });
  expect((await seen(A.SessionConfigChanged)).action).toMatchObject({
    config: { mode: "autopilot" },
  });
  expect(mirror.getSession(channel)?.config?.values["mode"]).toBe("autopilot");
  await pan.configure({ id: session!.id, permissions: "auto" });
  await pan.configure({ id: session!.id, permissions: "ask" });
  await until(() => actions().filter((e) => e.action.type === A.SessionConfigChanged).length === 3);
  expect(mirror.getSession(channel)?.config?.values["mode"]).toBe("interactive");
});

test("resource selections send only the specified characters and prefer unsaved text", async () => {
  const chat = await draft();
  const uri = cwd + "/source.txt";
  await Bun.write(pan.config.home + "/source.txt", "secret\r\nxxchosen\r\nendyy\r\nsecret");
  const range = { start: { line: 1, character: 2 }, end: { line: 2, character: 3 } };
  const selection = { range, text: "unsaved" };
  const file = { type: MessageAttachmentKind.Resource, label: "source", uri } as const;
  start(chat, "FAST", {
    attachments: [
      { ...file, selection: { range } },
      { ...file, uri: cwd + "/missing.txt", selection },
    ],
  });
  await seen(A.ChatTurnComplete);
  const text = world.sent[0]!.text;
  expect(text).toContain("source.txt");
  expect(text).toContain("2-3");
  expect(text).toMatch(/chosen\r?\nend/u);
  expect(text).toContain("unsaved");
  expect(text).not.toMatch(/secret|xx|yy/u);
});

test("external denials and interrupts never appear as approvals", async () => {
  const chat = await draft();
  start(chat, "PERMIT");
  await seen(A.ChatToolCallReady);
  const [session] = await pan.sessions();
  await pan.answer({ sessionId: session!.id, promptId: "p1", optionId: "deny" });
  expect((await seen(A.ChatToolCallConfirmed)).action).toMatchObject({
    approved: false,
    reason: "denied",
  });
  await seen(A.ChatTurnComplete);
  start(chat, "PERMIT");
  await until(() =>
    actions().some((e) => e.action.type === A.ChatToolCallReady && e.action.toolCallId === "p2"),
  );
  await pan.interrupt(session!.id);
  await seen(A.ChatError);
  expect((await seen(A.ChatToolCallConfirmed)).action).toMatchObject({
    toolCallId: "p2",
    approved: false,
    reason: "skipped",
  });
  expect(await pan.pending()).toEqual([]);
});

async function pendingQuestion() {
  const { open } = codex;
  codex.open = async (opts, sink) => open(opts, (event) => question(sink, event));
  const chat = await draft();
  start(chat, "PERMIT");
  await seen(A.ChatInputRequested);
  return chat.resource;
}

test("input completion uses synchronized answers", async () => {
  const chat = await pendingQuestion();
  client.dispatch(chat, {
    type: A.ChatInputAnswerChanged,
    requestId: "p1",
    questionId: "p1",
    answer: {
      state: ChatInputAnswerState.Draft,
      value: { kind: ChatInputAnswerValueKind.Selected, value: "blue" },
    },
  });
  client.dispatch(chat, {
    type: A.ChatInputCompleted,
    requestId: "p1",
    response: ChatInputResponseKind.Accept,
  });
  expect((await seen(A.ChatInputCompleted)).rejectionReason).toBeUndefined();
  await seen(A.ChatTurnComplete);
  expect(JSON.stringify(actions())).toContain("(blue)");
});

for (const response of [
  ChatInputResponseKind.Cancel,
  ChatInputResponseKind.Decline,
  ChatInputResponseKind.Accept,
]) {
  test(`input ${response} without a value acknowledges and clears the question`, async () => {
    const chat = await pendingQuestion();
    const { clientSeq } = client.dispatch(chat, {
      type: A.ChatInputCompleted,
      requestId: "p1",
      response,
      ...(response === ChatInputResponseKind.Accept
        ? { answers: { p1: { state: ChatInputAnswerState.Skipped } } }
        : {}),
    });
    const envelope = await seen(A.ChatInputCompleted);
    expect(envelope.origin).toEqual({ clientId, clientSeq });
    expect(envelope.rejectionReason).toBeUndefined();
    await seen(A.SessionInputNeededRemoved);
    expect(await pan.pending()).toEqual([]);
    expect(await snapshot(chat)).toMatchObject({ turns: [{ state: "cancelled" }] });
  });
}

test("external question denial is reported as a decline", async () => {
  await pendingQuestion();
  const [prompt] = await pan.pending();
  await pan.answer({ sessionId: prompt!.sessionId, promptId: prompt!.id, optionId: "deny" });
  expect((await seen(A.ChatInputCompleted)).action).toMatchObject({ response: "decline" });
});

test("external question cancellation closes the open input", async () => {
  await pendingQuestion();
  const [prompt] = await pan.pending();
  await pan.interrupt(prompt!.sessionId);
  expect((await seen(A.ChatInputCompleted)).action).toMatchObject({ response: "cancel" });
});

function sidebarEdits(): ChatAction[] {
  const queued = PendingMessageKind.Queued;
  return [
    { type: A.ChatIsReadChanged, isRead: true },
    { type: A.ChatIsArchivedChanged, isArchived: true },
    ...["first", "second", "discard"].map(
      (id) =>
        ({
          type: A.ChatPendingMessageSet,
          kind: queued,
          id,
          message: { text: "FAST " + id, origin },
        }) as const,
    ),
    { type: A.ChatPendingMessageRemoved, kind: queued, id: "discard" },
    { type: A.ChatQueuedMessagesReordered, order: ["second", "first"] },
    {
      type: A.ChatPendingMessageSet,
      kind: PendingMessageKind.Steering,
      id: "next",
      message: { text: "FAST next", origin },
    },
  ];
}

test("chat sidebar actions echo, drain the edited queue in order and truncate", async () => {
  const chat = await draft();
  start(chat, "PERMIT");
  await seen(A.ChatToolCallReady);
  for (const action of sidebarEdits()) {
    const { clientSeq } = client.dispatch(chat.resource, action);
    await until(() => actions().some((e) => e.origin?.clientSeq === clientSeq));
    const echo = actions().find((e) => e.origin?.clientSeq === clientSeq)!;
    expect(echo.rejectionReason).toBeUndefined();
    expect(echo.action).toEqual(action);
  }
  expect((await pan.sessions())[0]?.archived).toBe(true);
  expect(world.sent).toHaveLength(1);
  const [prompt] = await pan.pending();
  await pan.answer({ sessionId: prompt!.sessionId, promptId: "p1", optionId: "allow" });
  await until(() => world.sent.length === 4);
  expect(world.sent.map((s) => s.text)).toEqual([
    "PERMIT",
    "FAST next",
    "FAST second",
    "FAST first",
  ]);
  client.dispatch(chat.resource, { type: A.ChatTruncated });
  expect((await seen(A.ChatTruncated)).rejectionReason).toBeUndefined();
  expect(await snapshot(chat.resource)).toMatchObject({ turns: [] });
});

for (const provider of ["codex", "panchestrator"]) {
  test(`disposing a launching ${provider} draft releases its late handle and keeps it out of the list`, async () => {
    pan.config.panchestrator.profile = "codex";
    const chat = await draft(provider);
    const { open } = codex;
    let opening = false;
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    codex.open = async (opts, sink) => {
      opening = true;
      await gate;
      return open(opts, sink);
    };
    const other = provider === "codex" ? await connect() : client;
    try {
      if (other !== client) await other.initialize({ ...handshake, clientId: "other" });
      start(chat, "FAST", {
        attachments: [
          {
            type: MessageAttachmentKind.EmbeddedResource,
            label: "photo",
            contentType: "image/png",
            data: "YWJjZA==",
          },
        ],
      });
      await until(() => opening);
      await other.request("disposeSession", { channel });
    } finally {
      resume();
      if (other !== client) await other.shutdown();
    }
    await until(() => world.sent.length === 1 && world.alive.size === 0);
    expect((await client.request("listSessions", { channel: root })).items).toEqual([]);
    expect(await Bun.file(world.sent[0]!.images[0]!).exists()).toBe(false);
  });
}

test("detached history refreshes on list and snapshot and preserves the selected model on resume", async () => {
  const {
    sessions: [session],
  } = await pan.start({ agents: [{ profile: "codex" }], cwd: pan.config.home, text: "FAST old" });
  const id = session!.id;
  await pan.release(id);
  const saved = world.saved.get(id)!;
  saved.session.model = "fake-opus";
  saved.session.effort = "high";
  await initialize();
  const [entry] = (await client.request("listSessions", { channel: root })).items;
  const chat = entry!.defaultChat!;
  const model = { id: "fake-opus", config: { reasoningEffort: "high" } };
  expect(await snapshot(chat)).toMatchObject({ turns: [{ message: { model } }] });
  let state: ChatState;
  try {
    saved.items.push({ id: "external", kind: "user", text: "fresh", at: Date.now() });
    saved.session.updatedAt += 1000;
    saved.session.title = "fresh title";
    setSystemTime(new Date(Date.now() + 60_000));
    expect((await client.request("listSessions", { channel: root })).items[0]?.title).toBe(
      "fresh title",
    );
    expect(await snapshot(chat)).toMatchObject({ turns: [{}, { message: { text: "fresh" } }] });
    saved.items.push({ id: "newer", kind: "user", text: "newer", at: Date.now() });
    saved.session.lastMessage = "newer";
    setSystemTime(new Date(Date.now() + 60_000));
    state = (await snapshot(chat)) as ChatState;
    expect(state.turns.at(-1)?.message.text).toBe("newer");
  } finally {
    setSystemTime();
  }
  const { open } = codex;
  codex.open = async (opts, sink) => {
    const handle = await open(opts, sink);
    sink({ type: "meta", model: "fake-haiku", effort: "low" });
    return handle;
  };
  start(state, "FAST resume", { model });
  await seen(A.ChatTurnComplete);
  expect((await pan.sessions())[0]).toMatchObject({ model: model.id, effort: "high" });
});

test("live steering from elsewhere is visible once and new activity clears read status", async () => {
  const chat = await draft();
  client.dispatch(channel, { type: A.SessionIsReadChanged, isRead: true });
  start(chat, "SLOW");
  await until(() => world.sent.length === 1);
  const sink = [...world.sinks.values()][0]!;
  sink({
    type: "item",
    item: { kind: "user", id: "steer", text: "new direction", at: Date.now() },
  });
  await seen(A.ChatTurnComplete);
  const state = await snapshot(chat.resource);
  expect(JSON.stringify(state).match(/new direction/gu)).toHaveLength(1);
  expect(JSON.stringify(state).match(/SLOW/gu)).toHaveLength(2);
  expect((await client.request("listSessions", { channel: root })).items[0]?.status).toBe(
    SessionStatus.Idle,
  );
  expect(mirror.getSession(channel)?.status).toBe(SessionStatus.Idle);
});

test("directory links are navigable and broken links do not break resourceList", async () => {
  await initialize();
  await symlink(pan.config.home, pan.config.home + "/folder");
  await symlink("missing", pan.config.home + "/broken");
  expect((await client.resourceList({ uri: cwd })).entries).toContainEqual({
    name: "folder",
    type: "directory",
  });
});

test("a dropped action closes the connection for resync", async () => {
  const closed: unknown[] = [];
  let initialized = false;
  const socket = {
    send(raw: string) {
      if (initialized) return 0;
      initialized = true;
      return raw.length;
    },
    close: (...args: unknown[]) => closed.push(args),
  };
  ahp.open(socket);
  ahp.message(
    socket,
    JSON.stringify({ jsonrpc: "2.0", method: "initialize", id: 1, params: handshake }),
  );
  await until(() => initialized);
  ahp.message(
    socket,
    JSON.stringify({
      jsonrpc: "2.0",
      method: "dispatchAction",
      params: {
        channel: root,
        clientSeq: 1,
        action: { type: A.RootConfigChanged, config: { counter: 1 } },
      },
    }),
  );
  await until(() => closed.length > 0);
  expect(closed).toEqual([[4003, "backpressure"]]);
});

test("only the last socket disconnect removes an active client", async () => {
  await draft();
  const other = await connect();
  await other.initialize(handshake);
  client.dispatch(channel, {
    type: A.SessionActiveClientSet,
    activeClient: { clientId, tools: [] },
  });
  await seen(A.SessionActiveClientSet);
  await other.shutdown();
  expect(await snapshot(channel)).toMatchObject({ activeClients: [{ clientId }] });
  await client.shutdown();
  client = await connect();
  await client.initialize({ ...handshake, clientId: "observer" });
  expect(await snapshot(channel)).toMatchObject({ activeClients: [] });
});

test("competing exclusive moves keep both files and reject one writer", async () => {
  await initialize();
  const other = await connect();
  const destination = cwd + "/destination";
  const sources = [cwd + "/left", cwd + "/right"];
  try {
    await other.initialize({ ...handshake, clientId: "other" });
    for (const uri of sources) {
      await client.resourceWrite({ uri, data: uri, encoding: ContentEncoding.Utf8 });
    }
    const results = await Promise.allSettled(
      [client, other].map(async (peer, index) =>
        peer.resourceMove({ source: sources[index]!, destination, failIfExists: true }),
      ),
    );
    const loser = results.findIndex((r) => r.status === "rejected");
    expect(results[loser]).toMatchObject({ reason: { code: -32010 } });
    const encoding = ContentEncoding.Utf8;
    expect((await client.resourceRead({ uri: destination, encoding })).data).toBe(
      sources[1 - loser]!,
    );
    expect((await client.resourceRead({ uri: sources[loser]!, encoding })).data).toBe(
      sources[loser]!,
    );
  } finally {
    await other.shutdown();
  }
});

test("transcript-only sessions and chats advertise read-only interactivity", async () => {
  const {
    sessions: [session],
  } = await pan.start({ agents: [{ profile: "claude" }], cwd: pan.config.home, text: "FAST" });
  world.saved.get(session!.id)!.session.parent = "parent";
  await pan.release(session!.id);
  await initialize();
  const [entry] = (await client.request("listSessions", { channel: root })).items;
  expect(entry).toMatchObject({
    interactivity: "read-only",
    chats: [{ interactivity: "read-only" }],
  });
  expect(await snapshot(entry!.defaultChat!)).toMatchObject({ interactivity: "read-only" });
});

const errorsTool = { name: "get.errors", title: "Get errors" };
const vscode = { clientId, tools: [errorsTool] };
const errorsName = "vscode__get_errors";
const errorsArgs = { uri: "file:///app.ts" };
type Bridge = NonNullable<OpenOptions["bridge"]>;

async function postMcp<T>(bridge: Bridge, method: string, params: object, signal?: AbortSignal) {
  const response = await fetch(bridge.url, {
    method: "POST",
    headers: { ...bridge.headers, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    ...(signal ? { signal } : {}),
  });
  expect(response.status).toBe(200);
  return ((await response.json()) as { result: T }).result;
}

async function nativeTools(bridge: Bridge) {
  const { tools } = await postMcp<{ tools: { name: string }[] }>(bridge, "tools/list", {});
  return tools.filter((t) => t.name.startsWith("vscode__"));
}

function invoke(signal?: AbortSignal): Promise<McpRelayCallResult> {
  return postMcp(
    world.opened[0]!.bridge!,
    "tools/call",
    { name: errorsName, arguments: errorsArgs },
    signal,
  );
}

test("driver discovers only its own VS Code tools inside open, before a native id exists", async () => {
  const chat = await draft("codex", { clientId, tools: [errorsTool, { name: "get/errors" }] });
  const open = codex.open;
  const catalogs: unknown[] = [];
  codex.open = async (options, sink) => {
    catalogs.push(await nativeTools(options.bridge!));
    return open(options, sink);
  };
  start(chat, "FAST");
  await seen(A.ChatTurnComplete);
  const inputSchema = { type: "object", properties: {} };
  expect(catalogs).toEqual([
    [
      { name: errorsName, description: errorsTool.title, inputSchema },
      { name: errorsName + "_2", description: "get/errors", inputSchema },
    ],
  ]);
  await pan.start({ agents: [{ profile: "codex" }], cwd: pan.config.home, text: "FAST" });
  expect(catalogs[1]).toEqual([]);
});

async function nativeTurn(provider = "codex") {
  const chat = await draft(provider, vscode);
  const turnId = start(chat, "SLOW");
  await until(() => world.sent.length === 1);
  return { chat, turnId };
}

async function execution(chat: ChatState, turnId: string) {
  const { action } = await seen(A.ChatToolCallStart);
  if (action.type !== A.ChatToolCallStart) throw new Error("Missing tool start");
  const { toolCallId } = action;
  const call = { turnId, toolCallId };
  expect(action).toMatchObject({
    ...call,
    toolName: errorsTool.name,
    displayName: errorsTool.title,
    contributor: { kind: "client", clientId },
  });
  expect(await seen(A.ChatToolCallReady)).toMatchObject({
    channel: chat.resource,
    action: { ...call, confirmed: "not-needed", toolInput: JSON.stringify(errorsArgs) },
  });
  const { request } = (await seen(A.SessionInputNeededSet)).action as { request: unknown };
  const parts = ((await snapshot(chat.resource)) as ChatState).activeTurn!.responseParts;
  const part = parts.find((p) => p.kind === ResponsePartKind.ToolCall);
  expect(request).toEqual({
    id: "client-tool:" + toolCallId,
    kind: "toolClientExecution",
    clientId,
    chat: chat.resource,
    turnId,
    toolCall: part!.toolCall,
  });
  expect(await snapshot(channel)).toMatchObject({
    status: SessionStatus.InProgress,
    inputNeeded: [request],
  });
  return call;
}

function projectWrappers() {
  const sink = [...world.sinks.values()][0]!;
  for (const prefix of ["mcp__pan__", "pan.", "pan/", "pan__", ""]) {
    sink({
      type: "item",
      item: toolItem({
        id: crypto.randomUUID(),
        name: prefix + errorsName,
        action: "other",
        input: errorsArgs,
        status: "done",
      }),
    });
  }
}

test("VS Code progress and completion resolve MCP and show only the native card", async () => {
  const { chat, turnId } = await nativeTurn();
  const reply = invoke();
  const call = await execution(chat, turnId);
  projectWrappers();
  const progress: ChatAction = {
    type: A.ChatToolCallContentChanged,
    ...call,
    content: [{ type: ToolResultContentType.Text, text: "checking" }],
  };
  const { clientSeq } = client.dispatch(chat.resource, progress);
  expect(await seen(A.ChatToolCallContentChanged)).toMatchObject({
    origin: { clientId, clientSeq },
    action: progress,
  });
  const content = [{ type: ToolResultContentType.Text, text: "app.ts(1,1)" } as const];
  const result = { success: true, pastTenseMessage: "Found errors", content };
  const complete = client.dispatch(chat.resource, {
    type: A.ChatToolCallComplete,
    ...call,
    result,
  });
  expect(await reply).toEqual({ content });
  expect(await seen(A.ChatToolCallComplete)).toMatchObject({
    origin: { clientId, clientSeq: complete.clientSeq },
    action: { ...call, result },
  });
  expect(await seen(A.SessionInputNeededRemoved)).toMatchObject({
    channel,
    action: { id: "client-tool:" + call.toolCallId },
  });
  expect(((await snapshot(chat.resource)) as ChatState).activeTurn?.responseParts).toHaveLength(1);
});

const results: [string, ToolCallResult, McpRelayCallResult][] = [
  [
    "failure",
    { success: false, pastTenseMessage: "Failed", error: { message: "No editor" } },
    { isError: true, content: [{ type: "text", text: "No editor" }] },
  ],
  [
    "structured output",
    { success: true, pastTenseMessage: "Done", structuredContent: { count: 2 } },
    { content: [{ type: "text", text: '{"count":2}' }] },
  ],
];

test.each(results)("Panchestrator receives VS Code %s", async (_, result, expected) => {
  const { chat, turnId } = await nativeTurn("panchestrator");
  const reply = invoke();
  const call = await execution(chat, turnId);
  client.dispatch(chat.resource, { type: A.ChatToolCallComplete, ...call, result });
  expect(await reply).toEqual(expected);
  await seen(A.SessionInputNeededRemoved);
});

test.each(["cancel", "disconnect", "abort", "dispose", "end", "error", "shutdown"])(
  "clears native execution on %s",
  async (reason) => {
    const { chat, turnId } = await nativeTurn("agy");
    const controller = new AbortController();
    const reply = invoke(controller.signal);
    const { toolCallId } = await execution(chat, turnId);
    if (reason === "cancel")
      client.dispatch(chat.resource, { type: A.ChatTurnCancelled, turnId, duration: 0 });
    if (reason === "disconnect") {
      await client.shutdown();
      client = await connect();
      await client.initialize({ ...handshake, clientId: "observer" });
      expect(((await snapshot(channel)) as { inputNeeded?: unknown[] }).inputNeeded ?? []).toEqual(
        [],
      );
    }
    if (reason === "dispose") await client.request("disposeSession", { channel });
    if (reason === "shutdown") ahp.dispose();
    if (reason === "end" || reason === "error") {
      const error = reason === "end" ? null : "Driver failed";
      [...world.sinks.values()][0]!({ type: "turn", phase: "ended", error });
    }
    if (reason === "abort") {
      controller.abort();
      await expect(reply).rejects.toThrow();
    } else {
      expect(await reply).toMatchObject({ isError: true });
    }
    if (reason !== "disconnect") {
      expect(await seen(A.SessionInputNeededRemoved)).toMatchObject({
        action: { id: "client-tool:" + toolCallId },
      });
    }
  },
);

test("an unrelated driver opening in the same folder cannot see a pending draft's tools", async () => {
  const chat = await draft("codex", vscode);
  const { open } = codex;
  let opening = false;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  codex.open = async (options, sink) => {
    opening = true;
    await gate;
    return open(options, sink);
  };
  start(chat, "FAST");
  await until(() => opening);
  codex.open = open;
  try {
    await pan.start({ agents: [{ profile: "codex" }], cwd: pan.config.home, text: "FAST" });
    expect(await nativeTools(world.opened[0]!.bridge!)).toEqual([]);
  } finally {
    release();
  }
  await seen(A.ChatTurnComplete);
});

function invokeWhileOpening() {
  const { open } = codex;
  const replies: McpRelayCallResult[] = [];
  codex.open = async (options, sink) => {
    replies.push(await postMcp(options.bridge!, "tools/call", { name: errorsName }));
    return open(options, sink);
  };
  return replies;
}

test("a driver can await a VS Code reply before open returns", async () => {
  const chat = await draft("codex", vscode);
  const replies = invokeWhileOpening();
  const turnId = start(chat, "FAST");
  const { action } = await seen(A.ChatToolCallStart);
  if (action.type !== A.ChatToolCallStart) throw new Error("Missing tool start");
  client.dispatch(chat.resource, {
    type: A.ChatToolCallComplete,
    turnId,
    toolCallId: action.toolCallId,
    result: { success: true, pastTenseMessage: { markdown: "Done" } },
  });
  await seen(A.ChatTurnComplete);
  expect(replies).toEqual([{ content: [{ type: "text", text: "Done" }] }]);
});

test("the turn owner wins duplicate names and only the owner can finish a tool", async () => {
  const chat = await draft("codex", vscode);
  const peer = await connect();
  try {
    await peer.initialize({ ...handshake, clientId: "another" });
    const activeClient = {
      clientId: "another",
      tools: [{ name: errorsTool.name, description: "another" }],
    };
    peer.dispatch(channel, { type: A.SessionActiveClientSet, activeClient });
    await seen(A.SessionActiveClientSet);
    const turnId = start(chat, "SLOW");
    await until(() => world.sent.length === 1);
    const bridge = world.opened[0]!.bridge!;
    expect(await nativeTools(bridge)).toMatchObject([
      { name: errorsName, description: errorsTool.title },
    ]);
    const reply = invoke();
    const call = await execution(chat, turnId);
    peer.dispatch(chat.resource, {
      type: A.ChatToolCallComplete,
      ...call,
      result: { success: true, pastTenseMessage: "wrong owner" },
    });
    expect((await seen(A.ChatToolCallComplete)).rejectionReason).toBeTruthy();
    client.dispatch(channel, { type: A.SessionActiveClientRemoved, clientId });
    expect(await reply).toMatchObject({ isError: true });
    await seen(A.SessionInputNeededRemoved);
    expect(await nativeTools(bridge)).toMatchObject([{ name: errorsName, description: "another" }]);
  } finally {
    await peer.shutdown();
  }
});

test("a resumed driver's startup catalog uses the saved session and current client schema", async () => {
  const {
    sessions: [info],
  } = await pan.start({ agents: [{ profile: "codex" }], cwd: pan.config.home, text: "FAST old" });
  await pan.release(info!.id);
  await initialize();
  const [entry] = (await client.request("listSessions", { channel: root })).items;
  await snapshot(entry!.resource);
  const chat = (await snapshot(entry!.defaultChat!)) as ChatState;
  const inputSchema = {
    type: "object" as const,
    properties: { uri: { type: "string" } },
    required: ["uri"],
  };
  client.dispatch(entry!.resource, {
    type: A.SessionActiveClientSet,
    activeClient: { clientId, tools: [{ ...errorsTool, inputSchema }] },
  });
  const { open } = codex;
  let catalog: unknown;
  codex.open = async (options, sink) => {
    catalog = await nativeTools(options.bridge!);
    return open(options, sink);
  };
  start(chat, "FAST resume");
  await seen(A.ChatTurnComplete);
  expect(catalog).toEqual([{ name: errorsName, description: errorsTool.title, inputSchema }]);
});

test.each(["cancel", "remove"])(
  "%s unblocks a tool awaited by the opening driver",
  async (reason) => {
    const chat = await draft("codex", vscode);
    const replies = invokeWhileOpening();
    const turnId = start(chat, "SLOW");
    await seen(A.SessionInputNeededSet);
    if (reason === "cancel") {
      client.dispatch(chat.resource, { type: A.ChatTurnCancelled, turnId, duration: 0 });
    } else {
      client.dispatch(channel, { type: A.SessionActiveClientRemoved, clientId });
    }
    await seen(A.SessionInputNeededRemoved);
    await until(() => replies.length === 1);
    expect(replies[0]).toMatchObject({ isError: true });
    if (reason === "cancel")
      expect((await seen(A.ChatTurnCancelled)).rejectionReason).toBeUndefined();
  },
);

test("reconnect replays a rename during restoration once without reading chat history", async () => {
  const {
    sessions: [info],
  } = await pan.start({ agents: [{ profile: "codex" }], cwd: pan.config.home, text: "FAST" });
  const { serverSeq } = await initialize();
  const [entry] = (await client.request("listSessions", { channel: root })).items;
  await client.shutdown();
  client = await connect();
  const detail = spyOn(pan, "detail");
  const sessions = pan.sessions.bind(pan);
  pan.sessions = async (query) => {
    await pan.rename({ id: info!.id, name: "during restore" });
    return sessions(query);
  };
  const reply = await client.reconnect({
    clientId,
    lastSeenServerSeq: serverSeq,
    subscriptions: [entry!.resource, entry!.defaultChat!, "ahp-chat:/gone"],
  });
  if (reply.type !== "replay") throw new Error("expected replay");
  expect(reply.actions.filter((e) => e.action.type === A.SessionTitleChanged)).toHaveLength(1);
  expect(actions().filter((e) => e.action.type === A.SessionTitleChanged)).toHaveLength(0);
  expect(detail).not.toHaveBeenCalled();
});

test("failed history hydration leaves client tools pending and live chat actions visible", async () => {
  const {
    sessions: [info],
  } = await pan.start({ agents: [{ profile: "codex" }], cwd: pan.config.home, text: "FAST" });
  const detail = await pan.detail(info!.id);
  const channels = new Channels();
  const session = new Session(channels, pan.config, {
    channel,
    workingDirectories: [cwd],
    activeClient: vscode,
  });
  const chat = session.current;
  const item = { id: "live", kind: "user" as const, text: "hello", at: Date.now() };
  chat.item(item);
  const result = Promise.allSettled([session.clientTools.call(errorsName, {})]);
  const start = channels
    .replay(0, new Set([chat.state.resource]))!
    .find((e) => e.action.type === A.ChatToolCallStart)!.action;
  if (start.type !== A.ChatToolCallStart) throw new Error("missing tool");
  const seq = channels.seq;
  detail.items.push({ ...item, at: NaN });
  expect(() => chat.hydrate(detail)).toThrow();
  chat.apply({ type: A.ChatIsReadChanged, isRead: true });
  expect(channels.replay(seq, new Set([chat.state.resource]))).toMatchObject([
    { action: { type: A.ChatIsReadChanged } },
  ]);
  session.clientTools.respond(
    {
      type: A.ChatToolCallComplete,
      turnId: start.turnId,
      toolCallId: start.toolCallId,
      result: { success: true, pastTenseMessage: "done" },
    },
    { clientId, clientSeq: 1 },
  );
  expect(await result).toMatchObject([{ status: "fulfilled" }]);
});

test("a reconnecting socket receives a same-client action only in replay", async () => {
  const { serverSeq } = await initialize();
  const frames: Record<string, unknown>[] = [];
  const socket = {
    send(raw: string) {
      frames.push(JSON.parse(raw));
      return raw.length;
    },
    close() {},
  };
  ahp.open(socket);
  pan.sessions = async () => {
    client.dispatch(root, { type: A.RootConfigChanged, config: { counter: 1 } });
    await seen(A.RootConfigChanged);
    return [];
  };
  const params = {
    clientId,
    lastSeenServerSeq: serverSeq,
    subscriptions: [root, "ahp-chat:/gone"],
  };
  ahp.message(socket, JSON.stringify({ jsonrpc: "2.0", method: "reconnect", id: 1, params }));
  await until(() => frames.some((frame) => frame["id"] === 1));
  expect(frames).toMatchObject([
    { id: 1, result: { actions: [{ action: { type: A.RootConfigChanged } }] } },
  ]);
});

test("live plan updates never insert the user's prompt into the AHP reply", async () => {
  const chat = await draft();
  start(chat, "SLOW check this");
  await until(() => world.sent.length === 1);
  const [sink] = world.sinks.values();
  sink!({ type: "plan", steps: [{ title: "Check", status: "running" }] });
  sink!({ type: "plan", steps: [{ title: "Check", status: "done" }] });
  await seen(A.ChatTurnComplete);
  let state = chat;
  for (const event of actions().filter((e) => e.channel === chat.resource))
    state = chatReducer(state, event.action as ChatAction);
  const response = JSON.stringify(state.turns[0]!.responseParts);
  expect(response).toContain("codex heard");
  expect(response).not.toContain("User: SLOW check this");
});
