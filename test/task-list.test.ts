import { expect, test } from "bun:test";

import { liveStatus } from "../src/core/items.ts";
import { Pan } from "../src/core/pan.ts";
import { ReplyStyle } from "../src/core/reply-style.ts";
import { Store } from "../src/core/store.ts";
import { mcpHttpHandler } from "../src/mcp/server.ts";
import { AcpTimeline } from "../src/providers/agy/timeline.ts";
import { claudeTool } from "../src/providers/claude/transcript.ts";
import { mapItem } from "../src/providers/codex/items.ts";
import { workItems } from "../src/shared/agent-output.ts";
import type { Item, ProviderId, SessionInfo } from "../src/types.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";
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

function codexMcp(
  server: string,
  tool: string,
  args: { steps: { title: string; status: string }[] },
) {
  return mapItem({
    type: "mcpToolCall",
    id: `${server}-${tool}`,
    server,
    environmentId: null,
    tool,
    status: "completed",
    arguments: args,
    appContext: null,
    mcpAppUi: null,
    pluginId: null,
    readOnlyHint: null,
    result: null,
    error: null,
    durationMs: 1,
  })!;
}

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

test("agy ACP name, partial updates, liveStatus priority, and failed bookkeeping counts", () => {
  const items: Item[] = [];
  const timeline = new AcpTimeline((event) => {
    if (event.type === "item") {
      const at = items.findIndex((i) => i.id === event.item.id);
      if (at === -1) items.push(event.item);
      else items[at] = event.item;
    }
  }, true);
  timeline.apply({
    sessionUpdate: "tool_call",
    toolCallId: "t-read",
    title: "File agent-output.ts",
    kind: "read",
    status: "in_progress",
    locations: [{ path: "/work/src/shared/agent-output.ts" }],
  });
  timeline.apply({
    sessionUpdate: "tool_call",
    toolCallId: "t-plan",
    name: "update_steps",
    title: "Progress",
    kind: "other",
    status: "in_progress",
    rawInput: { steps: STEPS },
  });
  timeline.apply({
    sessionUpdate: "tool_call_update",
    toolCallId: "t-plan",
    status: "in_progress",
    rawInput: {},
  });

  const status = liveStatus(items, [], "running");
  expect(status).toBe("Reading agent-output.ts");
  const rows = workItems(items, session("agy", "running", status), [], []);
  expect(rows.map(({ title, status: s, activity }) => ({ title, status: s, activity }))).toEqual([
    { title: "Read task-list.ts", status: "done", activity: "" },
    { title: "Read agent-output.ts", status: "running", activity: "Reading agent-output.ts" },
    { title: "Summarize mode", status: "pending", activity: "" },
  ]);

  const failedPlan = {
    ...claudeTool("f1", "mcp__pan__update_steps", { steps: STEPS }),
    status: "failed" as const,
  };
  const okRead = { ...claudeTool("r1", "Read", { file_path: "/a" }), status: "done" as const };
  const counts = workItems([okRead, failedPlan], session("claude", "idle"), [], []);
  expect(counts[0]?.title).toBe("2 tool calls · 1 failed");
});

test("only Pan MCP update_steps updates the checklist; foreign servers cannot clobber it", () => {
  const validClaude = claudeTool("c1", "mcp__pan__update_steps", { steps: STEPS });
  const relayed = claudeTool("c2", "mcp__pan__other__update_steps", { steps: [] });
  const foreign = claudeTool("c3", "mcp__other__update_steps", { steps: [] });
  const claudeRows = workItems([validClaude, relayed, foreign], session("claude", "idle"), [], []);
  expect(claudeRows.map((r) => r.title)).toEqual(STEPS.map((s) => s.title));

  const validCodex = codexMcp("pan", "update_steps", { steps: STEPS });
  const foreignCodex = codexMcp("other", "update_steps", { steps: [] });
  const codexRows = workItems([validCodex, foreignCodex], session("codex", "idle"), [], []);
  expect(codexRows.map((r) => r.title)).toEqual(STEPS.map((s) => s.title));
});

test("MCP exposes update_steps for claude and codex, refuses it on agy, and validates entries", async () => {
  const pan = panOn(fakeDrivers().drivers.claude);
  try {
    const sessions = new Map<string, SessionInfo>([
      ["tok-claude", session("claude", "running")],
      ["tok-codex", session("codex", "running")],
      ["tok-agy", session("agy", "running")],
    ]);
    const handler = mcpHttpHandler(pan, { session: (tok) => sessions.get(tok) ?? null });

    for (const tok of ["tok-claude", "tok-codex"]) {
      const listed = await mcpPost(handler, tok, "tools/list");
      const names = (listed.result?.["tools"] as { name: string }[]).map((t) => t.name);
      expect(names).toContain("update_steps");
    }
    const agyListed = await mcpPost(handler, "tok-agy", "tools/list");
    expect((agyListed.result?.["tools"] as { name: string }[]).map((t) => t.name)).not.toContain(
      "update_steps",
    );
    const agyCall = await mcpPost(handler, "tok-agy", "tools/call", {
      name: "update_steps",
      arguments: { steps: STEPS },
    });
    expect(agyCall.result?.["isError"]).toBe(true);

    const ok = await mcpPost(handler, "tok-claude", "tools/call", {
      name: "update_steps",
      arguments: { steps: STEPS },
    });
    expect(ok.result?.["isError"]).toBeUndefined();

    for (const badArgs of [
      { steps: [] },
      { steps: [null] },
      { steps: [{ title: "   ", status: "done" }] },
      { steps: [{ title: "Build", status: "bogus" }] },
    ]) {
      const res = await mcpPost(handler, "tok-claude", "tools/call", {
        name: "update_steps",
        arguments: badArgs,
      });
      expect(res.result?.["isError"]).toBe(true);
    }
  } finally {
    await pan.dispose();
  }
});

test("ReplyStyle toggles compact and task-list and re-applies after compaction", () => {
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
    expect(style.prepare(id, { text: "more" }, "task-list").input.text).toBe("more");

    style.compacted(id);
    const renewed = style.prepare(id, { text: "next" }, "task-list");
    expect(renewed.input.text).toContain("Track steps with update_steps.");
    renewed.delivered?.();

    const switched = style.prepare(id, { text: "short" }, "compact");
    expect(switched.input.text).toContain("Stop applying Pan's earlier task-list instruction.");
    expect(switched.input.text).toContain("Be brief.");
    switched.delivered?.();
  } finally {
    store.close();
  }
});

test("Pan skips task-list bridge instructions when update_steps is unavailable", async () => {
  const fake = fakeDrivers();
  const pan = new Pan({
    config: { ...testConfig(tempHome()), bridge: false },
    drivers: fake.drivers,
  });
  try {
    const res = await pan.start({
      agents: [{ profile: "claude" }, { profile: "agy" }],
      cwd: "/work",
      text: "FAST work",
      agentOutput: "task-list",
    });
    await pan.wait({ ids: res.sessions.map((s) => s.id) });
    const claudeSent = fake.world.sent.find((s) => s.provider === "claude")!.text;
    const agySent = fake.world.sent.find((s) => s.provider === "agy")!.text;
    expect(claudeSent).not.toContain("Pan task-list mode");
    expect(agySent).toContain("Pan task-list mode");
  } finally {
    await pan.dispose();
  }

  const roFake = fakeDrivers();
  const roPan = new Pan({
    config: testConfig(tempHome()),
    drivers: roFake.drivers,
    bridge: () => ({ url: "http://127.0.0.1:1/mcp", headers: {}, instructions: "" }),
  });
  try {
    const res = await roPan.start({
      agents: [{ profile: "claude" }],
      cwd: "/work",
      text: "FAST inspect",
      readOnly: true,
      agentOutput: "task-list",
    });
    await roPan.wait({ ids: res.sessions.map((s) => s.id) });
    expect(roFake.world.sent[0]!.text).not.toContain("Pan task-list mode");
  } finally {
    await roPan.dispose();
  }
});
