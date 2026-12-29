import { Database } from "bun:sqlite";
import { expect, jest, test } from "bun:test";
import { utimesSync } from "node:fs";
import path from "node:path";

import { Pan } from "../src/core/pan.ts";
import type { CodexHost } from "../src/providers/codex/host.ts";
import { codexDriver, listThreads, type ListHost } from "../src/providers/codex/index.ts";
import { threadItems, threadTitle } from "../src/providers/codex/items.ts";
import type { ServerNotification } from "../src/providers/codex/protocol/ServerNotification.ts";
import type { ServerRequest } from "../src/providers/codex/protocol/ServerRequest.ts";
import type { Thread } from "../src/providers/codex/protocol/v2/Thread.ts";
import { type ThreadListener, ThreadRouter } from "../src/providers/codex/router.ts";
import { CodexSession, labelled } from "../src/providers/codex/session.ts";
import type { Profile } from "../src/types.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";
import { openOptions } from "./fakes/harness.ts";

const fixture = path.join(import.meta.dir, "fixtures", "codex-thread.json");
const thread = (await Bun.file(fixture).json()) as Thread;

test("codex thread items map to timeline items", () => {
  const items = threadItems(thread);
  expect(items.map((i) => [i.id, i.kind])).toEqual([
    ["i1", "user"],
    ["i2", "reasoning"],
    ["i3", "tool"],
    ["i4", "tool"],
    ["i5", "tool"],
    ["i6", "assistant"],
  ]);
  expect(items[0]).toMatchObject({
    text: "Rename the config loader\n\n[image: shot.png]",
    at: 1764583200000,
  });
  expect(items[2]).toMatchObject({
    name: "shell",
    action: "search",
    summary: "rg loadConfig",
    targets: ["loadConfig"],
    status: "done",
    at: 1764583201500,
  });
  expect(items[3]).toMatchObject({ action: "edit", targets: ["src/config.ts"], status: "failed" });
  expect(items[4]).toMatchObject({
    action: "other",
    targets: ["pan.list_sessions"],
    status: "done",
  });
  expect(threadTitle(thread)).toBe("Rename the config loader and update callers");
});

test("codex listing follows thread/list cursors past the first page", async () => {
  const cursors: unknown[] = [];
  const pages: Record<string, { data: Thread[]; nextCursor: string | null }> = {
    first: { data: [{ ...thread, id: "new" }], nextCursor: "c1" },
    c1: { data: [{ ...thread, id: "old" }], nextCursor: null },
  };
  const host = {
    request: async (_method: string, params: { cursor?: string | null }) => {
      cursors.push(params.cursor);
      return Promise.resolve(pages[params.cursor ?? "first"]);
    },
  } as unknown as ListHost;
  const sessions = await listThreads(host);
  expect(sessions.map((s) => s.nativeId)).toEqual(["new", "old"]);
  expect(sessions[0]).toMatchObject({ model: "gpt-5.5", effort: "medium", context: null });
  expect(cursors).toEqual([null, "c1"]);
});

function recorder() {
  const requests: ServerRequest[] = [];
  const notes: ServerNotification[] = [];
  const listener: ThreadListener = {
    notify: (m) => notes.push(m),
    request: (m) => {
      requests.push(m);
    },
    exit: () => undefined,
  };
  return { listener, requests, notes };
}

test("codex sub-agent approvals route to the parent thread's listener", async () => {
  const router = new ThreadRouter();
  const parent = recorder();
  router.listen("parent", parent.listener);
  router.learn({
    method: "thread/started",
    params: { thread: { id: "child", parentThreadId: "parent" } },
  });
  router.learn({
    method: "item/started",
    params: {
      threadId: "child",
      item: {
        type: "collabAgentToolCall",
        senderThreadId: "child",
        receiverThreadIds: ["grandchild"],
      },
    },
  });
  expect(router.owner("grandchild")).toBe(parent.listener);
  expect(router.own("child")).toBeUndefined();
  expect(router.owner("stranger")).toBeUndefined();
  const stale = router.listen("parent", parent.listener);
  const fresh = recorder();
  const unlistenFresh = router.listen("parent", fresh.listener);
  stale();
  expect(router.owner("child")).toBe(fresh.listener);
  unlistenFresh();
  expect(router.owner("child")).toBeUndefined();
  expect(router.owner("grandchild")).toBeUndefined();
});

test("CodexSession.close sends thread/unsubscribe only while the host is running", async () => {
  const methods: [string, unknown][] = [];
  let running = true;
  const host = {
    isRunning: () => running,
    request: async (method: string, params: unknown) => {
      methods.push([method, params]);
      if (method === "thread/start") {
        return { thread: { id: "t-1" }, model: "gpt-5" };
      }
      if (method === "skills/list" || method === "model/list") {
        return { data: [], nextCursor: null };
      }
      return {};
    },
    listen: () => () => undefined,
  } as unknown as CodexHost;
  const live = new CodexSession(host, () => undefined);
  await live.open(openOptions({ id: "codex", provider: "codex" }));
  await live.close();
  expect(methods).toContainEqual(["thread/unsubscribe", { threadId: "t-1" }]);

  methods.length = 0;
  const exited = new CodexSession(host, () => undefined);
  await exited.open(openOptions({ id: "codex", provider: "codex" }));
  methods.length = 0;
  running = false;
  await exited.close();
  expect(methods).toEqual([]);
});

test("codex prompts from a sub-agent thread are labelled", () => {
  const message = {
    method: "item/commandExecution/requestApproval",
    id: 7,
    params: { threadId: "abcdef123456", command: "rm -rf build" },
  } as unknown as ServerRequest;
  const prompt = {
    id: "7",
    at: 0,
    kind: "permission" as const,
    title: "shell",
    detail: "",
    options: [],
  };
  expect(labelled(prompt, message, "parent")?.title).toBe("sub-agent abcdef12: shell");
  expect(labelled(prompt, message, "abcdef123456")?.title).toBe("shell");
});

function writeStateDb(file: string, rows: unknown[][]) {
  const db = new Database(file);
  db.run(`CREATE TABLE threads (
    id TEXT PRIMARY KEY,
    cwd TEXT NOT NULL,
    source TEXT NOT NULL,
    archived INTEGER NOT NULL DEFAULT 0,
    name TEXT,
    title TEXT NOT NULL DEFAULT '',
    preview TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL,
    updated_at_ms INTEGER,
    model TEXT,
    reasoning_effort TEXT
  )`);
  const insert = db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  for (const row of rows) {
    insert.run(...(row as Parameters<typeof insert.run>));
  }
  db.close();
}

test("codex listing reads newest state_*.sqlite (including mcp) without booting codex app-server", async () => {
  const home = tempHome();
  const oldDb = path.join(home, "state_6.sqlite");
  writeStateDb(oldDb, [
    ["stale", "/old", "cli", 0, null, "Old DB", "Old DB", 100, 100_000, null, null],
  ]);
  const past = new Date(Date.now() - 60_000);
  utimesSync(oldDb, past, past);
  writeStateDb(path.join(home, "state_5.sqlite"), [
    ["t1", "/work/a", "vscode", 0, "Named thread", "raw", "preview", 200, 200_500, "gpt-6", "high"],
    ["t2", "/work/b", "mcp", 0, null, "Fallback", "MCP body", 150, null, null, null],
    ["t-arch", "/work/c", "cli", 1, null, "Archived", "Archived", 300, 300_000, null, null],
    ["t-sub", "/work/d", '{"subagent":{}}', 0, null, "Sub", "Sub", 400, 400_000, null, null],
    [
      "t-custom",
      "/work/f",
      '{"custom":"x"}',
      0,
      null,
      "Custom",
      "Custom",
      450,
      450_000,
      null,
      null,
    ],
    ["t-unk", "/work/g", "unknown", 0, null, "Unk", "Unk", 460, 460_000, null, null],
    ["t-empty", "/work/e", "cli", 0, null, "", "", 500, 500_000, null, null],
  ]);
  let requests = 0;
  const host = {
    isRunning: () => false,
    request: async () => {
      requests += 1;
      return Promise.resolve({ data: [], nextCursor: null });
    },
    dispose: async () => Promise.resolve(),
  } as unknown as CodexHost;

  const driver = codexDriver({ codexHome: home, host: () => host });
  const listed = await driver.list();
  expect(requests).toBe(0);
  expect(listed).toEqual([
    {
      nativeId: "t1",
      title: "Named thread",
      lastMessage: "",
      cwd: "/work/a",
      updatedAt: 200_500,
      model: "gpt-6",
      effort: "high",
      context: null,
      busyElsewhere: false,
    },
    {
      nativeId: "t2",
      title: "MCP body",
      lastMessage: "",
      cwd: "/work/b",
      updatedAt: 150_000,
      model: null,
      effort: null,
      context: null,
      busyElsewhere: false,
    },
  ]);
});

test("codex listing falls back to thread/list when state db is missing or incompatible", async () => {
  const brokenHome = tempHome();
  const db = new Database(path.join(brokenHome, "state_5.sqlite"));
  db.run("CREATE TABLE wrong (id TEXT)");
  db.close();

  const errors: string[] = [];
  const savedWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => {
    errors.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    let calls = 0;
    const host = {
      isRunning: () => false,
      request: async () => {
        calls += 1;
        return Promise.resolve({ data: [{ ...thread, id: `rpc-${calls}` }], nextCursor: null });
      },
      dispose: async () => Promise.resolve(),
    } as unknown as CodexHost;

    const missing = codexDriver({ codexHome: "/nonexistent", host: () => host });
    expect((await missing.list()).map((s) => s.nativeId)).toEqual(["rpc-1"]);

    const broken = codexDriver({ codexHome: brokenHome, host: () => host });
    expect((await broken.list()).map((s) => s.nativeId)).toEqual(["rpc-2"]);
    expect((await broken.list()).map((s) => s.nativeId)).toEqual(["rpc-3"]);
    expect(errors).toHaveLength(1);
  } finally {
    process.stderr.write = savedWrite;
  }
});

test("codex usage caches while idle and refreshes on reset, live host, or force", async () => {
  let running = false;
  let calls = 0;
  let resetsAt: number | null = Math.floor(Date.now() / 1000) + 3600;
  const host = {
    isRunning: () => running,
    request: async () => {
      calls += 1;
      return Promise.resolve({
        rateLimits: {
          planType: "pro",
          credits: null,
          primary: { usedPercent: calls * 10, windowDurationMins: 300, resetsAt },
          secondary: null,
        },
      });
    },
    dispose: async () => Promise.resolve(),
  } as unknown as CodexHost;

  const driver = codexDriver({ codexHome: "/nonexistent", host: () => host });
  const profile = { id: "codex", provider: "codex" as const };

  const first = await driver.usage(profile, false);
  expect(calls).toBe(1);
  expect(first.windows[0]?.usedPercent).toBe(10);

  // Idle background poll reuses cached report while window hasn't reset.
  const cached = await driver.usage(profile, false);
  expect(calls).toBe(1);
  expect(cached.windows[0]?.usedPercent).toBe(10);

  // Explicit refresh fetches even when idle.
  resetsAt = Math.floor(Date.now() / 1000) - 10;
  const forced = await driver.usage(profile, true);
  expect(calls).toBe(2);
  expect(forced.windows[0]?.usedPercent).toBe(20);

  // Past resetsAt invalidates the idle cache on the next background poll.
  resetsAt = Math.floor(Date.now() / 1000) + 3600;
  const afterReset = await driver.usage(profile, false);
  expect(calls).toBe(3);
  expect(afterReset.windows[0]?.usedPercent).toBe(30);

  // Running host refreshes even on background polls.
  running = true;
  const live = await driver.usage(profile, false);
  expect(calls).toBe(4);
  expect(live.windows[0]?.usedPercent).toBe(40);
});

test("CodexSession.close bounds hung turn/interrupt and thread/unsubscribe RPCs", async () => {
  const ref: { listener: ThreadListener | null } = { listener: null };
  const methods: string[] = [];
  const host = {
    isRunning: () => true,
    request: async (method: string) => {
      methods.push(method);
      if (method === "thread/start") {
        return { thread: { id: "t-hang" }, model: "gpt-5" };
      }
      if (method === "skills/list" || method === "model/list") {
        return { data: [], nextCursor: null };
      }
      if (method === "turn/interrupt" || method === "thread/unsubscribe") {
        return new Promise(() => undefined);
      }
      return {};
    },
    listen: (_id: string, l: ThreadListener) => {
      ref.listener = l;
      return () => undefined;
    },
  } as unknown as CodexHost;

  const session = new CodexSession(host, () => undefined);
  await session.open(openOptions({ id: "codex", provider: "codex" }));
  ref.listener?.notify({
    method: "turn/started",
    params: { threadId: "t-hang", turn: { id: "turn-1" } },
  } as unknown as ServerNotification);

  jest.useFakeTimers();
  try {
    const closing = session.close();
    for (let i = 0; i < 8 && !methods.includes("turn/interrupt"); i++) {
      await Promise.resolve();
    }
    jest.advanceTimersByTime(2500);
    for (let i = 0; i < 8 && !methods.includes("thread/unsubscribe"); i++) {
      await Promise.resolve();
    }
    jest.advanceTimersByTime(2500);
    await closing;
  } finally {
    jest.useRealTimers();
  }
  expect(methods).toContain("turn/interrupt");
  expect(methods).toContain("thread/unsubscribe");
});

test("CodexSession sends developerInstructions independently of MCP on start and resume", async () => {
  const calls: [string, Record<string, unknown>][] = [];
  const host = {
    isRunning: () => true,
    request: async (method: string, params: Record<string, unknown>) => {
      calls.push([method, params]);
      if (method === "thread/start" || method === "thread/resume") {
        return { thread: { id: "t-bridge" }, model: "gpt-5" };
      }
      if (method === "skills/list" || method === "model/list") {
        return { data: [], nextCursor: null };
      }
      return {};
    },
    listen: () => () => undefined,
  } as unknown as CodexHost;

  const bridge = {
    url: "http://127.0.0.1:7433/mcp",
    headers: { "x-pan-session": "s1" },
  };
  const profile = { id: "codex", provider: "codex" as const };
  for (const connection of [null, bridge]) {
    const systemPrompt = connection ? "Use pan" : "Give advice only";
    for (const resume of [null, "t-bridge"]) {
      calls.length = 0;
      const opts = openOptions(profile, { bridge: connection, systemPrompt, resume });
      await new CodexSession(host, () => undefined).open(opts);
      const method = resume ? "thread/resume" : "thread/start";
      const params = calls.find(([m]) => m === method)?.[1];
      expect(params?.["developerInstructions"]).toBe(systemPrompt);
      const mcp = expect.objectContaining({ "mcp_servers.pan.url": bridge.url });
      expect(params?.["config"]).toEqual(connection ? mcp : {});
    }
  }

  calls.length = 0;
  await new CodexSession(host, () => undefined).open(openOptions(profile, { bridge }));
  expect(calls.find(([m]) => m === "thread/start")?.[1]).not.toHaveProperty(
    "developerInstructions",
  );
});

test("interrupting codex during turn/start targets that turn when the ID arrives", async () => {
  const interrupts: unknown[] = [];
  let listener!: ThreadListener;
  const host = {
    listen: (_id: string, value: ThreadListener) => {
      listener = value;
      return () => {};
    },
    request: async (method: string, params: unknown) => {
      if (method === "thread/start") return { thread, model: thread.model };
      if (method === "turn/start") return { turn: { id: "late" } };
      if (method === "turn/interrupt") interrupts.push(params);
      return { data: [], nextCursor: null };
    },
  } as unknown as CodexHost;
  const session = new CodexSession(host, () => {});
  await session.open(openOptions({ id: "codex", provider: "codex" }));
  const sending = session.send({ text: "go" });
  await session.interrupt();
  await sending;
  expect(interrupts).toEqual([{ threadId: thread.id, turnId: "late" }]);
  listener.notify({
    method: "turn/started",
    params: { turn: { id: "late" } },
  } as ServerNotification);
  expect(interrupts).toHaveLength(1);
});

function profileHost(home: string, calls: string[]): CodexHost {
  return {
    listen: () => () => {},
    isRunning: () => true,
    dispose: async () => {},
    request: async (method: string) => {
      calls.push(`${home}:${method}`);
      if (method === "thread/list") return { data: [], nextCursor: null };
      if (method.startsWith("thread/")) return { thread, model: thread.model };
      if (method === "turn/start") return { turn: { id: "first" } };
      return { data: [], nextCursor: null };
    },
  } as unknown as CodexHost;
}

async function resumeBeforeIndexUpdate(core: Pan) {
  const start = await core.start({ cwd: thread.cwd, text: "go", agents: [{ profile: "alias" }] });
  const id = start.sessions[0]!.id;
  try {
    await core.release(id);
    await core.send({ ids: [id], text: "before index update" });
    return id;
  } finally {
    await core.dispose();
  }
}

test("a custom codex home owns released and externally created threads across restarts", async () => {
  const config = testConfig(tempHome());
  const home = tempHome();
  const profiles: Profile[] = [
    { id: "codex", provider: "codex", env: { CODEX_HOME: tempHome() } },
    { id: "team", provider: "codex", env: { CODEX_HOME: home } },
    { id: "alias", provider: "codex", env: { CODEX_HOME: home, ACCOUNT: "alias" } },
  ];
  config.profiles = profiles;
  const calls: string[] = [];
  const options = {
    profiles,
    host: (env: Record<string, string>) => profileHost(env["ACCOUNT"] ?? env["CODEX_HOME"]!, calls),
  };
  const { drivers } = fakeDrivers();
  drivers.codex = codexDriver(options);
  const first = new Pan({ config, drivers });
  const id = await resumeBeforeIndexUpdate(first);
  calls.length = 0;
  writeStateDb(path.join(home, "state_5.sqlite"), [
    [thread.id, thread.cwd, "cli", 0, null, "", "saved", 100, null, null, null],
    ["external", thread.cwd, "cli", 0, null, "", "saved", 101, null, null, null],
  ]);
  drivers.codex = codexDriver(options);
  const core = new Pan({ config, drivers });
  try {
    const listed = await core.sessions({ provider: "codex" });
    expect(listed.map((s) => s.profile)).toEqual(["team", "alias"]);
    expect((await core.detail(id)).items).toEqual(threadItems(thread));
    await core.send({ ids: [id], text: "again" });
    expect(calls.filter((s) => s.endsWith(":thread/read"))).toEqual([
      "alias:thread/read",
      "alias:thread/read",
    ]);
    expect(calls).toContain("alias:thread/resume");
  } finally {
    await core.dispose();
  }
});
