import { afterAll, describe, expect, test } from "bun:test";

import { connect } from "../src/client/client.ts";
import { Pan } from "../src/core/pan.ts";
import { serve } from "../src/server/server.ts";
import type { PanEvent } from "../src/types.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";

/** What `daemon.json` would hold: every host start makes a new token. */
let token = "reconnect-token";
const pan = new Pan({ config: testConfig(tempHome()), drivers: fakeDrivers().drivers });
const restarted = new Pan({ config: testConfig(tempHome()), drivers: fakeDrivers().drivers });
let server = serve(pan, 0, { token });
const port = server.port ?? 0;
const url = `ws://127.0.0.1:${port}/ws`;
const client = await connect(url, { token: async () => Promise.resolve(token) });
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
    const only = await connect(url, { token, events: [mine] });
    const none = await connect(url, { token, events: "none" });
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
  test("events emitted while the server was down are replayed, in order, after reconnecting", async () => {
    await server.stop(true);
    await until(() => lastConnection()?.state === "reconnecting", "reconnecting");
    await expect(client.profiles()).rejects.toThrow("pan connection closed");

    const emitted: PanEvent[] = [];
    const off = pan.subscribe((e) => emitted.push(e));
    const id = await startFast("while down");
    await Bun.sleep(50);
    off();
    const before = events.length;
    server = serve(pan, port, { token });
    await until(() => turnEnded(events.slice(before), id), "the replayed turn end");

    const after = events.slice(before);
    expect(after[0]).toEqual({ type: "connection", state: "open", resync: false });
    expect(after.slice(1, 1 + emitted.length)).toEqual(emitted);
    expect((await client.profiles()).length).toBeGreaterThan(0);
  });

  test("after a host restart with a new token the client reconnects with resync: true", async () => {
    await server.stop(true);
    await until(() => lastConnection()?.state === "reconnecting", "reconnecting");
    token = "restarted-token";
    server = serve(restarted, port, { token });
    await until(() => lastConnection()?.state === "open", "reopen");
    expect(lastConnection()).toEqual({ type: "connection", state: "open", resync: true });
  });
});
