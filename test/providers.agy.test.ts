import { Database } from "bun:sqlite";
import { expect, jest, test } from "bun:test";
import path from "node:path";

import type { SessionNotification, SessionUpdate } from "@agentclientprotocol/sdk";

import { lastReply } from "../src/core/items.ts";
import { Pan } from "../src/core/pan.ts";
import { runningConversations } from "../src/providers/agy/busy.ts";
import { collector } from "../src/providers/agy/history.ts";
import type { AcpHost, AcpListener } from "../src/providers/agy/host.ts";
import { agyDriver, listSessions } from "../src/providers/agy/index.ts";
import { AcpTimeline } from "../src/providers/agy/timeline.ts";
import type { DriverEvent, Profile } from "../src/types.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";
import { fakeCli, openOptions, Recorder } from "./fakes/harness.ts";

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
  await waitForTurnEnd(events);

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
    for (const resume of [null, "s1"]) {
      const rec = new Recorder();
      const instructions = resume ? "coordinate again" : "coordinate";
      const opts = openOptions(profile, { bridge: { ...bridge, instructions }, resume });
      const handle = await driver.open(opts, rec.sink);
      await handle.send({ text: "Ship it" });
      expect(await rec.reply(1)).toBe("heard: Ship it");
      await handle.send({ text: "OPEN_META" });
      expect(JSON.parse(await rec.reply(2))).toEqual({
        antigravity: { systemPrompt: { append: instructions } },
      });
      await handle.close();
    }
  } finally {
    await driver.dispose();
    cli.remove();
  }
});

test("without advertised append, agy puts a pan-bridge note on the first non-slash turn per open and hides it from live, history, and summaries", async () => {
  const sent: string[] = [];
  let replayListener: AcpListener | null = null;
  const { host, calls } = fakeHost((method, params) => {
    if (method === "session/prompt") {
      sent.push(promptText(params));
      return { stopReason: "end_turn" };
    }
    if (method === "session/load") {
      for (const text of sent) {
        replayListener?.update({
          sessionId: "s1",
          update: { sessionUpdate: "user_message_chunk", content: { type: "text", text } },
        } as SessionNotification);
        replayListener?.update({
          sessionId: "s1",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } },
        } as SessionNotification);
      }
      return {};
    }
    return { sessionId: "s1" };
  });
  const baseListen = host.listen.bind(host);
  host.listen = (id: string, listener: AcpListener) => {
    replayListener = listener;
    return baseListen(id, listener);
  };

  const dbPath = path.join(tempHome(), "summaries.db");
  const db = new Database(dbPath);
  db.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT, title TEXT, preview TEXT, agent_name TEXT,
    parent_conversation_id TEXT, workspace_uris TEXT, last_modified_time TEXT,
    status TEXT, not_fully_idle INTEGER, step_count INTEGER
  )`);

  const driver = agyDriver({ host: () => host, summaries: dbPath });
  const events: DriverEvent[] = [];
  const bridge = {
    url: "http://127.0.0.1:7433/mcp",
    headers: { "x-pan-session": "s1" },
    instructions: "use pan's tools, never agent CLIs",
  };
  const handle = await driver.open(
    { ...openOptions({ id: "agy", provider: "agy" }), bridge },
    (e) => events.push(e),
  );

  await handle.send({ text: "/compact" });
  await waitForTurnEnd(events, 1);
  await handle.send({ text: "Use codex to review" });
  await waitForTurnEnd(events, 2);
  await handle.send({ text: "Follow up" });
  await waitForTurnEnd(events, 3);
  await handle.close();

  expect(sent[0]).toBe("/compact");
  expect(sent[1]).toContain("Use codex to review");
  expect(sent[1]).toContain(`<pan-bridge>\n${bridge.instructions}\n</pan-bridge>`);
  expect(sent[2]).toBe("Follow up");

  const liveUsers = events.flatMap((e) =>
    e.type === "item" && e.item.kind === "user" ? [e.item.text] : [],
  );
  expect(liveUsers).toEqual(["/compact", "Use codex to review", "Follow up"]);

  const history = await driver.history("s1", "/w");
  const replayedUsers = history.flatMap((i) => (i.kind === "user" ? [i.text] : []));
  expect(replayedUsers).toEqual(["/compact", "Use codex to review", "Follow up"]);

  db.query(
    `INSERT INTO conversation_summaries VALUES ('s1', '', ?, NULL, NULL, '["file:///w"]', '2026-01-01T00:00:00Z', 'IDLE', 0, 1)`,
  ).run(`${sent[1]?.slice(0, 45)}`);
  db.close();
  const listed = await driver.list();
  expect(listed[0]?.title).toBe("Use codex to review");

  const resumed = await driver.open(
    { ...openOptions({ id: "agy", provider: "agy" }), bridge, resume: "s1" },
    (e) => events.push(e),
  );
  await resumed.send({ text: "Again" });
  await waitForTurnEnd(events, 4);
  await resumed.send({ text: "And again" });
  await waitForTurnEnd(events, 5);
  await resumed.close();
  expect(sent[3]).toContain(`Again\n\n<pan-bridge>`);
  expect(sent[4]).toBe("And again");
  for (const call of calls.filter(
    (c) => c.method === "session/new" || c.method === "session/resume",
  )) {
    expect(call.params).not.toHaveProperty("_meta");
  }

  const silent = await driver.open(
    { ...openOptions({ id: "agy", provider: "agy" }), bridge: { ...bridge, instructions: "" } },
    (e) => events.push(e),
  );
  await silent.send({ text: "Quiet" });
  await waitForTurnEnd(events, 6);
  await silent.close();
  expect(sent[5]).toBe("Quiet");
});
