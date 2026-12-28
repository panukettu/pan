import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { connect } from "../src/client/client.ts";
import { Pan } from "../src/core/pan.ts";
import { openReadOnly } from "../src/core/sqlite.ts";
import { mcpHttpHandler } from "../src/mcp/server.ts";
import { agyDriver } from "../src/providers/agy/index.ts";
import { claudeDriver } from "../src/providers/claude/index.ts";
import { codexDriver } from "../src/providers/codex/index.ts";
import { serve } from "../src/server/server.ts";
import { appendBridgeNote } from "../src/shared/bridge.ts";
import { locateHit } from "../src/shared/transcript-search.ts";
import type { Item, SessionInfo, TranscriptHit } from "../src/types.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";
import { fakeCli } from "./fakes/harness.ts";

function compactPrompt(text: string) {
  return appendBridgeNote(text, "Use ISO 24495-1:2023.");
}

const CLAUDE_AT = Date.parse("2026-12-03T10:00:00.000Z");
const CODEX_AT = Date.parse("2026-12-02T10:00:00.000Z");

function claudeLine(type: "user" | "assistant", uuid: string, at: number, content: unknown) {
  return JSON.stringify({
    type,
    uuid,
    isSidechain: false,
    cwd: "/work/app",
    sessionId: "c1",
    timestamp: new Date(at).toISOString(),
    message: { role: type, model: "claude-opus-5-5", content },
  });
}

/** One Claude session: the phrase in a prompt, two replies and a tool call. */
function claudeStore() {
  const dir = tempHome();
  mkdirSync(path.join(dir, "projects", "app"), { recursive: true });
  const lines = [
    claudeLine("user", "u1", CLAUDE_AT, compactPrompt("Why does the Kettle Flag break login?")),
    claudeLine("assistant", "a1", CLAUDE_AT + 1000, [
      { type: "text", text: 'It is read too early.\n\nThe "kettle flag" loads before config.' },
      { type: "tool_use", id: "t1", name: "Bash", input: { command: "grep -r 'kettle flag' ." } },
    ]),
    claudeLine("user", "u2", CLAUDE_AT + 2000, [
      { type: "tool_result", tool_use_id: "t1", content: "src/auth.ts: kettle flag" },
    ]),
    claudeLine("assistant", "a2", CLAUDE_AT + 3000, [
      { type: "text", text: `${"Unrelated filler. ".repeat(40)}Moved the kettle flag after load.` },
    ]),
  ];
  writeFileSync(path.join(dir, "projects", "app", "c1.jsonl"), `${lines.join("\n")}\n`);
  return dir;
}

function codexItem(id: string, type: string, at: number, item: object) {
  return ["x1", "turn-1", id, type, at, JSON.stringify({ type, id, ...item })];
}

/** One Codex thread in `state_5.sqlite`, its messages in `thread_history_1.sqlite`. */
function codexStore() {
  const home = tempHome();
  const state = new Database(path.join(home, "state_5.sqlite"));
  state.run(`CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, source TEXT, archived INTEGER,
    name TEXT, title TEXT, preview TEXT, updated_at INTEGER, updated_at_ms INTEGER, model TEXT,
    reasoning_effort TEXT)`);
  state.run(
    `INSERT INTO threads VALUES ('x1', '/work/api', 'cli', 0, null, '', ?, ?, ?, null, null)`,
    [compactPrompt("Flag audit").replaceAll("\n", " "), CODEX_AT / 1000, CODEX_AT],
  );
  state.close();
  const history = new Database(path.join(home, "thread_history_1.sqlite"));
  history.run(`CREATE TABLE thread_items (thread_id TEXT, turn_id TEXT, item_id TEXT,
    item_type TEXT, created_at_ms INTEGER, item_json TEXT, rollout_ordinal INTEGER)`);
  const insert = history.prepare("INSERT INTO thread_items VALUES (?, ?, ?, ?, ?, ?, ?)");
  const rows = [
    codexItem("i1", "userMessage", CODEX_AT, {
      content: [{ type: "text", text: compactPrompt("Audit every KETTLE FLAG read") }],
    }),
    codexItem("i2", "commandExecution", CODEX_AT + 1, { command: "rg 'kettle flag'" }),
    codexItem("i3", "agentMessage", CODEX_AT + 2, { text: "Nothing about teapots here." }),
  ];
  for (const [ordinal, row] of rows.entries()) {
    insert.run(...row, ordinal);
  }
  history.close();
  return home;
}

function steps(texts: [number, string][]) {
  let offset = 0;
  const offsets = texts.map(([step, text]) => {
    const at = offset;
    offset += Buffer.byteLength(`${text}\n`);
    return [step, at];
  });
  return {
    body: texts.map(([, text]) => `${text}\n`).join(""),
    offsets: Buffer.from(JSON.stringify(offsets)),
  };
}

/**
 * One Agy conversation in `conversation_summaries.db`, its text in Agy's own search index: a WAL database left
 * without its `-wal` and `-shm` files, as Agy leaves it when it exits.
 */
function agyStore() {
  const file = path.join(tempHome(), "conversation_summaries.db");
  const db = new Database(file);
  db.run("PRAGMA journal_mode = WAL");
  db.run(`CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, title text,
    preview text, agent_name text, step_count integer, workspace_uris text, last_modified_time text,
    status text, not_fully_idle numeric, parent_conversation_id text)`);
  db.run(
    `INSERT INTO conversation_summaries VALUES ('g1', 'Äänikirja', '', '', 4,
      '["file:///work/web"]', '2026-12-01 10:00:00+00:00', 'IDLE', 0, '')`,
  );
  db.run(`CREATE VIRTUAL TABLE conversations_fts USING fts5(conversation_id UNINDEXED,
    chunk_index UNINDEXED, user_step_byte_offsets UNINDEXED, agent_step_byte_offsets UNINDEXED,
    user_body, agent_body)`);
  const user = steps([[0, compactPrompt("Missä äänikirjan Kettle Flag luetaan?")]]);
  const agent = steps([
    [1, ""],
    [2, "Se luetaan käynnistyksessä — the kettle flag lives in boot.ts."],
  ]);
  db.run("INSERT INTO conversations_fts VALUES ('g1', 0, ?, ?, ?, ?)", [
    user.offsets,
    agent.offsets,
    user.body,
    agent.body,
  ]);
  db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
  rmSync(`${file}-wal`, { force: true });
  rmSync(`${file}-shm`, { force: true });
  return file;
}

/** Fails the test if a search starts a provider CLI. */
function noCli(): never {
  throw new Error("search started a provider CLI");
}

const idleAgyHost = new Proxy(
  { dispose: async () => Promise.resolve() },
  { get: (target, key) => Reflect.get(target, key) ?? noCli },
);

function nativePan() {
  return new Pan({
    config: testConfig(tempHome()),
    drivers: {
      claude: claudeDriver([claudeStore()]),
      codex: codexDriver({ codexHome: codexStore(), host: noCli }),
      agy: agyDriver({ summaries: agyStore(), host: () => idleAgyHost as never }),
    },
  });
}

function matched({ excerpt, start, end }: TranscriptHit) {
  return excerpt.slice(start, end);
}

test("one search reads Claude, Codex and Agy stores without starting their CLIs", async () => {
  const pan = nativePan();
  const hits = await pan.searchTranscripts({ query: "kettle flag" });
  expect(hits.map((h) => `${h.sessionId} ${h.kind} ${matched(h)}`)).toEqual([
    "claude:c1 user Kettle Flag",
    "claude:c1 assistant kettle flag",
    "claude:c1 assistant kettle flag",
    "codex:x1 user KETTLE FLAG",
    "agy:g1 user Kettle Flag",
    "agy:g1 assistant kettle flag",
  ]);
  expect(hits[1]).toMatchObject({
    provider: "claude",
    title: "Why does the Kettle Flag break login?",
    cwd: "/work/app",
    at: CLAUDE_AT + 1000,
    excerpt: 'It is read too early. The "kettle flag" loads before config.',
  });
  expect(hits[2]?.excerpt).toStartWith("…");
  expect(hits[3]).toMatchObject({ title: "Flag audit", at: CODEX_AT, cwd: "/work/api" });
  expect(await pan.searchTranscripts({ query: "24495" })).toEqual([]);
  expect(JSON.stringify(hits)).not.toMatch(/24495|pan-bridge/u);
  expect(hits[5]?.excerpt).toBe("Se luetaan käynnistyksessä — the kettle flag lives in boot.ts.");
  await pan.dispose();
});

test("missing indexes start provider CLIs only for normal listing, never for transcript search", async () => {
  const codex = fakeCli("codex");
  const agy = fakeCli("agy");
  const codexPid = path.join(codex.root, "pid");
  const agyPid = path.join(agy.root, "pid");
  const pan = new Pan({
    config: testConfig(tempHome()),
    drivers: {
      claude: claudeDriver([claudeStore()]),
      codex: codexDriver({
        codexHome: codex.root,
        profiles: [
          { id: "codex", provider: "codex", env: { FAKE_PID_FILE: codexPid, FAKE_INIT: "fail" } },
        ],
      }),
      agy: agyDriver({
        summaries: path.join(agy.root, "missing.db"),
        profile: { id: "agy", provider: "agy", env: { FAKE_PID_FILE: agyPid, FAKE_INIT: "fail" } },
      }),
    },
  });
  try {
    const hits = await pan.searchTranscripts({ query: "kettle flag" });
    expect(hits.map(matched)).toEqual(["Kettle Flag", "kettle flag", "kettle flag"]);
    expect([await Bun.file(codexPid).exists(), await Bun.file(agyPid).exists()]).toEqual([
      false,
      false,
    ]);
    await pan.sessions();
    expect([await Bun.file(codexPid).exists(), await Bun.file(agyPid).exists()]).toEqual([
      true,
      true,
    ]);
  } finally {
    await pan.dispose();
    agy.remove();
    codex.remove();
  }
});

test("search narrows by provider, folder and limit, folds case beyond ASCII, and refuses one letter", async () => {
  const pan = nativePan();
  const codex = await pan.searchTranscripts({ query: "kettle flag", provider: "codex" });
  expect(codex.map((h) => h.sessionId)).toEqual(["codex:x1"]);
  const web = await pan.searchTranscripts({ query: "kettle flag", cwd: "/work/web" });
  expect(web.map((h) => h.sessionId)).toEqual(["agy:g1", "agy:g1"]);
  expect(await pan.searchTranscripts({ query: "kettle flag", limit: 2 })).toHaveLength(2);
  const folded = await pan.searchTranscripts({ query: "ÄÄNIKIRJAN kettle" });
  expect(folded.map(matched)).toEqual(["äänikirjan Kettle"]);
  expect(await pan.searchTranscripts({ query: 'the "kettle flag" loads' })).toHaveLength(1);
  expect(await pan.searchTranscripts({ query: "teapots" })).toHaveLength(1);
  expect(await pan.searchTranscripts({ query: "no such phrase" })).toEqual([]);
  await expect(pan.searchTranscripts({ query: " k " })).rejects.toThrow("at least 2 characters");
  await pan.dispose();
});

test("a hit points at its own message in the transcript the session opens with", async () => {
  const pan = nativePan();
  const hits = await pan.searchTranscripts({ query: "kettle flag", provider: "claude" });
  const { items } = await pan.detail("claude:c1");
  const found = hits.map((hit) => items.find((item) => item.id === locateHit(items, hit)));
  expect(found.map((item) => item?.kind)).toEqual(["user", "assistant", "assistant"]);
  expect(found[2]).toMatchObject({ text: expect.stringContaining("Moved the kettle flag") });
  await pan.dispose();
});

test("identical messages are told apart by their time", () => {
  const items: Item[] = [10, 20, 30].map((at) => ({
    id: `m${at}`,
    kind: "user",
    text: "continue",
    at,
  }));
  const hit = { kind: "user" as const, excerpt: "continue", start: 0, end: 8 };
  expect(locateHit(items, { ...hit, at: 21 })).toBe("m20");
  expect(locateHit(items, { ...hit, at: 0 })).toBe("m10");
  expect(locateHit(items, { ...hit, excerpt: "gone", end: 4, at: 0 })).toBeNull();
});

async function sessionIs(pan: Pan, id: string, check: (session: SessionInfo) => boolean) {
  for (;;) {
    const { session } = await pan.detail(id);
    if (check(session)) {
      return;
    }
    await Bun.sleep(5);
  }
}

test("live and released sessions are both found, each message once, over the wire too", async () => {
  const { drivers } = fakeDrivers();
  const pan = new Pan({ config: testConfig(tempHome()), drivers });
  const server = serve(pan, 0, { token: "search-test" });
  const client = await connect({ url: `ws://127.0.0.1:${server.port}/ws`, token: "search-test" });
  const { sessions } = await pan.start({
    agents: [{ profile: "claude" }],
    cwd: "/work",
    text: "VERBATIM quokka plan",
  });
  const id = sessions[0]?.id ?? "";
  await sessionIs(pan, id, (session) => session.state === "idle");
  expect((await client.hostInfo()).capabilities).toContain("transcriptSearch");
  const live = await client.searchTranscripts({ query: "QUOKKA" });
  expect(live.map((h) => `${h.sessionId === id} ${h.kind} ${h.excerpt}`)).toEqual([
    "true user VERBATIM quokka plan",
    "true assistant claude heard: VERBATIM quokka plan",
  ]);
  await pan.release(id);
  await sessionIs(pan, id, (session) => !session.attached);
  const saved = await client.searchTranscripts({ query: "quokka" });
  expect(saved.map((h) => h.kind)).toEqual(["user", "assistant"]);
  client.close();
  await server.stop(true);
  await pan.dispose();
});

interface ToolReply {
  result?: { content?: { text?: string }[]; isError?: boolean };
}

async function callTool(pan: Pan, name: string, args: object) {
  const request = new Request("http://127.0.0.1:7433/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const response = await mcpHttpHandler(pan)(request, "");
  const reply = (await response.json()) as ToolReply;
  return reply.result?.content?.[0]?.text ?? "";
}

test("an agent searches transcripts over MCP and reads the conversation around a hit", async () => {
  const pan = nativePan();
  const found = await callTool(pan, "search_transcripts", { query: "kettle flag", limit: 3 });
  expect(found.split("\n")).toEqual([
    "claude:c1\tuser\t2026-12-03T10:00:00.000Z\t/work/app\tWhy does the Kettle Flag break login?",
    "  Why does the Kettle Flag break login?",
    "claude:c1\tassistant\t2026-12-03T10:00:01.000Z\t/work/app\tWhy does the Kettle Flag break login?",
    '  It is read too early. The "kettle flag" loads before config.',
    "claude:c1\tassistant\t2026-12-03T10:00:03.000Z\t/work/app\tWhy does the Kettle Flag break login?",
    expect.stringMatching(/^ {2}….*Moved the kettle flag after load\.$/u),
  ]);
  expect(await callTool(pan, "search_transcripts", { query: "no such phrase" })).toBe(
    "No messages contain that text.",
  );
  const read = { session_id: "claude:c1", max_chars: 120 };
  const tail = await callTool(pan, "read_session", read);
  expect(tail).not.toContain("read too early");
  expect(await callTool(pan, "read_session", { ...read, around: null })).toBe(tail);
  const around = await callTool(pan, "read_session", {
    session_id: "claude:c1",
    max_chars: 400,
    around: 'It is read too early. The "kettle flag" loads before config.',
  });
  expect(around.length).toBeLessThanOrEqual(400);
  expect(around).toContain("### User\nWhy does the Kettle Flag break login?");
  expect(around).toContain("### Assistant\nIt is read too early.");
  expect(around).toContain("[… later conversation omitted …]");
  expect(around).not.toContain("Moved the kettle flag");
  const all = await callTool(pan, "read_session", { session_id: "claude:c1" });
  expect(
    await callTool(pan, "read_session", {
      session_id: "claude:c1",
      around: "Moved the kettle flag",
      max_chars: all.length,
    }),
  ).toBe(all);
  await pan.dispose();
});

function nativeQuery(nativeIds: string[]) {
  return { nativeIds, pattern: /kettle flag/iu, text: "kettle flag", limit: 40 };
}

test("Agy searches one-sided chunks and keeps matches across damaged step tables", async () => {
  const file = agyStore();
  const db = new Database(file);
  db.run("DELETE FROM conversations_fts");
  const insert = db.prepare("INSERT INTO conversations_fts VALUES ('g1', ?, ?, ?, ?, ?)");
  insert.run(0, "[null]", null, "kettle flag first", null);
  insert.run(1, null, "[[1,999]]", null, "kettle flag second");
  insert.run(2, null, null, "kettle flag third", null);
  db.run(
    "INSERT INTO conversations_fts VALUES ('other', 0, NULL, NULL, 'kettle flag hidden', NULL)",
  );
  db.close();
  const driver = agyDriver({ summaries: file, host: () => idleAgyHost as never });
  const found = await driver.search(nativeQuery(["g1"]));
  expect(found.map((m) => [m.kind, m.text])).toEqual([
    ["user", "kettle flag first"],
    ["assistant", "kettle flag second"],
    ["user", "kettle flag third"],
  ]);
  await driver.dispose();
});

test("idle WAL readers leave no sidecars and live readers see uncheckpointed messages", async () => {
  const file = agyStore();
  const driver = agyDriver({ summaries: file, host: () => idleAgyHost as never });
  const query = nativeQuery(["g1"]);
  writeFileSync(`${file}-wal`, "");
  expect(await driver.list()).toHaveLength(1);
  expect(await driver.search(query)).toHaveLength(2);
  expect(await Bun.file(`${file}-shm`).exists()).toBe(false);
  const writer = new Database(file);
  try {
    writer.run("PRAGMA wal_autocheckpoint = 0");
    writer.run(
      "INSERT INTO conversations_fts VALUES ('g1', 1, NULL, NULL, 'kettle flag live', '')",
    );
    expect(Bun.file(`${file}-wal`).size).toBeGreaterThan(0);
    expect((await driver.search(query)).at(-1)?.text).toBe("kettle flag live");
  } finally {
    writer.close();
    await driver.dispose();
  }
});

test("a reader opened beside a live, truncated WAL sees the writer's next commit", () => {
  const file = agyStore();
  const writer = new Database(file);
  writer.run("PRAGMA wal_autocheckpoint = 0");
  writer.run("PRAGMA wal_checkpoint(TRUNCATE)");
  expect(Bun.file(`${file}-wal`).size).toBe(0);
  expect(Bun.file(`${file}-shm`).size).toBeGreaterThan(0);
  const reader = openReadOnly(file);
  try {
    const title = reader.query("SELECT title FROM conversation_summaries");
    expect(title.get()).toEqual({ title: "Äänikirja" });
    writer.run("UPDATE conversation_summaries SET title = 'live'");
    expect(title.get()).toEqual({ title: "live" });
  } finally {
    reader.close();
    writer.close();
  }
});

test("a broken Codex home does not discard another profile's hits or broaden the search", async () => {
  const broken = codexStore();
  writeFileSync(path.join(broken, "thread_history_1.sqlite"), "broken database");
  const state = new Database(path.join(broken, "state_5.sqlite"));
  state.run("UPDATE threads SET id = 'broken'");
  state.close();
  const good = codexStore();
  const history = new Database(path.join(good, "thread_history_1.sqlite"));
  history.run(
    "INSERT INTO thread_items SELECT 'broken', turn_id, item_id, item_type, created_at_ms, item_json, rollout_ordinal FROM thread_items",
  );
  history.close();
  const driver = codexDriver({
    host: noCli,
    profiles: [
      { id: "codex", provider: "codex", env: { CODEX_HOME: broken } },
      { id: "second", provider: "codex", env: { CODEX_HOME: good } },
    ],
  });
  const listed = await driver.list();
  expect(listed.map((s) => s.nativeId)).toEqual(["broken", "x1"]);
  const hits = await driver.search(nativeQuery(["broken", "x1"]));
  expect(hits.map((hit) => hit.nativeId)).toEqual(["x1"]);
  await driver.dispose();
});

test("bad Codex rows cannot hide later messages or supply invalid MCP dates", async () => {
  const home = codexStore();
  const db = new Database(path.join(home, "thread_history_1.sqlite"));
  const insert = db.prepare("INSERT INTO thread_items VALUES ('x1', 't', 'bad', ?, ?, ?, -1)");
  insert.run("userMessage", 1, "kettle flag {");
  insert.run("userMessage", 1, '{"type":"userMessage","content":[null],"id":"kettle flag"}');
  insert.run("agentMessage", 1, '{"type":"agentMessage","text":["kettle flag"]}');
  insert.run("agentMessage", 1e20, '{"type":"agentMessage","text":"kettle flag invalid"}');
  db.close();
  const { drivers } = fakeDrivers();
  drivers.codex = codexDriver({ codexHome: home, host: noCli });
  const pan = new Pan({ config: testConfig(tempHome()), drivers });
  expect(await callTool(pan, "search_transcripts", { query: "kettle flag" })).toBe(
    "codex:x1\tuser\t2026-12-02T10:00:00.000Z\t/work/api\tFlag audit\n  Audit every KETTLE FLAG read",
  );
  await pan.dispose();
});

test("the host can service a timer during a long Codex search", async () => {
  const driver = codexDriver({ codexHome: codexStore(), host: noCli });
  const ids = Array.from({ length: 1000 }, (_, i) => `thread-${i}`);
  let ticked = false;
  setTimeout(() => {
    ticked = true;
  }, 0);
  expect(await driver.search(nativeQuery([...ids, "x1"]))).toHaveLength(1);
  expect(ticked).toBe(true);
  await driver.dispose();
});

test("one unreadable Claude transcript leaves healthy files in the same batch searchable", async () => {
  const home = claudeStore();
  const blocked = path.join(home, "projects", "app", "blocked.jsonl");
  writeFileSync(blocked, claudeLine("user", "bad", CLAUDE_AT, "kettle flag secret"));
  const file = Bun.file;
  const files = spyOn(Bun, "file").mockImplementation((source) => {
    if (source === blocked) {
      rmSync(blocked);
    }
    return file(String(source));
  });
  const driver = claudeDriver([home]);
  try {
    const hits = await driver.search(nativeQuery(["blocked", "c1", "deleted"]));
    expect(hits.map((m) => m.nativeId)).toEqual(["c1", "c1", "c1"]);
  } finally {
    files.mockRestore();
    await driver.dispose();
  }
});

test("read_session centers long messages on the original match, including flattened excerpts", async () => {
  const home = claudeStore();
  const file = path.join(home, "projects", "app", "c1.jsonl");
  const text = `${"a\n   b ".repeat(600)}before Hidden\n   phrase after${" c".repeat(900)}`;
  writeFileSync(file, claudeLine("assistant", "long", CLAUDE_AT, [{ type: "text", text }]));
  const { drivers } = fakeDrivers();
  drivers.claude = claudeDriver([home]);
  const pan = new Pan({ config: testConfig(tempHome()), drivers });
  const args = { session_id: "claude:c1", around: "…hidden phrase…" };
  const result = await callTool(pan, "read_session", { ...args, max_chars: 80 });
  expect(result).toStartWith("### Assistant\n");
  expect(result).toContain("before Hidden\n   phrase after");
  expect(result.length).toBeLessThanOrEqual(80);
  for (const max_chars of [1, 15, 32, 99]) {
    const slice = await callTool(pan, "read_session", { ...args, max_chars });
    expect(slice.length).toBeLessThanOrEqual(max_chars);
  }
  await pan.dispose();
});

test("search_transcripts treats null options as omitted", async () => {
  const pan = nativePan();
  const query = "kettle flag";
  const hits = await callTool(pan, "search_transcripts", { query });
  expect(hits).toContain("agy:g1");
  for (const option of ["cwd", "limit", "provider"]) {
    expect(await callTool(pan, "search_transcripts", { query, [option]: null })).toBe(hits);
  }
  await pan.dispose();
});

test("search_transcripts rejects an unknown provider", async () => {
  const pan = nativePan();
  const result = await callTool(pan, "search_transcripts", {
    query: "kettle flag",
    provider: "bad",
  });
  expect(result).toBe("provider must be claude, codex or agy");
  await pan.dispose();
});

test("read_session rejects around without searchable text", async () => {
  const pan = nativePan();
  for (const around of ["  ", "…", " ... ", " … …  ", ""]) {
    const result = await callTool(pan, "read_session", { session_id: "claude:c1", around });
    expect(result).toContain("around must");
  }
  await pan.dispose();
});

test("invalid hit limits are rejected at both the host and MCP boundaries", async () => {
  const pan = nativePan();
  const query = "kettle flag";
  for (const limit of [0, -1, 1.5]) {
    await expect(pan.searchTranscripts({ query, limit })).rejects.toThrow(
      "limit must be an integer >= 1",
    );
  }
  for (const limit of [0, -1, 1.5, "2"]) {
    expect(await callTool(pan, "search_transcripts", { query, limit })).toBe(
      "limit must be an integer >= 1",
    );
  }
  await pan.dispose();
});

test("Claude returns the first three visible hits without reading a failing tail", async () => {
  const home = claudeStore();
  const file = Bun.file(path.join(home, "projects", "app", "c1.jsonl"));
  const lines = [
    "<orchestrator>\nkettle flag hidden\n</orchestrator>\nstart",
    "kettle flag one",
    "<orchestrator>\nkettle flag example\n</orchestrator>\nlater",
    "kettle flag three",
  ].map((text, i) => claudeLine("user", String(i), CLAUDE_AT + i, text));
  const stream = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        controller.enqueue(new TextEncoder().encode(lines.join("\n") + "\n"));
      },
      pull() {
        throw new Error("unreadable tail");
      },
    },
    { highWaterMark: 0 },
  );
  Object.defineProperty(file, "stream", { value: () => stream });
  const files = spyOn(Bun, "file").mockReturnValue(file);
  const driver = claudeDriver([home]);
  try {
    const query = { ...nativeQuery(["c1"]), orchestrators: new Set(["c1"]) };
    const hits = await driver.search(query);
    expect(hits.map((hit) => hit.text)).toEqual([
      "kettle flag one",
      expect.stringContaining("kettle flag example"),
      "kettle flag three",
    ]);
  } finally {
    files.mockRestore();
    await driver.dispose();
  }
});

test("saved Codex and Agy searches remove only the first coordinator prefix before matching", async () => {
  const codex = codexStore();
  const agy = agyStore();
  const prefix = "<orchestrator>\nkettle flag hidden\n</orchestrator>\n";
  const history = new Database(path.join(codex, "thread_history_1.sqlite"));
  const task = `${prefix}kettle flag task`;
  const item = JSON.stringify({
    type: "userMessage",
    id: "i1",
    content: [{ type: "text", text: task }],
  });
  history.run("UPDATE thread_items SET item_json = ? WHERE item_id = 'i1'", [item]);
  history.close();
  const index = new Database(agy);
  index.run("UPDATE conversations_fts SET user_body = ?", [task]);
  index.close();
  const drivers = [
    codexDriver({ codexHome: codex, host: noCli }),
    agyDriver({ summaries: agy, host: () => idleAgyHost as never }),
  ];
  for (const driver of drivers) {
    const id = driver.provider === "agy" ? "g1" : "x1";
    const query = nativeQuery([id]);
    expect((await driver.search(query))[0]?.text).toContain("kettle flag hidden");
    const hits = await driver.search({ ...query, orchestrators: new Set([id]) });
    expect(hits[0]?.text).toBe("kettle flag task");
    await driver.dispose();
  }
});
