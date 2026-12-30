import { afterEach, expect, spyOn, test } from "bun:test";

import { Pan } from "../src/core/pan.ts";
import { mcpHttpHandler } from "../src/mcp/server.ts";
import { wire } from "../src/shared/wire.ts";
import type { PeerApi, Peers } from "../src/types.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";

const pans: Pan[] = [];

afterEach(async () => {
  await Promise.all(pans.splice(0).map(async (pan) => pan.dispose()));
});

function newPan() {
  const { world, drivers } = fakeDrivers();
  const pan = new Pan({
    config: testConfig(tempHome()),
    drivers,
    bridge: (token) => ({
      url: "http://127.0.0.1:7433/mcp",
      headers: { "x-pan-session": token },
      instructions: "use pan",
    }),
  });
  pans.push(pan);
  return { pan, world };
}

/** Like the real one, keeps the local caller's id from crossing. */
function peerApi(remote: Pan): PeerApi {
  return {
    resolveDir: async ({ path }) => path.replace("~", "/home/m4"),
    start: async ({ parentId: _, ...req }) => remote.start(req),
    sessions: async (query) => remote.sessions(query),
    detail: async (id) => remote.detail(id),
    send: async ({ callerId: _, ...req }) => remote.send(req),
    wait: async ({ callerId: _, ...req }, signal) => remote.wait(req, signal),
    interrupt: async (id, options) => remote.interrupt(id, options),
    configure: async (req) => remote.configure(req),
    release: async (id) => remote.release(id),
  };
}

interface Caller {
  pan: Pan;
  token: string;
  peers?: Peers;
}

/** A local session calling tools, and the pan of `m4`, which `nas` is configured beside. */
async function rig() {
  const { pan, world } = newPan();
  const { pan: remote, world: remoteWorld } = newPan();
  const started = await pan.start({
    agents: [{ profile: "claude" }],
    cwd: "/work",
    text: "FAST source task",
  });
  const token = world.opened.at(-1)?.bridge?.headers["x-pan-session"] ?? "";
  const api = peerApi(remote);
  const dialed: string[] = [];
  const peers: Peers = {
    hosts: ["m4", "nas"],
    api: async (host, callerId) => {
      pan.peerParent(callerId);
      dialed.push(host);
      return api;
    },
    dispose: () => {},
  };
  const source = started.sessions[0]?.id ?? "";
  return { pan, world, remote, remoteWorld, token, api, dialed, peers, source };
}

type Rig = Awaited<ReturnType<typeof rig>>;

async function rpc<T>({ pan, token, peers }: Caller, method: string, params: object) {
  const request = new Request("http://127.0.0.1:7433/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const response = await mcpHttpHandler(pan, peers ? { peers } : {})(request, token);
  return wire<{ result: T }>(await response.json()).result;
}

async function call(caller: Caller, name: string, args: object) {
  const result = await rpc<{ content: { text: string }[]; isError?: boolean }>(
    caller,
    "tools/call",
    { name, arguments: args },
  );
  return { text: result.content[0]?.text ?? "", failed: result.isError === true };
}

interface ListedTool {
  name: string;
  description: string;
  inputSchema: { properties: Record<string, { enum?: string[] }> };
}

async function toolsFor(caller: Caller) {
  const { tools } = await rpc<{ tools: ListedTool[] }>(caller, "tools/list", {});
  return new Map(tools.map((tool) => [tool.name, tool]));
}

async function startRemote(r: Rig, prompt = "FAST remote task") {
  const { text } = await call(r, "start_sessions", {
    agents: [{ profile: "codex" }],
    prompt,
    host: "m4",
    cwd: "~/app",
  });
  return /^codex: (?<id>\S+)/u.exec(text)?.groups?.["id"] ?? text;
}

function save({ remoteWorld }: Rig, provider: string, nativeId: string, title = "saved") {
  const session = {
    nativeId,
    title,
    lastMessage: "",
    cwd: "/home/m4/saved",
    updatedAt: Date.now(),
    model: null,
    effort: null,
    context: null,
    busyElsewhere: false,
  };
  remoteWorld.saved.set(`${provider}:${nativeId}`, { session, items: [] });
}

test("start_sessions with host runs the agents there, in a folder of that machine", async () => {
  const r = await rig();
  const start = spyOn(r.api, "start");
  const { text } = await call(r, "start_sessions", {
    agents: [{ profile: "codex" }],
    prompt: "FAST remote task",
    host: "m4",
    cwd: "~/app",
    read_only: true,
  });
  const [session] = await r.remote.sessions();
  expect(text).toContain(`codex: m4/${session?.id} (/home/m4/app)`);
  expect(session?.cwd).toBe("/home/m4/app");
  expect(start.mock.calls[0]?.[0]).toMatchObject({ parentId: `bridge:${r.token}`, readOnly: true });
  expect((await r.pan.sessions()).map((s) => s.id)).toEqual([r.source]);
});

test("every session tool takes a remote id, in full or short, and answers with the full one", async () => {
  const r = await rig();
  const id = await startRemote(r);
  const bare = id.slice("m4/".length);
  const native = bare.slice(bare.indexOf(":") + 1);
  const short = `m4/${native.slice(0, 8)}`;
  const callers = [spyOn(r.api, "send"), spyOn(r.api, "wait")];

  for (const ref of [id, short, `m4/codex:${native.slice(0, 8)}`]) {
    expect((await call(r, "read_session", { session_id: ref })).text).toContain("FAST remote task");
  }
  const send = { session_ids: [short], text: "FAST more" };
  expect((await call(r, "send_to_sessions", send)).text).toBe(`Sent to ${id}.`);
  expect(r.remoteWorld.sent.at(-1)?.text).toBe("FAST more");
  const waited = await call(r, "wait_sessions", { session_ids: [short] });
  expect(waited.text).toBe(`## ${id} (codex, idle)\ncodex heard: FAST more`);
  for (const spy of callers) {
    expect(spy.mock.calls[0]?.[0]).toMatchObject({ ids: [bare], callerId: `bridge:${r.token}` });
  }
  await call(r, "configure_session", { session_id: short, effort: "low" });
  expect((await r.remote.detail(bare)).session.effort).toBe("low");
  const interrupted = await call(r, "interrupt_session", { session_id: short });
  expect(interrupted.text).toBe(`Interrupted ${id}.`);
  expect((await call(r, "release_session", { session_id: short })).text).toBe(`Released ${id}.`);
  expect((await r.remote.detail(bare)).session.attached).toBe(false);
});

test("wait_sessions and send_to_sessions take several sessions of one machine, and refuse to mix machines", async () => {
  const r = await rig();
  const ids = [await startRemote(r), await startRemote(r)];
  const waited = await call(r, "wait_sessions", { session_ids: ids });
  expect(waited.text).toContain(`## ${ids[0]} (codex, idle)`);
  expect(waited.text).toContain(`## ${ids[1]} (codex, idle)`);

  for (const other of [r.source, "nas/0b23e5"]) {
    const mixed = { session_ids: [ids[0], other], text: "hi" };
    for (const tool of ["wait_sessions", "send_to_sessions"]) {
      const { text, failed } = await call(r, tool, mixed);
      expect(failed).toBe(true);
      expect(text).toContain("one machine");
    }
  }
  expect(r.remoteWorld.sent.some((s) => s.text === "hi")).toBe(false);
});

test("list_sessions with host lists that machine's sessions, its search taken literally", async () => {
  const r = await rig();
  const id = await startRemote(r);
  save(r, "agy", "0b23e5e6-1111", "somewhere/project");
  const here = await call(r, "list_sessions", {});
  expect(here.text.split("\n").map((line) => line.split("\t")[0])).toEqual([r.source]);
  for (const search of [id.slice("m4/".length), "/home/m4/app"]) {
    const there = await call(r, "list_sessions", { host: "m4", search });
    expect(there.text).toStartWith(`${id}\t`);
    expect(there.text.split("\n")).toHaveLength(1);
  }
  const project = await call(r, "list_sessions", { host: "m4", search: "where/project" });
  expect(project.text).toStartWith("m4/agy:0b23e5e6-1111\t");
  expect((await call(r, "list_sessions", { host: "m4", search: "m4/project" })).text).toBe("");
});

test("a full remote id the listing leaves out reaches that machine", async () => {
  const r = await rig();
  const id = await startRemote(r);
  const other = await startRemote(r);
  spyOn(r.api, "sessions").mockResolvedValue([]);
  expect((await call(r, "read_session", { session_id: id })).text).toContain("FAST remote task");
  const waited = await call(r, "wait_sessions", { session_ids: [id, other] });
  expect(waited.text).toContain(`## ${id} (codex, idle)`);
  expect(waited.text).toContain(`## ${other} (codex, idle)`);
  for (const session_id of ["claude:deadbeef", "m4/claude:deadbeef"]) {
    const { text } = await call(r, "interrupt_session", { session_id });
    expect(text).toBe(`session ${session_id} is not attached`);
  }
  const short = await call(r, "read_session", { session_id: "m4/deadbeef" });
  expect(short.text).toStartWith('no session id starts with "m4/deadbeef"');
});

test("errors about remote sessions name them as the agent writes them", async () => {
  const r = await rig();
  save(r, "agy", "0b23e5e6-1111");
  save(r, "codex", "0b23e5aa-2222");
  const ambiguous = await call(r, "read_session", { session_id: "m4/0b23e5" });
  expect(ambiguous.failed).toBe(true);
  expect(ambiguous.text).toContain("m4/agy:0b23e5e6-1111");
  expect(ambiguous.text).toContain("m4/codex:0b23e5aa-2222");

  const missing = await call(r, "read_session", { session_id: "m4/ffffff" });
  expect(missing.text).toBe(
    'no session id starts with "m4/ffffff"; list_sessions with host "m4" lists them',
  );

  const id = await startRemote(r);
  for (const session_ids of [[id], [id, "m4/0b23e5aa"]]) {
    const { text } = await call(r, "send_to_sessions", { session_ids, text: "BADSEND" });
    expect(text.split("\n")[0]).toBe(`${id}: send failed`);
  }
  spyOn(r.api, "start").mockResolvedValue({
    group: null,
    sessions: [],
    errors: ["codex: session codex:0b23e5aa-2222 lost its lease while opening"],
  });
  expect(await startRemote(r)).toBe(
    "failed codex: session m4/codex:0b23e5aa-2222 lost its lease while opening",
  );
});

test("an error naming another remote session names it as one, so its advice can be followed", async () => {
  const r = await rig();
  const lead = await r.remote.orchestrate({ cwd: "/work", text: "FAST lead", maxAgents: 1 });
  const worker = async (text: string) => {
    const { sessions } = await r.remote.start({
      agents: [{ profile: "codex" }],
      cwd: "/work",
      text,
      worktree: "none",
      parentId: lead.id,
    });
    return sessions[0]?.id ?? "";
  };
  const released = await worker("FAST one");
  await r.remote.release(released);
  const active = await worker("FAST two");
  const { text, failed } = await call(r, "send_to_sessions", {
    session_ids: [`m4/${released}`],
    text: "FAST again",
  });
  expect(failed).toBe(true);
  expect(text).toStartWith(`m4/${released}: maxAgents limit (1) reached (1 active: m4/${active} `);

  // a refusal from this side names the caller, and may name a remote session in full already
  spyOn(r.api, "interrupt").mockRejectedValue(new Error(`${r.source} waits on m4/${active}`));
  const refused = await call(r, "interrupt_session", { session_id: `m4/${active}` });
  expect(refused.text).toBe(`${r.source} waits on m4/${active}`);
});

test("a panchestrator is refused other machines by every tool before they are dialed", async () => {
  const r = await rig();
  await r.pan.orchestrate({ cwd: "/work", text: "FAST lead" });
  const token = r.world.opened.at(-1)?.bridge?.headers["x-pan-session"] ?? "";
  const session_id = "m4/codex:0b23e5";
  const cases: [string, object][] = [
    ["start_sessions", { agents: [{ profile: "codex" }], prompt: "hi", host: "m4", cwd: "~" }],
    ["list_sessions", { host: "m4" }],
    ["read_session", { session_id }],
    ["send_to_sessions", { session_ids: [session_id], text: "hi" }],
    ["wait_sessions", { session_ids: [session_id] }],
    ["configure_session", { session_id, effort: "low" }],
    ["interrupt_session", { session_id }],
    ["release_session", { session_id }],
  ];
  for (const [tool, args] of cases) {
    const { text, failed } = await call({ ...r, token }, tool, args);
    expect([tool, failed, text]).toEqual([
      tool,
      true,
      "a panchestrator and its workers cannot give work to other machines",
    ]);
  }
  expect(r.dialed).toEqual([]);
});

test("tools/list offers the configured hosts, and nothing about other machines without any", async () => {
  const { pan, token, peers } = await rig();
  const tools = await toolsFor({ pan, token, peers });
  for (const name of ["start_sessions", "list_sessions"]) {
    expect(tools.get(name)?.inputSchema.properties["host"]?.enum).toEqual(["m4", "nas"]);
  }
  expect(tools.get("send_to_sessions")?.description).toContain("HOST/ID");
  expect(tools.get("handoff")?.description).toContain("HOST/ID");

  const without = await toolsFor({ pan, token });
  expect([...without.keys()]).toEqual([...tools.keys()]);
  expect(await toolsFor({ pan, token, peers: { ...peers, hosts: [] } })).toEqual(without);
  for (const { description, inputSchema } of without.values()) {
    expect(Object.keys(inputSchema.properties)).not.toContain("host");
    expect(JSON.stringify([description, inputSchema])).not.toMatch(/HOST|other machine/u);
  }
});

test("what another machine can't do is refused before it is dialed", async () => {
  const r = await rig();
  const start = { agents: [{ profile: "codex" }], prompt: "hi", cwd: "~/app" };
  const cases: [string, object, string][] = [
    ["start_sessions", { ...start, host: "foo" }, 'unknown host "foo"; configured: m4, nas'],
    ["list_sessions", { host: "foo" }, 'unknown host "foo"; configured: m4, nas'],
    ["read_session", { session_id: "foo/claude:123" }, 'unknown host "foo"; configured: m4, nas'],
    ["start_sessions", { ...start, host: "m4", cwd: undefined }, "cwd is required with host"],
    ["start_sessions", { ...start, host: "m4", images: ["a.png"] }, "images"],
    ["start_sessions", { ...start, host: "m4", agents: ["codex"] }, "{profile"],
    ["send_to_sessions", { session_ids: ["m4/0b23"], text: "hi", images: ["a.png"] }, "images"],
    ["handoff", { session_id: "m4/0b23", agent: "agy", instruction: "go" }, "handoff"],
  ];
  for (const session_id of ["", "m4/"]) {
    cases.push(["read_session", { session_id }, "session id is required"]);
  }
  for (const [tool, args, message] of cases) {
    const { text, failed } = await call(r, tool, args);
    expect(failed).toBe(true);
    expect(text).toContain(message);
  }
  expect(r.dialed).toEqual([]);
});

test("without configured hosts, a host is refused", async () => {
  const { pan, token, source, peers } = await rig();
  for (const local of [
    { pan, token },
    { pan, token, peers: { ...peers, hosts: [] } },
  ]) {
    const refused = await call(local, "list_sessions", { host: "m4" });
    expect(refused.text).toBe('unknown host "m4"; no remote hosts configured');
    expect((await call(local, "list_sessions", { host: "" })).text).toStartWith(source);
  }
});
