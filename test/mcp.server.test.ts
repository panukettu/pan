import { describe, expect, spyOn, test } from "bun:test";

import { Pan } from "../src/core/pan.ts";
import { runMcp } from "../src/mcp/server.ts";
import { wire } from "../src/shared/wire.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";

interface McpReply {
  id: number | null;
  result?: { tools?: { name: string }[]; content?: { text: string }[] };
  error?: { code: number };
}

/** An in-process core with one running session, and that session's bridge identity. */
async function rig() {
  const { world, drivers } = fakeDrivers();
  const pan = new Pan({
    config: testConfig(tempHome()),
    drivers,
    bridge: (token) => ({ command: "bridge", args: [token] }),
  });
  // FAST: the source's own turn is over before a tool call starts, so it can't cancel an ask_agents consult.
  const started = await pan.start({
    profiles: ["claude"],
    cwd: "/work",
    text: "FAST source task",
  });
  const token = world.opened.at(-1)?.bridge?.args[0] ?? "";
  return { world, pan, source: started.sessions[0]?.id ?? "", self: `bridge:${token}` };
}

/** Run the MCP server on a stdin that holds `lines` and ends right after the last one, which has no newline. */
async function exchange(pan: Pan, self: string, lines: string[]) {
  const written: string[] = [];
  const input = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(lines.join("\n")));
      controller.close();
    },
  });
  await runMcp(pan, self, { input, write: (text) => written.push(text) });
  return written
    .join("")
    .split("\n")
    .filter(Boolean)
    .map((line) => wire<McpReply>(JSON.parse(line)));
}

function request(id: number, method: string, params: object = {}) {
  return JSON.stringify({ jsonrpc: "2.0", id, method, params });
}

function call(id: number, name: string, args: object) {
  return request(id, "tools/call", { name, arguments: args });
}

describe("MCP server", () => {
  test("a tool call still running when stdin ends gets its reply", async () => {
    const { pan, self } = await rig();
    const consult = spyOn(pan, "consult");
    const replies = await exchange(pan, self, [
      call(1, "ask_agents", { agents: ["codex"], question: "slow?" }),
    ]);
    expect(replies).toHaveLength(1);
    expect(replies[0]?.result?.content?.[0]?.text).toContain("## codex\n\ncodex heard:");
    expect(consult.mock.calls[0]?.[0]).toMatchObject({ withTurn: true });
  });

  test("unknown methods and malformed lines get JSON-RPC errors; notifications get no reply", async () => {
    const { pan, self } = await rig();
    const replies = await exchange(pan, self, [
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      request(1, "resources/list"),
      JSON.stringify({ jsonrpc: "2.0", id: 2 }),
      JSON.stringify({ jsonrpc: "2.0", id: {}, method: "ping" }),
      "{not json",
      "42",
      '"x"',
      "[1]",
      "null",
    ]);
    expect(replies.map((r) => [r.id, r.error?.code]).toSorted()).toEqual([
      [null, -32_600],
      [null, -32_600],
      [null, -32_600],
      [null, -32_600],
      [null, -32_600],
      [null, -32_700],
      [1, -32_601],
      [2, -32_600],
    ]);
  });

  test("every tool runs against the core as the calling session", async () => {
    const { world, pan, source, self } = await rig();
    const replies = await exchange(pan, self, [
      request(1, "tools/list"),
      call(2, "list_sessions", {}),
      call(3, "read_session", { session_id: source }),
      call(4, "send_to_sessions", {
        session_ids: [source],
        text: "from a peer",
        images: ["shots/a.png", "/abs/b.png"],
      }),
      call(5, "start_sessions", {
        agents: ["codex"],
        prompt: "side task",
        cwd: "sub",
        images: ["c.png"],
      }),
      call(6, "handoff", { agent: "agy", instruction: "take over" }),
      call(7, "configure_session", { model: "opus" }),
      call(8, "configure_session", { session_id: source, effort: "low" }),
    ]);
    const text = (id: number) => replies.find((r) => r.id === id)?.result?.content?.[0]?.text;
    expect(replies.find((r) => r.id === 1)?.result?.tools?.map((t) => t.name)).toEqual([
      "ask_agents",
      "handoff",
      "start_sessions",
      "list_sessions",
      "read_session",
      "send_to_sessions",
      "configure_session",
    ]);
    expect(text(2)).toContain(source);
    expect(text(3)).toContain("source task");
    expect(text(4)).toBe(`Sent to ${source}.`);
    const peer = world.sent.find((s) => s.text === "from a peer");
    const selfCwd = (await pan.detail(self)).session.cwd;
    expect(peer?.images).toEqual([`${selfCwd}/shots/a.png`, "/abs/b.png"]);
    expect(world.sent.find((s) => s.text === "side task")?.images).toEqual([`${selfCwd}/c.png`]);
    expect(text(5)).toStartWith("codex: codex:");
    const child = text(5)?.split(": ")[1] ?? "";
    const started = (await pan.detail(child)).session;
    const sourceCwd = (await pan.detail(source)).session.cwd;
    expect(started).toMatchObject({ parentId: source, cwd: `${sourceCwd}/sub` });
    expect(text(6)).toStartWith("Started agy session agy:");
    expect([text(7), text(8)]).toEqual([
      "Set model opus from the next turn.",
      "Set effort low from the next turn.",
    ]);
    expect((await pan.detail(source)).session).toMatchObject({ model: "opus", effort: "low" });
  });

  // its own core: the peer message above starts a turn on the source whose end would cancel the consult
  test("ask_agents without context sends the bare question", async () => {
    const { pan, self } = await rig();
    const [reply] = await exchange(pan, self, [
      call(1, "ask_agents", { agents: ["all"], question: "opinions?", include_context: false }),
    ]);
    for (const agent of ["claude", "codex", "agy"]) {
      expect(reply?.result?.content?.[0]?.text).toContain(
        `## ${agent}\n\n${agent} heard: opinions?`,
      );
    }
  });
});
