import { Database } from "bun:sqlite";
import { expect, jest, test } from "bun:test";
import path from "node:path";

import type {
  CreateElicitationRequest,
  ElicitationSchema,
  SessionNotification,
  SessionUpdate,
} from "@agentclientprotocol/sdk";

import { Pan } from "../src/core/pan.ts";
import { runningConversations } from "../src/providers/agy/busy.ts";
import { collector } from "../src/providers/agy/history.ts";
import type { AcpHost, AcpListener } from "../src/providers/agy/host.ts";
import { agyDriver, listSessions } from "../src/providers/agy/index.ts";
import { AcpTimeline } from "../src/providers/agy/timeline.ts";
import { lastReply } from "../src/shared/items.ts";
import type { DriverEvent, Profile } from "../src/types.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";
import { fakeCli, openOptions, Recorder, until } from "./fakes/harness.ts";

const fixture = path.join(import.meta.dir, "fixtures", "agy-updates.json");
const updates = (await Bun.file(fixture).json()) as SessionUpdate[];

type Respond = (method: string, params: Record<string, unknown>) => unknown;

/** An in-memory stand-in for one `agy acp` process. */
function fakeHost(respond: Respond = () => ({})) {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const listeners = new Map<string, AcpListener>();
  const agent = {
    request: async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params });
      return Promise.resolve(respond(method, params));
    },
    notify: async () => Promise.resolve(),
  };
  const host = {
    agent: async () => Promise.resolve(agent),
    hold: () => () => undefined,
    hasListener: (id: string) => listeners.has(id),
    isListener: (id: string, listener: AcpListener) => listeners.get(id) === listener,
    listen: (id: string, listener: AcpListener) => {
      listeners.set(id, listener);
      return () => {
        if (listeners.get(id) === listener) {
          listeners.delete(id);
        }
      };
    },
    dispose: async () => Promise.resolve(),
  } as unknown as AcpHost;
  return { host, calls, listeners };
}

test("agy timeline coalesces chunks and folds tool updates", () => {
  const { collect, items } = collector();
  const meta: DriverEvent[] = [];
  const timeline = new AcpTimeline((e) => (e.type === "meta" ? meta.push(e) : collect(e)), true);
  for (const update of updates) {
    timeline.apply(update);
  }
  const shown = items().map((i) =>
    i.kind === "tool"
      ? `tool ${i.action} ${i.targets.join()} ${i.status} ${i.output}`
      : `${i.kind} ${i.kind === "notice" ? "" : i.text}`,
  );
  expect(shown).toEqual([
    "user List the files",
    "reasoning Use ls.",
    "tool run ls -1 done a.ts\nb.ts",
    "assistant Two files: a.ts and b.ts.",
  ]);
  expect(meta).toEqual([{ type: "meta", title: "List files" }]);
});

test("agy shares one host across list, history, and live sessions while protecting live listeners", async () => {
  const hosts: ReturnType<typeof fakeHost>[] = [];
  const replay: Respond = (method, params) =>
    method === "session/list"
      ? { sessions: [{ sessionId: "live-1", cwd: "/w", title: "Live" }], nextCursor: null }
      : { sessionId: String(params["sessionId"] ?? "live-1") };
  const driver = agyDriver({
    host: () => {
      const made = fakeHost(replay);
      hosts.push(made);
      return made.host;
    },
    summaries: "/nonexistent",
  });
  const profile: Profile = { id: "agy", provider: "agy" };
  const events: DriverEvent[] = [];
  const opts = {
    cwd: "/w",
    profile,
    resume: "live-1",
    permissions: "ask" as const,
    bridge: null,
    ephemeral: false,
    readOnly: false,
    model: null,
  };
  await driver.list();
  await driver.open(opts, (e) => events.push(e));
  expect(hosts).toHaveLength(1);
  const [shared] = hosts;
  const liveListener = shared?.listeners.get("live-1");
  expect(liveListener).toBeDefined();

  // History read for a live session skips session/load+close so the live listener stays intact.
  expect(await driver.history("live-1", "/w")).toEqual([]);
  expect(shared?.listeners.get("live-1")).toBe(liveListener);
  expect(shared?.calls.map((c) => c.method)).toEqual([
    "session/list",
    "session/resume",
    "session/set_mode",
  ]);
  const note = { sessionId: "live-1", update: updates[5] } as SessionNotification;
  liveListener?.update(note);
  expect(events.some((e) => e.type === "delta" && e.text === "Two files: ")).toBe(true);

  // History read for a closed session reuses the same host.
  await driver.history("closed-1", "/w");
  expect(hosts).toHaveLength(1);
  expect(shared?.calls.slice(-2).map((c) => [c.method, c.params["sessionId"]])).toEqual([
    ["session/load", "closed-1"],
    ["session/close", "closed-1"],
  ]);
});

test("agy open waits for an in-flight history read of the same session before resuming", async () => {
  let releaseLoad = () => {};
  const order: string[] = [];
  const { host } = fakeHost(async (method, params) => {
    order.push(`${method}:${String(params["sessionId"] ?? "")}`);
    if (method === "session/load") {
      await new Promise<void>((resolve) => {
        releaseLoad = resolve;
      });
    }
    return { sessionId: String(params["sessionId"] ?? "s1") };
  });
  const driver = agyDriver({ host: () => host, summaries: "/nonexistent" });
  const profile: Profile = { id: "agy", provider: "agy" };
  const reading = driver.history("s1", "/w");
  await Bun.sleep(10);
  const opening = driver.open({ ...openOptions(profile), resume: "s1" }, () => undefined);
  await Bun.sleep(10);
  expect(order).toEqual(["session/load:s1"]);
  releaseLoad();
  await Promise.all([reading, opening]);
  expect(order).toEqual([
    "session/load:s1",
    "session/close:s1",
    "session/resume:s1",
    "session/set_mode:s1",
  ]);
});

test("agy open that fails after session/new closes the new session on the shared agy acp", async () => {
  const respond: Respond = (method) => {
    if (method === "session/set_mode") {
      throw new Error("mode refused");
    }
    return { sessionId: "new-1" };
  };
  const { host, calls, listeners } = fakeHost(respond);
  const driver = agyDriver({ host: () => host, summaries: "/nonexistent" });
  const profile: Profile = { id: "agy", provider: "agy" };
  await expect(driver.open(openOptions(profile), () => undefined)).rejects.toThrow("mode refused");
  expect(calls.map((c) => [c.method, c.params["sessionId"]])).toEqual([
    ["session/new", undefined],
    ["session/set_mode", "new-1"],
    ["session/close", "new-1"],
  ]);
  expect(listeners.size).toBe(0);
});

function summariesDb() {
  const file = path.join(tempHome(), "conversation_summaries.db");
  const db = new Database(file);
  db.run(
    `CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, status text NOT NULL DEFAULT "", not_fully_idle numeric NOT NULL DEFAULT false)`,
  );
  const insert = db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?)");
  insert.run("running", "CASCADE_RUN_STATUS_RUNNING", 0);
  insert.run("open", "CASCADE_RUN_STATUS_IDLE", 1);
  insert.run("idle", "CASCADE_RUN_STATUS_IDLE", 0);
  db.close();
  return file;
}

test("agy listing pages through session/list and flags conversations agy reports running", async () => {
  const busy = runningConversations(summariesDb());
  expect([...busy].toSorted()).toEqual(["open", "running"]);
  const pages: Record<string, unknown> = {
    first: { sessions: [{ sessionId: "running", cwd: "/a", title: "A" }], nextCursor: "p2" },
    p2: {
      sessions: [{ sessionId: "idle", cwd: "/b", updatedAt: "2026-12-01T10:00:00Z" }],
      nextCursor: null,
    },
  };
  const { host } = fakeHost((_m, params) => pages[String(params["cursor"] ?? "first")]);
  const sessions = await listSessions(host, busy);
  expect(sessions.map((s) => [s.nativeId, s.busyElsewhere])).toEqual([
    ["running", true],
    ["idle", false],
  ]);
  expect(sessions[1]).toMatchObject({
    title: "(untitled)",
    updatedAt: Date.parse("2026-12-01T10:00:00Z"),
  });
});

test("detail() during an agy resume waits for resume instead of returning empty history", async () => {
  let releaseResume = () => {};
  const hostRef: { current: ReturnType<typeof fakeHost> | null } = { current: null };
  hostRef.current = fakeHost(async (method, params) => {
    if (method === "session/list") {
      return { sessions: [{ sessionId: "s1", cwd: "/w", title: "Saved" }], nextCursor: null };
    }
    if (method === "session/load") {
      const listener = hostRef.current?.listeners.get("s1");
      for (const update of updates) {
        listener?.update({ sessionId: "s1", update } as SessionNotification);
      }
      return {};
    }
    if (method === "session/resume") {
      await new Promise<void>((resolve) => {
        releaseResume = resolve;
      });
      return { sessionId: String(params["sessionId"]) };
    }
    return { sessionId: String(params["sessionId"] ?? "s1") };
  });
  const agy = agyDriver({ host: () => hostRef.current!.host, summaries: "/nonexistent" });
  const pan = new Pan({
    config: testConfig(tempHome()),
    drivers: { ...fakeDrivers().drivers, agy },
  });
  try {
    const sending = pan.send({ ids: ["agy:s1"], text: "next" });
    const deadline = Date.now() + 2000;
    while (
      !hostRef.current.calls.some((c) => c.method === "session/resume") &&
      Date.now() < deadline
    ) {
      await Bun.sleep(5);
    }
    const detailPromise = pan.detail("agy:s1");
    await Bun.sleep(10);
    releaseResume();
    const [detail] = await Promise.all([detailPromise, sending]);
    expect(detail.items.some((i) => i.kind === "assistant" && i.text.includes("Two files"))).toBe(
      true,
    );
  } finally {
    await pan.dispose();
  }
});

test("agy default host inherits env from a custom agy profile", async () => {
  const seenEnvs: Record<string, string>[] = [];
  const profile: Profile = {
    id: "agy",
    provider: "agy",
    env: { AGY_CUSTOM_FLAG: "enabled" },
  };
  const driver = agyDriver({
    profile,
    host: (env) => {
      seenEnvs.push(env);
      return fakeHost((method) =>
        method === "session/list" ? { sessions: [], nextCursor: null } : { sessionId: "s1" },
      ).host;
    },
    summaries: "/nonexistent",
  });
  await driver.list();
  await driver.open(openOptions(profile), () => undefined);
  expect(seenEnvs).toEqual([{ AGY_CUSTOM_FLAG: "enabled" }]);
});

test("agy listing reads conversation_summaries.db (including sub-agents and NULLs) without booting agy acp", async () => {
  const file = path.join(tempHome(), "conversation_summaries.db");
  const db = new Database(file);
  db.run(`CREATE TABLE conversation_summaries (
    conversation_id text PRIMARY KEY,
    title text,
    preview text,
    agent_name text,
    step_count integer NOT NULL DEFAULT 0,
    workspace_uris text,
    last_modified_time text,
    status text,
    not_fully_idle numeric,
    parent_conversation_id text
  )`);
  const insert = db.prepare(
    "INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  insert.run(
    "main-1",
    "Main",
    "first",
    "",
    10,
    '["file:///work/app"]',
    "2026-12-11 10:00:00+00:00",
    "CASCADE_RUN_STATUS_RUNNING",
    0,
    null,
  );
  insert.run(
    "preview-only",
    null,
    "Fallback title",
    null,
    2,
    '["file:///tmp/x"]',
    null,
    null,
    1,
    "",
  );
  insert.run(
    "sub-1",
    "",
    "",
    "research",
    42,
    '["file:///work/app"]',
    "2026-12-11 10:01:00+00:00",
    "CASCADE_RUN_STATUS_IDLE",
    0,
    "main-1",
  );
  insert.run(
    "empty-1",
    "",
    "",
    "",
    0,
    '["file:///work/app"]',
    "2026-12-11 10:00:00+00:00",
    "",
    0,
    "",
  );
  db.close();

  const made = fakeHost();
  let agentCalls = 0;
  const host = {
    ...made.host,
    agent: async () => {
      agentCalls += 1;
      return made.host.agent();
    },
  } as unknown as AcpHost;
  const driver = agyDriver({ summaries: file, host: () => host });
  const listed = await driver.list();
  expect(agentCalls).toBe(0);
  expect(listed).toEqual([
    {
      nativeId: "main-1",
      title: "Main",
      lastMessage: "",
      cwd: "/work/app",
      updatedAt: Date.parse("2026-12-11T10:00:00+00:00"),
      model: null,
      effort: null,
      context: null,
      busyElsewhere: true,
    },
    {
      nativeId: "preview-only",
      title: "Fallback title",
      lastMessage: "",
      cwd: "/tmp/x",
      updatedAt: 0,
      model: null,
      effort: null,
      context: null,
      busyElsewhere: true,
    },
    {
      parent: "main-1",
      nativeId: "sub-1",
      title: "research",
      lastMessage: "",
      cwd: "/work/app",
      updatedAt: Date.parse("2026-12-11T10:01:00+00:00"),
      model: null,
      effort: null,
      context: null,
      busyElsewhere: false,
    },
  ]);
});

const GENERIC_400 = "INVALID_ARGUMENT (code 400): Request contains an invalid argument.";

function chunkNotification(sessionId: string, text: string): SessionNotification {
  return {
    sessionId,
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
  } as SessionNotification;
}

function usageNotification(sessionId: string): SessionNotification {
  return {
    sessionId,
    update: { sessionUpdate: "usage_update", used: 430_000, size: 1_000_000 },
  } as SessionNotification;
}

function promptText(params: Record<string, unknown>) {
  const blocks = params["prompt"] as { type: string; text?: string }[];
  return blocks.find((b) => b.type === "text")?.text ?? "";
}

async function waitForTurnEnd(events: DriverEvent[], count = 1) {
  const deadline = Date.now() + 2000;
  while (
    events.filter((e) => e.type === "turn" && e.phase === "ended").length < count &&
    Date.now() < deadline
  ) {
    await Bun.sleep(5);
  }
}

test("agy auto-continues once on generic mid-stream 400 and keeps error out of lastReply", async () => {
  let attempt = 0;
  const hostRef: { current: ReturnType<typeof fakeHost> | null } = { current: null };
  hostRef.current = fakeHost((method) => {
    if (method !== "session/prompt") {
      return { sessionId: "s1" };
    }
    attempt += 1;
    const listener = hostRef.current?.listeners.get("s1");
    if (attempt === 1) {
      listener?.update(chunkNotification("s1", "Working on it."));
      listener?.update(chunkNotification("s1", `\n⚠ ${GENERIC_400}\n`));
      listener?.update(usageNotification("s1"));
      return { stopReason: "end_turn" };
    }
    listener?.update(chunkNotification("s1", "Recovered cleanly."));
    return { stopReason: "end_turn" };
  });
  const driver = agyDriver({ host: () => hostRef.current!.host, summaries: "/nonexistent" });
  const events: DriverEvent[] = [];
  const { collect, items } = collector();
  const handle = await driver.open(openOptions({ id: "agy", provider: "agy" }), (e) => {
    events.push(e);
    collect(e);
  });
  await handle.send({ text: "dispatch wave 2" });
  await waitForTurnEnd(events);

  const prompts = hostRef.current.calls
    .filter((c) => c.method === "session/prompt")
    .map((c) => promptText(c.params));
  expect(prompts).toHaveLength(2);
  expect(prompts[0]).toBe("dispatch wave 2");
  expect(prompts[1]).toContain("INVALID_ARGUMENT");
  expect(prompts[1]).not.toContain("dispatch wave 2");

  const turns = events.filter((e) => e.type === "turn");
  expect(turns).toEqual([
    { type: "turn", phase: "started", error: null },
    { type: "turn", phase: "ended", error: null },
  ]);
  expect(items().filter((i) => i.kind === "user")).toHaveLength(1);
  expect(
    items().some((i) => i.kind === "notice" && i.level === "error" && i.text === GENERIC_400),
  ).toBe(true);
  expect(lastReply(items())).toBe("Working on it.\n\nRecovered cleanly.");
});

test("agy caps generic 400 continuations at 2 and ends the turn with an error", async () => {
  const hostRef: { current: ReturnType<typeof fakeHost> | null } = { current: null };
  hostRef.current = fakeHost((method) => {
    if (method !== "session/prompt") {
      return { sessionId: "s1" };
    }
    hostRef.current?.listeners.get("s1")?.update(chunkNotification("s1", `\n⚠ ${GENERIC_400}\n`));
    return { stopReason: "end_turn" };
  });
  const driver = agyDriver({ host: () => hostRef.current!.host, summaries: "/nonexistent" });
  const events: DriverEvent[] = [];
  const { collect, items } = collector();
  const handle = await driver.open(openOptions({ id: "agy", provider: "agy" }), (e) => {
    events.push(e);
    collect(e);
  });
  await handle.send({ text: "go" });
  await waitForTurnEnd(events);

  const prompts = hostRef.current.calls.filter((c) => c.method === "session/prompt");
  expect(prompts).toHaveLength(3);
  expect(events.filter((e) => e.type === "turn")).toEqual([
    { type: "turn", phase: "started", error: null },
    { type: "turn", phase: "ended", error: GENERIC_400 },
  ]);
  expect(items().filter((i) => i.kind === "notice" && i.level === "error")).toHaveLength(3);
});

test("agy surfaces non-retryable executor errors without retrying", async () => {
  const forbidden = "PERMISSION_DENIED (code 403): Account suspended.";
  const hostRef: { current: ReturnType<typeof fakeHost> | null } = { current: null };
  hostRef.current = fakeHost((method) => {
    if (method !== "session/prompt") {
      return { sessionId: "s1" };
    }
    hostRef.current?.listeners.get("s1")?.update(chunkNotification("s1", `\n⚠ ${forbidden}\n`));
    return { stopReason: "end_turn" };
  });
  const driver = agyDriver({ host: () => hostRef.current!.host, summaries: "/nonexistent" });
  const events: DriverEvent[] = [];
  const handle = await driver.open(openOptions({ id: "agy", provider: "agy" }), (e) =>
    events.push(e),
  );
  await handle.send({ text: "go" });
  await waitForTurnEnd(events);

  expect(hostRef.current.calls.filter((c) => c.method === "session/prompt")).toHaveLength(1);
  expect(events.filter((e) => e.type === "turn")).toEqual([
    { type: "turn", phase: "started", error: null },
    { type: "turn", phase: "ended", error: forbidden },
  ]);
});

test("agy skips continuation when interrupted during a failing prompt", async () => {
  let releasePrompt = () => {};
  const hostRef: { current: ReturnType<typeof fakeHost> | null } = { current: null };
  hostRef.current = fakeHost(async (method) => {
    if (method !== "session/prompt") {
      return { sessionId: "s1" };
    }
    await new Promise<void>((resolve) => {
      releasePrompt = resolve;
    });
    hostRef.current?.listeners.get("s1")?.update(chunkNotification("s1", `\n⚠ ${GENERIC_400}\n`));
    return { stopReason: "end_turn" };
  });
  const driver = agyDriver({ host: () => hostRef.current!.host, summaries: "/nonexistent" });
  const events: DriverEvent[] = [];
  const handle = await driver.open(openOptions({ id: "agy", provider: "agy" }), (e) =>
    events.push(e),
  );
  await handle.send({ text: "go" });
  await Bun.sleep(10);
  await handle.interrupt();
  releasePrompt();
  await waitForTurnEnd(events);

  expect(hostRef.current.calls.filter((c) => c.method === "session/prompt")).toHaveLength(1);
  expect(events.filter((e) => e.type === "turn")).toEqual([
    { type: "turn", phase: "started", error: null },
    { type: "turn", phase: "ended", error: null },
  ]);
});

test("agy skips continuation when user already queued a follow-up message", async () => {
  let releaseFirst = () => {};
  let attempt = 0;
  const hostRef: { current: ReturnType<typeof fakeHost> | null } = { current: null };
  hostRef.current = fakeHost(async (method) => {
    if (method !== "session/prompt") {
      return { sessionId: "s1" };
    }
    attempt += 1;
    if (attempt === 1) {
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      hostRef.current?.listeners.get("s1")?.update(chunkNotification("s1", `\n⚠ ${GENERIC_400}\n`));
      return { stopReason: "end_turn" };
    }
    hostRef.current?.listeners.get("s1")?.update(chunkNotification("s1", "Handled follow-up."));
    return { stopReason: "end_turn" };
  });
  const driver = agyDriver({ host: () => hostRef.current!.host, summaries: "/nonexistent" });
  const events: DriverEvent[] = [];
  const handle = await driver.open(openOptions({ id: "agy", provider: "agy" }), (e) =>
    events.push(e),
  );
  await handle.send({ text: "first" });
  await Bun.sleep(10);
  await handle.send({ text: "second" });
  releaseFirst();
  await waitForTurnEnd(events);

  const prompts = hostRef.current.calls
    .filter((c) => c.method === "session/prompt")
    .map((c) => promptText(c.params));
  expect(prompts).toEqual(["first", "second"]);
  expect(events.filter((e) => e.type === "turn")).toEqual([
    { type: "turn", phase: "started", error: null },
    { type: "turn", phase: "ended", error: null },
  ]);
});

test("AgySession.close clears queued prompts and bounds a hung session/close RPC", async () => {
  let releaseFirst = () => {};
  const { host, calls } = fakeHost(async (method) => {
    if (method === "session/prompt") {
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      return { stopReason: "end_turn" };
    }
    if (method === "session/close") {
      return new Promise(() => undefined);
    }
    return { sessionId: "s1" };
  });
  const driver = agyDriver({ host: () => host, summaries: "/nonexistent" });
  const events: DriverEvent[] = [];
  const handle = await driver.open(openOptions({ id: "agy", provider: "agy" }), (e) =>
    events.push(e),
  );
  await handle.send({ text: "first" });
  await Bun.sleep(10);
  await handle.send({ text: "queued-after-close" });

  jest.useFakeTimers();
  try {
    const closing = handle.close();
    jest.advanceTimersByTime(2500);
    await closing;
  } finally {
    jest.useRealTimers();
  }
  releaseFirst();
  await Bun.sleep(0);
  expect(events.some((e) => e.type === "turn" && e.phase === "ended")).toBe(false);

  const prompts = calls
    .filter((c) => c.method === "session/prompt")
    .map((c) => promptText(c.params));
  expect(prompts).toEqual(["first"]);
});

test("agy uses advertised system prompt append on new and resume without changing user turns", async () => {
  const cli = fakeCli("agy");
  const driver = agyDriver();
  const profile: Profile = { id: "agy", provider: "agy" };
  const bridge = { url: "http://127.0.0.1:7433/mcp", headers: {} };
  try {
    for (const connection of [null, bridge]) {
      for (const resume of [null, "s1"]) {
        const rec = new Recorder();
        const systemPrompt = resume ? "coordinate again" : "coordinate";
        const opts = openOptions(profile, { bridge: connection, systemPrompt, resume });
        const handle = await driver.open(opts, rec.sink);
        await handle.send({ text: "Ship it" });
        expect(await rec.reply(1)).toBe("heard: Ship it");
        await handle.send({ text: "OPEN_META" });
        expect(JSON.parse(await rec.reply(2))).toEqual({
          antigravity: { systemPrompt: { append: systemPrompt } },
        });
        await handle.close();
      }
    }
  } finally {
    await driver.dispose();
    cli.remove();
  }
});

function replayingHost() {
  const sent: string[] = [];
  const { host, calls, listeners } = fakeHost((method, params) => {
    if (method === "session/prompt") {
      sent.push(promptText(params));
      return { stopReason: "end_turn" };
    }
    if (method === "session/load") {
      const listener = listeners.get("s1");
      for (const text of sent) {
        listener?.update({
          sessionId: "s1",
          update: { sessionUpdate: "user_message_chunk", content: { type: "text", text } },
        });
        listener?.update(chunkNotification("s1", "ok"));
      }
      return {};
    }
    return { sessionId: "s1" };
  });
  return { host, calls, sent };
}

function savePreview(dbPath: string, preview: string) {
  const db = new Database(dbPath);
  db.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT, title TEXT, preview TEXT, agent_name TEXT,
    parent_conversation_id TEXT, workspace_uris TEXT, last_modified_time TEXT,
    status TEXT, not_fully_idle INTEGER, step_count INTEGER
  )`);
  db.query(
    `INSERT INTO conversation_summaries VALUES ('s1', '', ?, NULL, NULL, '["file:///w"]', '2026-01-01T00:00:00Z', 'IDLE', 0, 1)`,
  ).run(preview);
  db.close();
}

test("agy without append hides the unbridged fallback from live turns, history and summaries", async () => {
  const { host, sent, calls } = replayingHost();
  const dbPath = path.join(tempHome(), "summaries.db");
  const driver = agyDriver({ host: () => host, summaries: dbPath });
  const events: DriverEvent[] = [];
  const profile: Profile = { id: "agy", provider: "agy" };
  const systemPrompt = "Give advice only";
  const handle = await driver.open(openOptions(profile, { bridge: null, systemPrompt }), (e) =>
    events.push(e),
  );

  const turns = ["/compact", "Use codex to review", "Follow up"];
  for (const [index, text] of turns.entries()) {
    await handle.send({ text });
    await waitForTurnEnd(events, index + 1);
  }
  await handle.close();

  expect(calls.find((c) => c.method === "session/new")?.params).not.toHaveProperty("_meta");
  expect(sent).toEqual(
    turns.with(1, `Use codex to review\n\n<pan-bridge>\n${systemPrompt}\n</pan-bridge>`),
  );

  const liveUsers = events.flatMap((e) =>
    e.type === "item" && e.item.kind === "user" ? [e.item.text] : [],
  );
  expect(liveUsers).toEqual(turns);
  const history = await driver.history("s1", "/w");
  const replayedUsers = history.flatMap((i) => (i.kind === "user" ? [i.text] : []));
  expect(replayedUsers).toEqual(turns);

  savePreview(dbPath, sent[1]?.slice(0, 45) ?? "");
  const listed = await driver.list();
  expect(listed[0]?.title).toBe("Use codex to review");
});

test("agy history shows an image after the message without exposing the hidden note", async () => {
  const text = "look\n\n<pan-bridge>\nhidden\n</pan-bridge>";
  const { host, listeners } = fakeHost((method) => {
    if (method === "session/load") {
      for (const content of [
        { type: "text" as const, text },
        { type: "image" as const, data: "", mimeType: "image/png" },
      ]) {
        listeners
          .get("s1")
          ?.update({ sessionId: "s1", update: { sessionUpdate: "user_message_chunk", content } });
      }
    }
    return {};
  });
  const driver = agyDriver({ host: () => host, summaries: "/nonexistent" });
  const history = await driver.history("s1", "/w");
  expect(history.map((i) => i.kind === "user" && i.text)).toEqual(["look\n\n[image]"]);
});

test("agy without append sends the current instructions once on resume and skips absent guidance", async () => {
  const { host, sent, calls } = replayingHost();
  const driver = agyDriver({ host: () => host, summaries: "/nonexistent" });
  const profile: Profile = { id: "agy", provider: "agy" };
  const events: DriverEvent[] = [];
  const bridge = { url: "http://127.0.0.1:7433/mcp", headers: {} };
  const resumed = await driver.open(
    openOptions(profile, { bridge, resume: "s1", systemPrompt: "Use pan" }),
    (e) => events.push(e),
  );
  await resumed.send({ text: "Again" });
  await waitForTurnEnd(events, 1);
  await resumed.send({ text: "And again" });
  await waitForTurnEnd(events, 2);
  await resumed.close();
  expect(calls.find((c) => c.method === "session/resume")?.params).not.toHaveProperty("_meta");

  const silent = await driver.open(openOptions(profile, { bridge }), (e) => events.push(e));
  await silent.send({ text: "Quiet" });
  await waitForTurnEnd(events, 3);
  await silent.close();
  expect(sent).toEqual(["Again\n\n<pan-bridge>\nUse pan\n</pan-bridge>", "And again", "Quiet"]);
});

const pick = { type: "string", title: "Pick one", enum: ["Alpha", "Beta"] };
const other = { type: "string", title: "Other" };
const many = { type: "array", title: "Pick several", items: pick };

async function questionSession() {
  const { host, listeners } = fakeHost(() => ({ sessionId: "s1" }));
  const driver = agyDriver({ host: () => host });
  const rec = new Recorder();
  const opts = openOptions({ id: "agy", provider: "agy" }, { readOnly: true });
  const handle = await driver.open(opts, rec.sink);
  const listener = listeners.get(handle.nativeId)!;
  const controller = new AbortController();
  return { handle, rec, listener, controller };
}

function form(properties: ElicitationSchema["properties"]): CreateElicitationRequest {
  return {
    sessionId: "s1",
    mode: "form",
    message: "The agent has a question.",
    requestedSchema: { type: "object", properties },
  };
}

test("agy asks read-only users each question in turn and accepts free text without an other field", async () => {
  const { handle, rec, listener, controller } = await questionSession();
  const request = form({ q1_other: other, q1: pick, q2: { ...pick, title: "Pick another" } });
  const response = listener.elicitation(request, controller.signal);
  const first = await rec.prompt((p) => p.id.endsWith("#0"));
  expect(rec.prompts()).toHaveLength(1);
  expect(first).toMatchObject({ kind: "question", title: "Pick one", detail: "1/2" });
  await expect(handle.answer(first.id, "2")).rejects.toThrow("unknown option");
  await handle.answer(first.id, "1");
  const second = await rec.prompt((p) => p.id.endsWith("#1"));
  expect(second).toMatchObject({ title: "Pick another", detail: "2/2" });
  await handle.answer(second.id, "text", "another");
  expect(await response).toEqual({
    action: "accept",
    content: { q1: "Beta", q2: "another" },
  });
  expect(rec.events.filter((e) => e.type === "prompt_resolved")).toEqual([
    { type: "prompt_resolved", promptId: first.id, outcome: "allowed" },
    { type: "prompt_resolved", promptId: second.id, outcome: "allowed" },
  ]);
});

test("agy returns clicked arrays and preserves unmatched text with or without an other field", async () => {
  const { handle, rec, listener, controller } = await questionSession();
  const request = form({ q1: many, q2: many, q2_other: other, q3: many });
  const response = listener.elicitation(request, controller.signal);
  await handle.answer((await rec.prompt((p) => p.id.endsWith("#0"))).id, "1");
  await handle.answer((await rec.prompt((p) => p.id.endsWith("#1"))).id, "text", "Alpha, custom");
  await handle.answer((await rec.prompt((p) => p.id.endsWith("#2"))).id, "text", "custom");
  expect(await response).toEqual({
    action: "accept",
    content: { q1: ["Beta"], q2_other: "Alpha, custom", q3: ["custom"] },
  });
});

test("agy validates typed answers without advancing the form on invalid input", async () => {
  const { handle, rec, listener, controller } = await questionSession();
  const request = form({
    enabled: { type: "boolean" },
    verbose: { type: "boolean" },
    count: { type: "integer" },
    weight: { type: "number" },
    note: { type: "string", title: "Note" },
  });
  const response = listener.elicitation(request, controller.signal);
  const enabled = await rec.prompt((p) => p.id.endsWith("#0"));
  expect(enabled.options.map((o) => o.label)).toEqual(["Yes", "No"]);
  await handle.answer(enabled.id, "0");
  const verbose = await rec.prompt((p) => p.id.endsWith("#1"));
  await expect(handle.answer(verbose.id, "text", "maybe")).rejects.toThrow();
  await handle.answer(verbose.id, "text", "false");
  const count = await rec.prompt((p) => p.id.endsWith("#2"));
  await expect(handle.answer(count.id, "text", "1.5")).rejects.toThrow();
  await handle.answer(count.id, "text", "3");
  const weight = await rec.prompt((p) => p.id.endsWith("#3"));
  await expect(handle.answer(weight.id, "text", "Infinity")).rejects.toThrow();
  await handle.answer(weight.id, "text", "2.5");
  const note = await rec.prompt((p) => p.title === "Note");
  expect(note.options).toEqual([]);
  await handle.answer(note.id, "text", "ok");
  expect(await response).toEqual({
    action: "accept",
    content: { enabled: true, verbose: false, count: 3, weight: 2.5, note: "ok" },
  });
});

for (const reason of ["abort", "close", "interrupt", "exit", "deny", "cancel"] as const) {
  test(`agy discards a partially answered form on ${reason}`, async () => {
    const { handle, rec, listener, controller } = await questionSession();
    const response = listener.elicitation(form({ q1: pick, q2: pick }), controller.signal);
    await handle.answer((await rec.prompt((p) => p.id.endsWith("#0"))).id, "0");
    const prompt = await rec.prompt((p) => p.id.endsWith("#1"));
    if (reason === "abort") {
      controller.abort();
    } else if (reason === "exit") {
      listener.exit("exited");
    } else if (reason === "deny" || reason === "cancel") {
      await handle.answer(prompt.id, reason);
    } else {
      await handle[reason]();
    }
    expect(await response).toEqual({ action: reason === "deny" ? "decline" : "cancel" });
    controller.abort();
    expect(
      rec.events.filter((e) => e.type === "prompt_resolved" && e.promptId === prompt.id),
    ).toEqual([
      {
        type: "prompt_resolved",
        promptId: prompt.id,
        outcome: reason === "deny" ? "denied" : "cancelled",
      },
    ]);
    await expect(handle.answer(prompt.id, "0")).rejects.toThrow("no pending request");
  });
}

test("agy cancels URL, empty, unsupported and already aborted forms without prompting", async () => {
  const { rec, listener, controller } = await questionSession();
  const url: CreateElicitationRequest = {
    sessionId: "s1",
    mode: "url",
    url: "https://example.com",
    elicitationId: "1",
    message: "Open",
  };
  for (const request of [
    url,
    form({}),
    form({ nested: { type: "object" }, nested_other: other }),
  ]) {
    expect(await listener.elicitation(request, controller.signal)).toEqual({ action: "cancel" });
  }
  controller.abort();
  expect(await listener.elicitation(form({ q1: pick }), controller.signal)).toEqual({
    action: "cancel",
  });
  expect(rec.prompts()).toEqual([]);
});

test("concurrent agy history readers receive the same replay once its listener is installed", async () => {
  let finish!: () => void;
  const replay = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const { host, calls, listeners } = fakeHost((method) =>
    method === "session/load" ? replay : {},
  );
  const driver = agyDriver({ host: () => host, summaries: "/nonexistent" });
  const first = driver.history("saved", "/work");
  const listener = await until(() => listeners.get("saved"));
  const second = driver.history("saved", "/work");
  for (const update of updates) {
    listener.update({ sessionId: "saved", update });
  }
  finish();
  expect(await first).toHaveLength(4);
  expect(await second).toEqual(await first);
  expect(calls.map((c) => c.method)).toEqual(["session/load", "session/close"]);
});

test("interrupting agy during prompt preparation prevents session/prompt", async () => {
  const { host, calls } = fakeHost(() => ({ sessionId: "s1" }));
  const driver = agyDriver({ host: () => host, summaries: "/nonexistent" });
  const rec = new Recorder();
  const handle = await driver.open(openOptions({ id: "agy", provider: "agy" }), rec.sink);
  const sending = handle.send({ text: "cancel immediately" });
  await handle.interrupt();
  await sending;
  await rec.reply(1);
  await handle.close();
  expect(calls.some((c) => c.method === "session/prompt")).toBe(false);
});
