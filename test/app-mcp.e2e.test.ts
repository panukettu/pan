import { expect, test } from "bun:test";
import { existsSync } from "node:fs";

import { connect } from "../src/client/client.ts";
import { Pan } from "../src/core/pan.ts";
import { agyDriver } from "../src/providers/agy/index.ts";
import { claudeDriver } from "../src/providers/claude/index.ts";
import { codexDriver } from "../src/providers/codex/index.ts";
import { serve } from "../src/server/server.ts";
import type { PanEvent, StartRequest } from "../src/types.ts";
import { fakeDrivers, pauseOpen, tempHome, testConfig } from "./fake-driver.ts";
import { fakeCli, replyTo, until } from "./fakes/harness.ts";

const secret = crypto.randomUUID();
const headers = { Authorization: `Bearer ${secret}` };
const systemPrompt = "Use the studio tools.";
const home = tempHome();

interface RequestBody {
  id: number;
  method: string;
  params: { protocolVersion: string; name: string };
}

function endpoint() {
  return Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handleMcp });
}

async function handleMcp(request: Request) {
  if (request.headers.get("authorization") !== headers.Authorization) {
    return new Response(null, { status: 401 });
  }
  const { id, method, params } = (await request.json()) as RequestBody;
  const tool = { name: "draw", inputSchema: { type: "object" } };
  switch (method) {
    case "initialize":
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "studio", version: "1" },
        },
      });
    case "notifications/initialized":
      return new Response(null, { status: 202 });
    case "tools/list":
      return Response.json({ jsonrpc: "2.0", id, result: { tools: [tool] } });
    case "tools/call":
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: `called ${params.name}` }] },
      });
    default:
      return new Response(null, { status: 400 });
  }
}

function startRequest(port: number, profile = "codex") {
  const appMcp = { name: "studio", url: `http://127.0.0.1:${port}/mcp`, headers };
  return {
    agents: [{ profile }],
    cwd: home,
    text: "FAST",
    systemPrompt,
    appMcp,
    readOnly: true,
    permissions: "ask",
    worktree: "none",
  } satisfies StartRequest;
}

function daemon() {
  const { world, drivers } = fakeDrivers();
  const config = testConfig(home);
  const pan = new Pan({
    config,
    drivers,
    bridge: () => {
      throw new Error("unexpected bridge");
    },
  });
  const token = "test";
  const server = serve(pan, 0, { token });
  const target = { url: `ws://127.0.0.1:${server.port}/ws`, token };
  return { target, pan, world, server, drivers };
}

test("a read-only app session reaches its own MCP server and cannot resume after release", async () => {
  const app = endpoint();
  const { target, pan, world, server } = daemon();
  const client = await connect(target);
  const events: PanEvent[] = [];
  client.subscribe((e) => events.push(e));
  try {
    const req = startRequest(app.port!);
    const started = await client.start(req);
    expect(started.errors).toEqual([]);
    const id = started.sessions[0]!.id;
    expect(world.opened[0]).toMatchObject({
      bridge: null,
      appMcp: req.appMcp,
      systemPrompt,
      readOnly: true,
    });
    await client.send({ ids: [id], text: "FAST again" });
    await until(() => events.filter((e) => e.type === "turn" && e.phase === "ended").length === 2);
    expect(world.opened).toHaveLength(1);
    expect(await client.sessions()).toEqual([]);
    expect(await client.mcpTools()).toEqual([]);
    await client.send({ ids: [id], text: "SLOW" });
    await client.interrupt(id);
    await until(() => events.some((e) => e.type === "turn" && e.error === "interrupted"));
    const visible = JSON.stringify([started, events, await client.detail(id)]);
    expect(visible).not.toContain(secret);
    expect(visible).not.toContain(req.appMcp.url);
    await expect(client.configure({ id, permissions: "full" })).rejects.toThrow("read-only");
    await client.release(id);
    await expect(client.send({ ids: [id], text: "again" })).rejects.toThrow("app MCP");
  } finally {
    client.close();
    await server.stop(true);
    await pan.dispose();
    await app.stop(true);
  }
});

const providers = { codex: codexDriver, agy: agyDriver, claude: () => claudeDriver([]) };
for (const provider of ["codex", "agy", "claude"] as const) {
  test(`${provider} connects directly and calls a tool twice, keeping writes denied`, async () => {
    const cli = fakeCli(provider);
    const app = endpoint();
    const drivers = fakeDrivers().drivers;
    drivers[provider] = providers[provider]();
    const pan = new Pan({ config: testConfig(tempHome(), { bridge: false }), drivers });
    const events: PanEvent[] = [];
    pan.subscribe((event) => events.push(event));
    try {
      const req = startRequest(app.port!, provider);
      const started = await pan.start({ ...req, text: "DRAW" });
      expect(started.errors).toEqual([]);
      const id = started.sessions[0]!.id;
      await until(() => events.some((e) => e.type === "turn" && e.phase === "ended"));
      const detail = await pan.detail(id);
      expect(detail.items.findLast((i) => i.kind === "assistant")).toMatchObject({
        text: `${systemPrompt} called draw`,
      });
      expect(await replyTo(pan, id, "DRAW")).toBe(`${systemPrompt} called draw`);
      const denial = { codex: "decline", agy: "reject", claude: "deny" };
      expect(await replyTo(pan, id, "PERMIT")).toBe(denial[provider]);
      expect(events.some((e) => e.type === "prompt")).toBeFalse();
      expect(JSON.stringify(events)).not.toContain(secret);
      await pan.release(id);
    } finally {
      await pan.dispose();
      await app.stop(true);
      cli.remove();
    }
  });
}

test("Agy's private native conversation data is removed when the client disconnects", async () => {
  const cli = fakeCli("agy");
  const app = endpoint();
  const marker = `${home}/agy-dir`;
  const config = testConfig(tempHome(), {
    profiles: [{ id: "agy", provider: "agy", env: { FAKE_AGY_HOME: marker } }],
  });
  const drivers = fakeDrivers().drivers;
  drivers.agy = agyDriver();
  const pan = new Pan({ config, drivers });
  const token = "test";
  const server = serve(pan, 0, { token });
  const target = { url: `ws://127.0.0.1:${server.port}/ws`, token };
  const client = await connect(target);
  const peer = await connect(target);
  const other: PanEvent[] = [];
  peer.subscribe((e) => other.push(e));
  try {
    const started = await client.start(startRequest(app.port!, "agy"));
    expect(started.errors).toEqual([]);
    const id = started.sessions[0]!.id;
    const dir = await Bun.file(marker).text();
    expect(await Bun.file(`${dir}/conversation`).exists()).toBeTrue();
    await expect(peer.send({ ids: [id], text: "DRAW" })).rejects.toThrow("another connection");
    await expect(peer.detail(id)).rejects.toThrow("another connection");
    expect(JSON.stringify(other)).not.toContain(id);
    client.close();
    await until(() => !existsSync(dir));
    await expect(peer.send({ ids: [id], text: "DRAW" })).rejects.toThrow("app MCP");
  } finally {
    client.close();
    peer.close();
    await server.stop(true);
    await pan.dispose();
    await app.stop(true);
    cli.remove();
  }
});

test("app binding checks the endpoint before opening and on follow-ups, without falling back", async () => {
  const app = endpoint();
  const req = startRequest(app.port!);
  const { drivers, world } = fakeDrivers();
  const pan = new Pan({ config: testConfig(tempHome()), drivers });
  try {
    await expect(pan.start({ ...req, readOnly: false })).rejects.toThrow("readOnly");
    await expect(pan.start({ ...req, worktree: "worktree" })).rejects.toThrow("worktree");
    await expect(pan.start({ ...req, permissions: "auto" })).rejects.toThrow("permissions");
    await expect(pan.start({ ...req, agents: [{ profile: "all" }] })).rejects.toThrow(
      "one independent",
    );
    await expect(pan.start({ ...req, systemPrompt: secret })).rejects.toThrow("credentials");
    const invalid = [
      { name: "pan" },
      { name: "studio.other" },
      { url: "https://example.com/" },
      { url: "http://127.0.0.1:1234@evil.example/" },
      { url: `${req.appMcp.url}?key=secret` },
      { headers: { "X-Pan-Session": "other" } },
      { headers: { Authorization: "expired" } },
    ];
    for (const patch of invalid) {
      await expect(pan.start({ ...req, appMcp: { ...req.appMcp, ...patch } })).rejects.toThrow(
        "app MCP",
      );
    }
    expect(world.opened).toHaveLength(0);
    const started = await pan.start(req);
    const id = started.sessions[0]!.id;
    await app.stop(true);
    await expect(pan.send({ ids: [id], text: "again" })).rejects.toThrow(
      "app MCP endpoint unavailable",
    );
    expect(world.alive.size).toBe(0);
    expect(world.sent).toHaveLength(1);
    await expect(pan.start(req)).rejects.toThrow("app MCP endpoint unavailable");
    expect(world.opened).toHaveLength(1);
  } finally {
    await app.stop(true);
    await pan.dispose();
  }
});

test("app credentials stay out of provider errors, streamed replies and history", async () => {
  const { world, drivers } = fakeDrivers();
  const app = endpoint();
  const req = startRequest(app.port!);
  const config = testConfig(tempHome());
  const pan = new Pan({ config, drivers });
  const events: PanEvent[] = [];
  pan.subscribe((event) => events.push(event));
  try {
    const started = await pan.start(req);
    const id = started.sessions[0]!.id;
    const emit = world.sinks.get(id)!;
    emit({ type: "item", item: { kind: "assistant", id: "echo", text: "", at: Date.now() } });
    emit({ type: "delta", itemId: "echo", text: secret.slice(0, 12) });
    emit({ type: "delta", itemId: "echo", text: secret.slice(12) });
    emit({ type: "turn", phase: "ended", error: `${req.appMcp.url} ${headers.Authorization}` });
    const visible = JSON.stringify([events, await pan.detail(id)]);
    expect(visible).not.toContain(secret);
    expect(visible).not.toContain(req.appMcp.url);
    await pan.release(id);
    drivers.codex.open = async () => {
      throw new Error(JSON.stringify(req.appMcp));
    };
    const failed = await pan.start(req);
    expect(failed.sessions).toEqual([]);
    expect(failed.errors[0]).toContain("app MCP provider attachment failed");
    expect(JSON.stringify(failed)).not.toContain(secret);
  } finally {
    await pan.dispose();
    await app.stop(true);
  }
  expect(await Bun.file(`${config.home}/pan.db`).text()).not.toContain(secret);
});

test("the client keeps app credentials off the wire when an old daemon lacks support", async () => {
  const received: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, host) {
      if (!host.upgrade(req)) {
        return new Response(null, { status: 400 });
      }
    },
    websocket: {
      open(ws) {
        ws.send(
          JSON.stringify({ hello: { epoch: "old", seq: 0, resync: false, heartbeatMs: 10000 } }),
        );
      },
      message(ws, data) {
        received.push(String(data));
        ws.send(JSON.stringify({ id: JSON.parse(String(data)).id, result: null }));
      },
    },
  });
  const client = await connect({ url: `ws://127.0.0.1:${server.port}/ws`, token: "test" });
  try {
    await expect(client.start(startRequest(12345))).rejects.toThrow("does not support app MCP");
    expect(received).toHaveLength(0);
  } finally {
    client.close();
    await server.stop(true);
  }
});

test("interrupt during discovery prevents the delayed follow-up from reaching the provider", async () => {
  const { world, drivers } = fakeDrivers();
  const pan = new Pan({ config: testConfig(tempHome()), drivers });
  let waiting = false;
  const app = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (world.sent.length === 1 && !waiting) {
        waiting = true;
        await Bun.sleep(100);
      }
      return handleMcp(request);
    },
  });
  try {
    const { sessions } = await pan.start(startRequest(app.port!));
    const id = sessions[0]!.id;
    const pending = Promise.allSettled([pan.send({ ids: [id], text: "cancel me" })]);
    await until(() => waiting);
    await pan.interrupt(id);
    expect((await pending)[0].status).toBe("rejected");
    expect(world.sent).toHaveLength(1);
    await pan.release(id);
  } finally {
    await pan.dispose();
    await app.stop(true);
  }
});

test("a disconnect during provider startup releases the handle without sending the first prompt", async () => {
  const app = endpoint();
  const { target, pan, world, server, drivers } = daemon();
  const client = await connect(target);
  const paused = pauseOpen(drivers.codex);
  try {
    const result = Promise.allSettled([client.start(startRequest(app.port!))]);
    await paused.opening;
    client.close();
    expect((await result)[0].status).toBe("rejected");
    await until(() => server.pendingWebSockets === 0);
    paused.resume();
    await until(() => world.alive.size === 0);
    expect(world.sent).toHaveLength(0);
  } finally {
    paused.resume();
    client.close();
    await server.stop(true);
    await pan.dispose();
    await app.stop(true);
  }
});
