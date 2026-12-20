import { afterAll, describe, expect, test } from "bun:test";

import { Pan } from "../src/core/pan.ts";
import { serve } from "../src/server/server.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";

const token = "s3cret-token";
const { drivers } = fakeDrivers();
const pan = new Pan({ config: testConfig(tempHome()), drivers });
const ahpToken = "separate-token";
const ahp = { open() {}, message() {}, close() {}, dispose() {} };
const server = serve(pan, 0, { token, ahp, ahpToken });
const base = `http://127.0.0.1:${server.port}`;
const JSON_TYPE = { "content-type": "application/json" };

afterAll(async () => {
  await server.stop(true);
  await pan.dispose();
});

async function rpc(headers: Record<string, string>, method = "POST") {
  return fetch(`${base}/rpc/profiles`, {
    method,
    headers,
    ...(method === "POST" ? { body: "[]" } : {}),
  });
}

interface Dial {
  path?: string;
  headers?: Record<string, string>;
  protocols?: string[];
}

/** The negotiated subprotocol, or null when the handshake was refused. */
async function wsProtocol({ headers = {}, protocols = [], path = "/ws" }: Dial) {
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}${path}`, { headers, protocols });
  const opened = await new Promise<boolean>((resolve) => {
    ws.addEventListener("open", () => resolve(true));
    ws.addEventListener("error", () => resolve(false));
  });
  ws.close();
  return opened ? ws.protocol : null;
}

describe("server auth", () => {
  test("HTTP RPC needs the bearer token", async () => {
    expect((await rpc(JSON_TYPE)).status).toBe(401);
    expect((await rpc({ ...JSON_TYPE, authorization: "Bearer wrong-token!" })).status).toBe(401);
    const ok = await rpc({ ...JSON_TYPE, authorization: `Bearer ${token}` });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { result: unknown[] }).result.length).toBeGreaterThan(0);
  });

  test("WebSocket needs the token as a header or as a pan.bearer subprotocol", async () => {
    expect(await wsProtocol({})).toBeNull();
    expect(await wsProtocol({ protocols: ["pan", "pan.bearer.wrong"] })).toBeNull();
    expect(await wsProtocol({ headers: { authorization: `Bearer ${token}` } })).toBe("");
    expect(await wsProtocol({ protocols: ["pan", `pan.bearer.${token}`] })).toBe("pan");
  });

  test("a non-loopback Host is refused (DNS rebinding)", async () => {
    const auth = { ...JSON_TYPE, authorization: `Bearer ${token}` };
    expect((await rpc({ ...auth, host: `localhost:${server.port}` })).status).toBe(200);
    expect((await rpc({ ...auth, host: "[::1]" })).status).toBe(200);
    expect((await rpc({ ...auth, host: `evil.example:${server.port}` })).status).toBe(403);
    expect((await rpc({ ...auth, host: "127.0.0.1.evil.example" })).status).toBe(403);
  });

  test("RPC over HTTP is POST with a JSON body only", async () => {
    const auth = { authorization: `Bearer ${token}` };
    expect((await rpc(auth, "GET")).status).toBe(405);
    expect((await rpc({ ...auth, "content-type": "text/plain" })).status).toBe(415);
    expect((await rpc({ ...auth, "content-type": "application/json; charset=utf-8" })).status).toBe(
      200,
    );
  });

  test("/health is open", async () => {
    const response = await fetch(`${base}/health`);
    expect(await response.json()).toEqual({ ok: true, pid: process.pid });
  });
});

test("AHP accepts the dedicated token and Electron origin only on its route", async () => {
  const headers = { origin: "vscode-file://vscode-app" };
  const path = `/ahp?tkn=${ahpToken}`;
  expect(await wsProtocol({ path, headers })).toBe("");
  expect(await wsProtocol({ path: `/ahp?tkn=${token}` })).toBe("");
  expect(await wsProtocol({ headers: { authorization: `Bearer ${ahpToken}` } })).toBeNull();
  expect(await wsProtocol({ path: "/ahp", headers: { authorization: `Bearer ${ahpToken}` } })).toBe(
    "",
  );
  expect(await wsProtocol({ path: "/ahp?tkn=wrong" })).toBeNull();
  expect(await wsProtocol({ path: "/ahp" })).toBeNull();
  expect(await wsProtocol({ path, headers: { origin: "https://evil.example" } })).toBeNull();
  expect((await fetch(base + path, { headers: { host: "evil.example" } })).status).toBe(403);
  expect(await wsProtocol({ path: `/ws?tkn=${token}` })).toBeNull();
  expect(
    await wsProtocol({ headers: { ...headers, authorization: `Bearer ${token}` } }),
  ).toBeNull();
  expect((await rpc({ ...JSON_TYPE, ...headers, authorization: `Bearer ${token}` })).status).toBe(
    403,
  );
});
