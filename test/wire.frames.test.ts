import { afterAll, describe, expect, test } from "bun:test";

import { connect } from "../src/client/client.ts";
import { Pan } from "../src/core/pan.ts";
import { serve } from "../src/server/server.ts";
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
      const { id } = JSON.parse(String(raw)) as { id: number };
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
    const client = await connect(`ws://127.0.0.1:${fake.port}/ws?hb=60000`, { token });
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

describe("heartbeat", () => {
  test("a socket that stops sending heartbeats is dropped and redialed; a beating one stays", async () => {
    const beating = await connect(`ws://127.0.0.1:${server.port}/ws`, { token });
    const silent = await connect(`ws://127.0.0.1:${fake.port}/ws?hb=40`, { token });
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
    const client = await connect(`ws://127.0.0.1:${fake.port}/ws?hb=40`, { token });
    const before = dials;
    client.subscribe(
      (e) => e.type === "connection" && e.state === "reconnecting" && client.close(),
    );
    await Bun.sleep(500);
    expect(dials).toBe(before);
  });
});
