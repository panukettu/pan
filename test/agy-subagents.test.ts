import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import nodePath from "node:path";

import { agyDriver } from "../src/providers/agy/index.ts";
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

function tuiStateWith(root: string, sessions: SessionInfo[]) {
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
    store: { categories: {}, categoryColors: {}, categorized: false },
  });
  tui.sessions = sessions;
  return tui;
}

test("running agy subagents with zero db timestamps stay visible in pan and mark their parent running", async () => {
  const root = tempHome();
  const transcriptAt = new Date("2027-01-02T14:22:50Z");
  writeTranscript(root, "sub-logged", transcriptAt);
  const summaries = seedSummaries(root, [
    { id: "older", title: "Older work", lastModified: "2027-01-01 10:00:00+00:00" },
    {
      id: "parent",
      title: "Host session",
      lastModified: "2027-01-02 14:18:00+00:00",
      notFullyIdle: 1,
    },
    {
      id: "sub-logged",
      agentName: "self",
      parent: "parent",
      lastModified: "0001-01-01 00:00:00+00:00",
      status: "CASCADE_RUN_STATUS_RUNNING",
      notFullyIdle: 1,
    },
    {
      id: "sub-fresh",
      agentName: "self",
      parent: "parent",
      lastModified: "0001-01-01 00:00:00+00:00",
      status: "CASCADE_RUN_STATUS_RUNNING",
      notFullyIdle: 1,
    },
  ]);

  const pan = panOn(agyDriver({ summaries }));
  try {
    const listed = await pan.sessions({ limit: 3 });
    expect(listed.map((s) => s.nativeId).toSorted()).toEqual(["parent", "sub-fresh", "sub-logged"]);
    const logged = listed.find((s) => s.nativeId === "sub-logged")!;
    const fresh = listed.find((s) => s.nativeId === "sub-fresh")!;
    expect(logged.updatedAt).toBe(transcriptAt.getTime());
    expect(fresh.updatedAt).toBeGreaterThan(Date.parse("2027-01-02T14:18:00Z"));
    expect(logged.parentId).toBe("agy:parent");
    expect(logged.busyElsewhere).toBe(true);
    const children = sessionChildrenInfo(tuiStateWith(root, listed), new Set());
    expect(children.get("agy:parent")).toEqual({ count: 2, waiting: false, running: true });
  } finally {
    await pan.dispose();
  }
});
