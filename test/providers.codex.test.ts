import { expect, test } from "bun:test";
import path from "node:path";

import type { CodexHost } from "../src/providers/codex/host.ts";
import { listThreads, type ListHost } from "../src/providers/codex/index.ts";
import { threadItems, threadTitle } from "../src/providers/codex/items.ts";
import type { ServerNotification } from "../src/providers/codex/protocol/ServerNotification.ts";
import type { ServerRequest } from "../src/providers/codex/protocol/ServerRequest.ts";
import type { Thread } from "../src/providers/codex/protocol/v2/Thread.ts";
import { type ThreadListener, ThreadRouter } from "../src/providers/codex/router.ts";
import { CodexSession, labelled } from "../src/providers/codex/session.ts";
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
    text: "Rename the config loader\n[localImage]",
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
