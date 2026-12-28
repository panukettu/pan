import { afterAll, describe, expect, jest, test } from "bun:test";

import {
  connect,
  DeliveryUnknownError,
  NotSentError,
  PermanentConnectError,
} from "../src/client/client.ts";
import { Pan } from "../src/core/pan.ts";
import { serve } from "../src/server/server.ts";
import type { PanApi, PanEvent } from "../src/types.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";
import { commandResult } from "./reactions.ts";

/** What `daemon.json` would hold: every host start makes a new token. */
let token = "reconnect-token";
const { drivers, world } = fakeDrivers();
const pan = new Pan({ config: testConfig(tempHome()), drivers });
const restarted = new Pan({ config: testConfig(tempHome()), drivers: fakeDrivers().drivers });
let server = serve(pan, 0, { token });
const port = server.port ?? 0;
const url = `ws://127.0.0.1:${port}/ws`;
const closed: string[] = [];

async function endpoint() {
  const address = `ws://127.0.0.1:${server.port}/ws`;
  return { url: address, token, close: () => closed.push(address) };
}

async function verify(api: PanApi) {
  expect(await api.version()).toBe(await pan.version());
  await Bun.sleep(25);
}

const client = await connect(endpoint, { verify });
const events: PanEvent[] = [];
client.subscribe((event) => events.push(event));

afterAll(async () => {
  client.close();
  await server.stop(true);
  await pan.dispose();
  await restarted.dispose();
});

async function until(check: () => boolean, what: string) {
  const deadline = Date.now() + 3000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

function sessionOf(event: PanEvent) {
  if ("sessionId" in event) return event.sessionId;
  if (event.type === "session") return event.session.id;
  return event.type === "prompt" ? event.prompt.sessionId : null;
}

const turnEnded = (list: PanEvent[], id: string) =>
  list.some((e) => e.type === "turn" && e.phase === "ended" && e.sessionId === id);
const lastConnection = () => events.findLast((e) => e.type === "connection");

async function startFast(text: string) {
  const result = await pan.start({
    agents: [{ profile: "claude" }],
    cwd: "/work",
    text: `FAST ${text}`,
  });
  return result.sessions[0]?.id ?? "";
}

describe("event subscription", () => {
  test("a filtered client gets its sessions' events plus global ones; 'none' gets no events", async () => {
    const mine = await startFast("mine");
    const only = await connect({ url, token }, { events: [mine] });
    const none = await connect({ url, token }, { events: "none" });
    const seen: Record<"only" | "none", PanEvent[]> = { only: [], none: [] };
    only.subscribe((e) => seen.only.push(e));
    none.subscribe((e) => seen.none.push(e));

    const group = await pan.start({
      agents: [{ profile: "claude" }, { profile: "codex" }],
      cwd: "/work",
      text: "FAST",
    });
    await pan.send({ ids: [mine], text: "FAST again" });
    await until(() => turnEnded(seen.only, mine), "the subscribed session's turn end");
    await none.profiles();

    const others = group.sessions.map((s) => s.id);
    expect(seen.only.some((e) => e.type === "group")).toBe(true);
    expect(seen.only.filter((e) => others.includes(sessionOf(e) ?? ""))).toEqual([]);
    expect(seen.none).toEqual([]);
    only.close();
    none.close();
  });
});

describe("ephemeral sessions", () => {
  test("an ask broadcasts none of its session's items, deltas, turns or state", async () => {
    const before = events.length;
    const answer = await client.ask({ profile: "codex", cwd: "/work", text: "FAST question" });
    await client.profiles();
    expect(answer.text).toContain("codex heard");
    const shown = events.slice(before).filter((e) => e.type !== "usage" && e.type !== "group");
    expect(shown).toEqual([]);
  });
});

describe("reconnect", () => {
  test("disconnect releases the socket and pending calls, then manual retry restores RPCs", async () => {
    const peer = await connect(endpoint);
    const seen: PanEvent[] = [];
    peer.subscribe((event) => seen.push(event));
    const before = closed.length;
    try {
      const pending = peer.version();
      peer.disconnect?.("upgrade pan");
      await expect(pending).rejects.toBeInstanceOf(DeliveryUnknownError);
      expect(closed.slice(before)).toEqual([url]);
      expect(seen).toEqual([{ type: "connection", state: "disconnected", reason: "upgrade pan" }]);
      await expect(peer.version()).rejects.toBeInstanceOf(NotSentError);
      peer.reconnect?.();
      await until(() => seen.length === 3, "the new socket");
      expect(seen.slice(1)).toEqual([
        { type: "connection", state: "reconnecting" },
        { type: "connection", state: "open", resync: false },
      ]);
      expect(await peer.version()).toBe(await pan.version());
    } finally {
      peer.close();
    }
    expect(closed.slice(before)).toEqual([url, url]);
  });

  test("events emitted while the server was down are replayed, in order, after reconnecting", async () => {
    await server.stop(true);
    await until(() => lastConnection()?.state === "reconnecting", "reconnecting");
    await expect(client.profiles()).rejects.toBeInstanceOf(NotSentError);

    const emitted: PanEvent[] = [];
    const off = pan.subscribe((e) => emitted.push(e));
    const id = await startFast("while down");
    await Bun.sleep(50);
    off();
    const item = commandResult("bun test", 0);
    world.sinks.get(id)!({ type: "item", item });
    const before = events.length;
    server = serve(pan, port, { token });
    await until(() => turnEnded(events.slice(before), id), "the replayed turn end");

    await until(
      () => events.some((e) => e.type === "item" && e.item.id === item.id),
      "the replayed command",
    );
    const after = events.slice(before);
    expect(after[0]).toEqual({ type: "connection", state: "open", resync: false });
    expect(after.slice(1, 1 + emitted.length)).toEqual(emitted);
    expect(after).toContainEqual({ type: "item", item, sessionId: id, replayed: true });
    expect((await client.profiles()).length).toBeGreaterThan(0);
  });

  test("rediscovers the address and token and releases each endpoint once", async () => {
    const before = closed.length;
    token = "restarted-token";
    const replacement = serve(restarted, 0, { token });
    await server.stop(true);
    server = replacement;
    await until(() => lastConnection()?.state === "reconnecting", "reconnecting");
    expect(closed.slice(before)).toEqual([url]);
    await until(() => lastConnection()?.state === "open", "reopen");
    expect(lastConnection()).toEqual({ type: "connection", state: "open", resync: true });
    client.close();
    expect(closed.slice(before)).toEqual([url, `ws://127.0.0.1:${server.port}/ws`]);
  });
});

async function failingPeer(stage: string) {
  const host = serve(pan, 0, { token });
  const counts = { attempts: 0, releases: 0 };
  const seen: PanEvent[] = [];
  const peer = await connect(
    async () => {
      counts.attempts += 1;
      if (counts.attempts === 2 && stage === "resolve") {
        throw new PermanentConnectError(stage);
      }
      const port = counts.attempts === 1 ? host.port : server.port;
      return {
        url: `ws://127.0.0.1:${port}/ws`,
        token,
        close: () => {
          counts.releases += 1;
        },
      };
    },
    {
      verify: async (api) => {
        await api.version();
        if (counts.attempts === 2 && stage === "verify") {
          throw new PermanentConnectError(stage);
        }
      },
    },
  );
  peer.subscribe((e) => seen.push(e));
  await host.stop(true);
  return { peer, counts, seen };
}

test("late subscribers immediately see a drop and the reason retries stopped", async () => {
  const { peer, seen } = await failingPeer("resolve");
  try {
    await until(() => seen.length > 0, "the drop");
    const during: PanEvent[] = [];
    peer.subscribe((event) => during.push(event));
    expect(during).toEqual([{ type: "connection", state: "reconnecting" }]);
    await until(() => seen.length === 2, "the permanent failure");
    const after: PanEvent[] = [];
    peer.subscribe((event) => after.push(event));
    expect(after).toEqual([{ type: "connection", state: "disconnected", reason: "resolve" }]);
  } finally {
    peer.close();
  }
});

test.each(["resolve", "verify"])(
  "permanent %s failure waits for manual reconnect",
  async (stage) => {
    const { peer, counts, seen } = await failingPeer(stage);
    try {
      await until(() => seen.length >= 2, "permanent failure");
      await Bun.sleep(450);
      expect(seen).toEqual([
        { type: "connection", state: "reconnecting" },
        { type: "connection", state: "disconnected", reason: stage },
      ]);
      expect(counts).toEqual({ attempts: 2, releases: stage === "verify" ? 2 : 1 });
      peer.reconnect?.();
      await until(
        () => seen.some((e) => e.type === "connection" && e.state === "open"),
        "manual reconnect",
      );
      expect(seen[2]).toEqual({ type: "connection", state: "reconnecting" });
    } finally {
      peer.close();
    }
  },
);

test("connect fails with handshake timeout when a server accepts WS but never sends hello", async () => {
  let opened = () => {};
  const gotOpen = new Promise<void>((resolve) => {
    opened = resolve;
  });
  const silent = Bun.serve({
    port: 0,
    fetch(req, srv) {
      if (srv.upgrade(req)) {
        return undefined;
      }
      return new Response("upgrade required", { status: 426 });
    },
    websocket: {
      open() {
        opened();
      },
      message() {},
    },
  });
  let released = 0;
  try {
    jest.useFakeTimers();
    const pending = connect({
      url: `ws://127.0.0.1:${silent.port}/ws`,
      token: "silent",
      close: () => {
        released += 1;
      },
    });
    await gotOpen;
    jest.advanceTimersByTime(16_000);
    await expect(pending).rejects.toThrow("cannot reach pan");
    expect(released).toBe(1);
  } finally {
    jest.useRealTimers();
    await silent.stop(true);
  }
});
