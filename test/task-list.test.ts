import { expect, test } from "bun:test";

import { liveStatus } from "../src/core/items.ts";
import { ReplyStyle } from "../src/core/reply-style.ts";
import { Store } from "../src/core/store.ts";
import { mcpHttpHandler } from "../src/mcp/server.ts";
import { AcpTimeline } from "../src/providers/agy/timeline.ts";
import { claudeTool } from "../src/providers/claude/transcript.ts";
import { mapItem } from "../src/providers/codex/items.ts";
import { workItems } from "../src/shared/agent-output.ts";
import type { Item, ProviderId, SessionInfo } from "../src/types.ts";
import { fakeDrivers, tempHome } from "./fake-driver.ts";
import { panOn } from "./fakes/harness.ts";

function session(provider: ProviderId, state: SessionInfo["state"], status = ""): SessionInfo {
  return {
    id: `${provider}:s1`,
    provider,
    profile: provider,
    nativeId: "s1",
    title: "Test",
    name: null,
    lastMessage: "",
    cwd: "/work",
    updatedAt: 1,
    state,
    attached: true,
    busyElsewhere: false,
    groupId: null,
    parentId: null,
    model: null,
    effort: null,
    context: null,
    permissions: "full",
    ephemeral: false,
    transcriptOnly: false,
    orchestrator: false,
    archived: false,
    status,
  };
}

const STEPS = [
  { title: "Read task-list.ts", status: "done" },
  { title: "Read agent-output.ts", status: "in_progress" },
  { title: "Summarize mode", status: "pending" },
];

async function mcpPost(
  handler: ReturnType<typeof mcpHttpHandler>,
  token: string,
  method: string,
  params?: Record<string, unknown>,
) {
  const req = new Request("http://127.0.0.1/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const res = await handler(req, token);
  return (await res.json()) as { result?: Record<string, unknown>; error?: { message: string } };
}

test("update_steps populates task-list rows for agy, claude, and codex without inflating status", () => {
  const agyItems: Item[] = [];
  const timeline = new AcpTimeline((event) => {
    if (event.type === "item") {
      agyItems.push(event.item);
    }
  }, true);
  timeline.apply({
    sessionUpdate: "tool_call",
    toolCallId: "t1",
    title: "Run update_steps",
    kind: "other",
    status: "in_progress",
    rawInput: { steps: STEPS },
  });
  timeline.apply({
    sessionUpdate: "tool_call",
    toolCallId: "t2",
    title: "File agent-output.ts",
    kind: "read",
    status: "in_progress",
    locations: [{ path: "/work/src/shared/agent-output.ts" }],
  });

  const status = liveStatus(agyItems, [], "running");
  expect(status).toBe("Reading agent-output.ts");
  const rows = workItems(agyItems, session("agy", "running", status), [], []);
  expect(rows.map(({ title, status: s, activity }) => ({ title, status: s, activity }))).toEqual([
    { title: "Read task-list.ts", status: "done", activity: "" },
    { title: "Read agent-output.ts", status: "running", activity: "Reading agent-output.ts" },
    { title: "Summarize mode", status: "pending", activity: "" },
  ]);

  const claudeItem = claudeTool("c1", "mcp__pan__update_steps", { steps: STEPS });
  const claudeRows = workItems([claudeItem], session("claude", "running", "Reading file"), [], []);
  expect(claudeRows.map((r) => r.status)).toEqual(["done", "running", "pending"]);

  const codexItem = mapItem({
    type: "mcpToolCall",
    id: "x1",
    server: "pan",
    environmentId: null,
    tool: "update_steps",
    status: "completed",
    arguments: { steps: STEPS },
    appContext: null,
    mcpAppUi: null,
    pluginId: null,
    readOnlyHint: null,
    result: null,
    error: null,
    durationMs: 1,
  });
  const codexRows = workItems(codexItem ? [codexItem] : [], session("codex", "idle"), [], []);
  expect(codexRows.map((r) => r.status)).toEqual(["done", "pending", "pending"]);
});

test("MCP exposes update_steps for claude/codex, omits it for agy, and validates calls", async () => {
  const pan = panOn(fakeDrivers().drivers.claude);
  try {
    const sessions = new Map<string, SessionInfo>([
      ["tok-claude", session("claude", "running")],
      ["tok-agy", session("agy", "running")],
    ]);
    const handler = mcpHttpHandler(pan, { session: (tok) => sessions.get(tok) ?? null });

    const claudeTools = await mcpPost(handler, "tok-claude", "tools/list");
    const claudeNames = (claudeTools.result?.["tools"] as { name: string }[]).map((t) => t.name);
    expect(claudeNames).toContain("update_steps");

    const agyTools = await mcpPost(handler, "tok-agy", "tools/list");
    const agyNames = (agyTools.result?.["tools"] as { name: string }[]).map((t) => t.name);
    expect(agyNames).not.toContain("update_steps");

    const ok = await mcpPost(handler, "tok-claude", "tools/call", {
      name: "update_steps",
      arguments: { steps: STEPS },
    });
    expect(ok.result?.["isError"]).toBeUndefined();

    const bad = await mcpPost(handler, "tok-claude", "tools/call", {
      name: "update_steps",
      arguments: { steps: "nope" },
    });
    expect(bad.result?.["isError"]).toBe(true);
  } finally {
    await pan.dispose();
  }
});

test("ReplyStyle toggles compact and task-list bridge notes and re-applies after compaction", () => {
  const store = new Store(tempHome());
  try {
    const id = "claude:s1";
    store.putMeta({
      id,
      cwd: "/work",
      profile: "claude",
      groupId: null,
      parentId: null,
      ephemeral: false,
      createdAt: 1,
      permissions: "full",
      orchestrator: false,
      readOnly: false,
      appBound: false,
      policy: null,
    });
    const style = new ReplyStyle(store, () => ({
      compact: "Be brief.",
      taskList: "Track steps with update_steps.",
    }));

    const first = style.prepare(id, { text: "do work" }, "task-list");
    expect(first.input.text).toContain("Track steps with update_steps.");
    first.delivered?.();

    const second = style.prepare(id, { text: "more work" }, "task-list");
    expect(second.input.text).toBe("more work");

    style.compacted(id);
    const afterCompact = style.prepare(id, { text: "continue" }, "task-list");
    expect(afterCompact.input.text).toContain("Track steps with update_steps.");
    afterCompact.delivered?.();

    const switched = style.prepare(id, { text: "be short" }, "compact");
    expect(switched.input.text).toContain("Stop applying Pan's earlier task-list instruction.");
    expect(switched.input.text).toContain("Be brief.");
    switched.delivered?.();

    const backToDefault = style.prepare(id, { text: "normal" }, "default");
    expect(backToDefault.input.text).toContain("Stop applying Pan's earlier compact reply");
    expect(backToDefault.input.text).not.toContain("task-list");
  } finally {
    store.close();
  }
});
