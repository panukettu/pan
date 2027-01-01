import { expect, test } from "bun:test";

import { connect, DeliveryUnknownError, NotSentError } from "../src/client/client.ts";
import type { PanEvent } from "../src/types.ts";
import { startHost, until } from "./host.ts";

async function opens(url: string, headers: Record<string, string> = {}) {
  const ws = new WebSocket(url, { headers });
  const opened = await new Promise<boolean>((resolve) => {
    ws.addEventListener("open", () => resolve(true));
    ws.addEventListener("error", () => resolve(false));
  });
  ws.close();
  return opened;
}

test("only local pages and clients with the right token reach the host", async () => {
  await using host = startHost();
  const base = `127.0.0.1:${host.port}`;
  const auth = { authorization: "Bearer host-secret" };
  const evil = { origin: "https://evil.example" };
  const rpc = async (extra: Record<string, string>) => {
    const headers = { "content-type": "application/json", ...extra };
    const request = { method: "POST", body: "[]", headers };
    return (await fetch(`http://${base}/rpc/profiles`, request)).status;
  };
  expect(await rpc(auth)).toBe(200);
  expect(await rpc({ ...auth, origin: "http://localhost:5173" })).toBe(200);
  expect(await rpc({})).toBe(401);
  expect(await rpc({ authorization: "Bearer host-secreT" })).toBe(401);
  expect(await rpc({ ...auth, ...evil })).toBe(403);
  expect(await rpc({ ...auth, origin: "http://127.0.0.1.evil.example" })).toBe(403);
  expect(await rpc({ ...auth, host: "evil.example" })).toBe(403);
  expect(await rpc({ ...auth, "content-type": "text/plain" })).toBe(415);

  expect(await opens(host.url, auth)).toBe(true);
  expect(await opens(host.url)).toBe(false);
  expect(await opens(host.url, { ...auth, ...evil })).toBe(false);
  expect(await opens(host.url, { authorization: "Bearer vscode" })).toBe(false);
  const ahp = `ws://${base}/ahp?tkn=`;
  expect(await opens(`${ahp}vscode`, { origin: "vscode-file://vscode-app" })).toBe(true);
  expect(await opens(`${ahp}wrong`)).toBe(false);
  expect(await opens(`${ahp}vscode`, evil)).toBe(false);
});

test("a dropped client gets every missed event once, in order, and no call is sent twice", async () => {
  await using host = startHost();
  const client = await connect({ url: host.url, token: host.token });
  const seen: PanEvent[] = [];
  const emitted: PanEvent[] = [];
  client.subscribe((event) => seen.push(event));
  host.pan.subscribe((event) => emitted.push(event));
  const id = await host.start("claude", "PERMIT one");
  await until(async () => (await host.pan.pending()).length, "the permission prompt");

  const pending = client.wait({ ids: [id], mode: "all" });
  await host.down();
  await expect(pending).rejects.toBeInstanceOf(DeliveryUnknownError);
  await expect(client.send({ ids: [id], text: "offline" })).rejects.toBeInstanceOf(NotSentError);
  await host.pan.answer({ sessionId: id, promptId: "p1", optionId: "allow" });
  await until(() => emitted.some((e) => e.type === "turn" && e.phase === "ended"), "the turn end");
  host.up();
  await until(() => seen.length === emitted.length + 2, "the missed events");
  await client.send({ ids: [id], text: "FAST two" });
  await until(() => seen.length === emitted.length + 2, "the live events");

  const isLink = (event: PanEvent) => event.type === "connection";
  expect(seen.filter(isLink)).toEqual([
    { type: "connection", state: "reconnecting" },
    { type: "connection", state: "open", resync: false },
  ]);
  const live: PanEvent[] = seen.filter((event) => !isLink(event));
  expect(live).toEqual(emitted);
  expect(host.sent()).toEqual(["PERMIT one", "FAST two"]);
  client.close();
});
