import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import nodePath from "node:path";

import { agyDriver } from "../src/providers/agy/index.ts";
import { workItems } from "../src/shared/agent-output.ts";
import { initialState, sessionChildrenInfo } from "../src/tui/state.ts";
import type { SessionInfo } from "../src/types.ts";
import { tempHome, testConfig } from "./fake-driver.ts";
import { panOn } from "./fakes/harness.ts";

interface SummarySeed {
  id: string;
  title?: string;
  agentName?: string;
  parent?: string;
  stepCount?: number;
  lastModified: string;
  status?: string;
  notFullyIdle?: number;
}

const CREATE_TABLE = `CREATE TABLE conversation_summaries (
  conversation_id text PRIMARY KEY,
  title text NOT NULL DEFAULT '',
  preview text NOT NULL DEFAULT '',
  step_count integer NOT NULL DEFAULT 0,
  last_modified_time datetime NOT NULL,
  workspace_uris text NOT NULL DEFAULT '["file:///work"]',
  status text NOT NULL DEFAULT '',
  agent_name text NOT NULL DEFAULT '',
  parent_conversation_id text NOT NULL DEFAULT '',
  not_fully_idle numeric NOT NULL DEFAULT 0
)`;

const INSERT_ROW = `INSERT INTO conversation_summaries (
  conversation_id, title, agent_name, parent_conversation_id,
  step_count, last_modified_time, status, not_fully_idle
) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;

function seedSummaries(root: string, rows: SummarySeed[]) {
  const path = nodePath.join(root, "conversation_summaries.db");
  const db = new Database(path);
  db.exec(CREATE_TABLE);
  const insert = db.prepare(INSERT_ROW);
  for (const r of rows) {
    insert.run(
      r.id,
      r.title ?? "",
      r.agentName ?? "",
      r.parent ?? "",
      r.stepCount ?? 0,
      r.lastModified,
      r.status ?? "",
      r.notFullyIdle ?? 0,
    );
  }
  db.close();
  return path;
}

function writeTranscript(root: string, id: string, mtime: Date) {
  const dir = nodePath.join(root, "brain", id, ".system_generated", "logs");
  mkdirSync(dir, { recursive: true });
  const file = nodePath.join(dir, "transcript.jsonl");
  writeFileSync(file, "{}\n");
  utimesSync(file, mtime, mtime);
}

function tuiStateWith(
  root: string,
  sessions: SessionInfo[],
  categories: Record<string, string> = {},
) {
  const config = testConfig(root);
  const tui = initialState({
    cwd: root,
    permissions: config.permissions,
    filter: "",
    panchestrator: config.panchestrator,
    assistantBorder: config.assistantBorder,
    agentOutput: config.agentOutput,
    midTurn: config.midTurn,
    sessionBackgrounds: config.sessionBackgrounds,
    store: { categories, categoryColors: {}, categorized: Object.keys(categories).length > 0 },
  });
  tui.sessions = sessions;
  return tui;
}

test("running agy subagents survive zero timestamps and unreadable transcript paths", async () => {
  const root = tempHome();
  const transcriptAt = new Date(Date.now() - 10_000);
  writeTranscript(root, "sub-logged", transcriptAt);
  mkdirSync(nodePath.join(root, "brain"), { recursive: true });
  writeFileSync(nodePath.join(root, "brain", "sub-enotdir"), "blocks dir traversal");
  const summaries = seedSummaries(root, [
    { id: "older", title: "Older work", lastModified: "2020-01-01 10:00:00+00:00" },
    { id: "parent", title: "Host", lastModified: "2025-01-02 14:18:00+00:00", notFullyIdle: 1 },
    {
      id: "sub-logged",
      agentName: "self",
      parent: "parent",
      lastModified: "0001-01-01 00:00:00+00:00",
      status: "CASCADE_RUN_STATUS_RUNNING",
    },
    {
      id: "sub-enotdir",
      agentName: "self",
      parent: "parent",
      lastModified: "0001-01-01 00:00:00+00:00",
      notFullyIdle: 1,
    },
  ]);

  const pan = panOn(agyDriver({ summaries }));
  try {
    const before = Date.now();
    const listed = await pan.sessions({ limit: 3 });
    expect(listed.map((s) => s.nativeId).toSorted()).toEqual([
      "parent",
      "sub-enotdir",
      "sub-logged",
    ]);
    const logged = listed.find((s) => s.nativeId === "sub-logged")!;
    const fresh = listed.find((s) => s.nativeId === "sub-enotdir")!;
    expect(logged.updatedAt).toBe(transcriptAt.getTime());
    expect(fresh.updatedAt).toBeGreaterThanOrEqual(before - 1000);
    expect(logged.parentId).toBe("agy:parent");
  } finally {
    await pan.dispose();
  }
});

test("running native subagents mark parent and task-list running, while idle external CLIs do not", () => {
  const root = tempHome();
  const base: Omit<SessionInfo, "id" | "provider" | "profile" | "nativeId" | "parentId"> = {
    title: "s",
    name: null,
    lastMessage: "",
    cwd: root,
    updatedAt: Date.now(),
    state: "idle",
    attached: false,
    busyElsewhere: false,
    groupId: null,
    model: null,
    effort: null,
    context: null,
    permissions: "full",
    ephemeral: false,
    transcriptOnly: false,
    orchestrator: false,
    archived: false,
    status: "",
  };
  const parent: SessionInfo = {
    ...base,
    id: "agy:p",
    provider: "agy",
    profile: "agy",
    nativeId: "p",
    parentId: null,
  };
  const sub: SessionInfo = {
    ...base,
    id: "agy:sub",
    provider: "agy",
    profile: "agy",
    nativeId: "sub",
    parentId: "agy:p",
    transcriptOnly: true,
    busyElsewhere: true,
  };
  const extClaude: SessionInfo = {
    ...base,
    id: "claude:ext",
    provider: "claude",
    profile: "claude",
    nativeId: "ext",
    parentId: null,
    busyElsewhere: true,
  };

  const tui = tuiStateWith(root, [parent, sub, extClaude], { "claude:ext": "work" });
  const children = sessionChildrenInfo(tui, new Set());
  expect(children.get("agy:p")).toEqual({ count: 1, waiting: false, running: true });
  expect(children.get("category:work")).toEqual({ count: 1, waiting: false, running: false });

  const workerRows = workItems([], parent, [parent, sub], []).filter((r) => r.worker);
  expect(workerRows).toMatchObject([{ worker: "agy:sub", status: "running", activity: "running" }]);
});
