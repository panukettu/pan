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
    api: async (host) => {
      dialed.push(host);
      return api;
    },
    dispose: () => {},
  };
  const source = started.sessions[0]?.id ?? "";
  return { pan, world, remote, remoteWorld, token, api, dialed, peers, source };
}

type Rig = Awaited<ReturnType<typeof rig>>;

async function call(
  { pan, token, peers }: Pick<Rig, "pan" | "token"> & { peers?: Peers },
  ...spec: [string, object]
) {
  const [name, args] = spec;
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
  const response = await mcpHttpHandler(pan, peers ? { peers } : {})(request, token);
  const { result } = wire<{ result: { content: { text: string }[]; isError?: boolean } }>(
    await response.json(),
  );
  return { text: result.content[0]?.text ?? "", failed: result.isError === true };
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

function save({ remoteWorld }: Rig, provider: string, nativeId: string) {
  const session = {
    nativeId,
    title: `title ${nativeId}`,
    lastMessage: "",
    cwd: "/home/m4/app",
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

test("list_sessions names the other machines, and with host lists that machine's sessions", async () => {
  const r = await rig();
  const id = await startRemote(r);
  const here = await call(r, "list_sessions", {});
  expect(here.text).toStartWith(r.source);
  expect(here.text).toContain("m4, nas");
  expect(here.text).not.toContain(id);
  for (const search of ["", id, id.slice(0, -4), "/home/m4"]) {
    const there = await call(r, "list_sessions", { host: "m4", search });
    expect(there.text).toStartWith(`${id}\t`);
    expect(there.text.split("\n")).toHaveLength(1);
  }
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
  spyOn(r.api, "interrupt").mockRejectedValue(new Error(`${r.source} may not interrupt`));
  const refused = await call(r, "interrupt_session", { session_id: id });
  expect(refused.text).toBe(`${r.source} may not interrupt`);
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

  const id = await startRemote(r);
  const send = { session_ids: [id], text: "look", images: ["a.png"] };
  expect((await call(r, "send_to_sessions", send)).text).toContain("images");
  expect(r.remoteWorld.sent.some((s) => s.text === "look")).toBe(false);
});

test("without configured hosts, host is refused and list_sessions names none", async () => {
  const { pan, token, source, peers } = await rig();
  for (const local of [
    { pan, token },
    { pan, token, peers: { ...peers, hosts: [] } },
  ]) {
    const refused = await call(local, "list_sessions", { host: "m4" });
    expect(refused.text).toBe('unknown host "m4"; no remote hosts configured');
    const { text } = await call(local, "list_sessions", { host: "" });
    expect(text).toStartWith(source);
    expect(text.split("\n")).toHaveLength(1);
  }
});
