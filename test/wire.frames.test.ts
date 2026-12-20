import { afterAll, describe, expect, mock, test } from "bun:test";

import { connect, DeliveryUnknownError, NotSentError } from "../src/client/client.ts";
import { Pan } from "../src/core/pan.ts";
import { serve } from "../src/server/server.ts";
import { join, leave, streamOf } from "../src/server/stream.ts";
import { wire } from "../src/shared/wire.ts";
import type { PanEvent } from "../src/types.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";

const token = "frames-token";
const GARBAGE = ["not json", "[1,2]", "42", "null", '"text"', "{"];
const GROUP: PanEvent = {
  type: "group",
  group: { id: "g1", sessionIds: [], createdAt: 1, title: "g" },
};

let dials = 0;

/** Speaks the wire protocol by hand: hello with `?hb=` as heartbeatMs, then never a heartbeat. */
const fake = Bun.serve<{ heartbeatMs: number }>({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (request, srv) => {
    const heartbeatMs = Number(new URL(request.url).searchParams.get("hb"));
    const headers = { "sec-websocket-protocol": "pan" };
    return srv.upgrade(request, { data: { heartbeatMs }, headers })
      ? undefined
      : new Response("upgrade", { status: 400 });
  },
  websocket: {
    open: (ws) => {
      dials += 1;
      const { heartbeatMs } = ws.data;
      ws.send(JSON.stringify({ hello: { epoch: "e", seq: 0, resync: false, heartbeatMs } }));
    },
    message: (ws, raw) => {
      const { id, method } = JSON.parse(String(raw)) as { id: number; method: string };
      if (method === "send") return ws.close();
      if (method === "wait") return;
      for (const frame of GARBAGE) ws.send(frame);
      ws.send(JSON.stringify({ event: GROUP, seq: 1 }));
      ws.send(JSON.stringify({ id, result: "pong" }));
    },
  },
});

const pan = new Pan({ config: testConfig(tempHome()), drivers: fakeDrivers().drivers });
const server = serve(pan, 0, { token, heartbeatMs: 100 });

afterAll(async () => {
  await fake.stop(true);
  await server.stop(true);
  await pan.dispose();
});

async function until(check: () => boolean, what: string) {
  const deadline = Date.now() + 3000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

describe("malformed frames", () => {
  test("the client skips frames that aren't JSON objects", async () => {
    const client = await connect({ url: `ws://127.0.0.1:${fake.port}/ws?hb=60000`, token });
    const events: PanEvent[] = [];
    client.subscribe((e) => events.push(e));
    expect(String(await client.profiles())).toBe("pong");
    expect(events).toEqual([GROUP]);
    client.close();
  });

  test("the server skips frames that aren't JSON objects and keeps answering", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const replies: Record<string, unknown>[] = [];
    ws.addEventListener("message", (m) => replies.push(JSON.parse(String(m.data))));
    await new Promise((resolve) => ws.addEventListener("open", resolve));
    for (const frame of GARBAGE) ws.send(frame);
    ws.send(JSON.stringify({ id: 7, method: "groups", params: [] }));
    await until(() => replies.some((r) => r["id"] === 7), "the reply");
    const answers = replies.filter((r) => !("hello" in r) && !("heartbeat" in r));
    expect(answers).toEqual([{ id: 7, result: [] }]);
    ws.close();
  });
});

describe("delivery", () => {
  const endpoint = { url: `ws://127.0.0.1:${fake.port}/ws?hb=60000`, token };

  test("a failed handshake releases the endpoint without exposing its token", async () => {
    const url = `ws://127.0.0.1:${server.port}/ws`;
    const close = mock(() => undefined);
    await expect(connect({ url, token: "wrong-secret", close })).rejects.toThrow(
      new Error(`cannot reach pan at ${url}`),
    );
    expect(close).toHaveBeenCalledTimes(1);
  });

  test("closing during verification releases the new endpoint and never reopens", async () => {
    const close = mock(() => undefined);
    const seen: PanEvent[] = [];
    let checks = 0;
    const client = await connect(
      { ...endpoint, close },
      {
        verify: async (api) => {
          checks += 1;
          if (checks === 2) await api.wait({ ids: ["a"], mode: "all" });
        },
      },
    );
    client.subscribe((e) => seen.push(e));
    await expect(client.send({ ids: ["a"], text: "once" })).rejects.toBeInstanceOf(
      DeliveryUnknownError,
    );
    await until(() => checks === 2, "reconnect verification");
    await expect(client.profiles()).rejects.toBeInstanceOf(NotSentError);
    client.close();
    expect(close).toHaveBeenCalledTimes(2);
    expect(seen).toEqual([
      { type: "connection", state: "reconnecting" },
      { type: "connection", state: "closed" },
    ]);
  });

  test("events arriving during initial verification reach the subscriber", async () => {
    const client = await connect(endpoint, {
      verify: async (api) => {
        await api.version();
        await Bun.sleep(20);
      },
    });
    const events: PanEvent[] = [];
    client.subscribe((e) => events.push(e));
    await until(() => events.length > 0, "buffered event");
    expect(events).toEqual([GROUP]);
    client.close();
  });

  test("a dropped reply and a call made offline have different delivery outcomes", async () => {
    const client = await connect(endpoint);
    await expect(client.send({ ids: ["a"], text: "once" })).rejects.toBeInstanceOf(
      DeliveryUnknownError,
    );
    await expect(client.profiles()).rejects.toBeInstanceOf(NotSentError);
    client.close();
  });

  test("closing the client rejects an outstanding RPC", async () => {
    const client = await connect(endpoint);
    const pending = client.profiles();
    client.close();
    await expect(pending).rejects.toBeInstanceOf(DeliveryUnknownError);
  });
});

describe("heartbeat", () => {
  test("a socket that stops sending heartbeats is dropped and redialed; a beating one stays", async () => {
    const beating = await connect({ url: `ws://127.0.0.1:${server.port}/ws`, token });
    const silent = await connect({ url: `ws://127.0.0.1:${fake.port}/ws?hb=40`, token });
    const seen: Record<"beating" | "silent", string[]> = { beating: [], silent: [] };
    beating.subscribe((e) => e.type === "connection" && seen.beating.push(e.state));
    silent.subscribe((e) => e.type === "connection" && seen.silent.push(e.state));
    await until(() => seen.silent.includes("open"), "the silent socket to be redialed");
    await Bun.sleep(200);
    expect(seen.silent.slice(0, 2)).toEqual(["reconnecting", "open"]);
    expect(seen.beating).toEqual([]);
    beating.close();
    silent.close();
  });

  test("a client closed by a listener on 'reconnecting' doesn't redial", async () => {
    const client = await connect({ url: `ws://127.0.0.1:${fake.port}/ws?hb=40`, token });
    const before = dials;
    client.subscribe(
      (e) => e.type === "connection" && e.state === "reconnecting" && client.close(),
    );
    await Bun.sleep(500);
    expect(dials).toBe(before);
  });
});

test("a dropped replay closes the stream before a later sequence can advance the cursor", () => {
  const stream = streamOf(pan);
  const resume = { epoch: stream.epoch, seq: stream.seq };
  const history = {
    ...stream,
    seq: resume.seq + 2,
    buffer: [1, 2].map((n) => ({ seq: resume.seq + n, event: GROUP })),
  };
  const close = mock();
  const send = mock((raw: string) => (JSON.parse(raw).hello ? raw.length : 0));
  const socket = wire<Parameters<typeof join>[1]>({ data: { filter: "all", resume }, send, close });
  try {
    join(history, socket, 1000);
    expect(close).toHaveBeenCalledWith(4003, "backpressure");
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    leave(history, socket);
  }
});
