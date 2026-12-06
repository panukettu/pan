import { afterAll, describe, expect, test } from "bun:test";

import { Pan } from "../src/core/pan.ts";
import { serve } from "../src/server/server.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";

const { drivers } = fakeDrivers();
const pan = new Pan({
  config: testConfig(tempHome(), { allowedOrigins: ["views://"] }),
  drivers,
});
const token = "origin-token";
const server = serve(pan, 0, { token });
const base = `http://127.0.0.1:${server.port}`;

afterAll(async () => {
  await server.stop(true);
  await pan.dispose();
});

async function rpc(origin: string | null) {
  return fetch(`${base}/rpc/profiles`, {
    method: "POST",
    body: "[]",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      ...(origin ? { origin } : {}),
    },
  });
}

async function wsOpens(origin: string) {
  // Bun's WebSocket accepts extra handshake headers.
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`, {
    headers: { origin, authorization: `Bearer ${token}` },
  });
  const opened = await new Promise<boolean>((resolve) => {
    ws.addEventListener("open", () => resolve(true));
    ws.addEventListener("error", () => resolve(false));
  });
  ws.close();
  return opened;
}

describe("server origin policy", () => {
  test("no origin, loopback origins and configured extras pass; other sites get 403", async () => {
    expect((await rpc(null)).status).toBe(200);
    expect((await rpc("http://localhost:5173")).status).toBe(200);
    expect((await rpc("https://[::1]:8443")).status).toBe(200);
    expect((await rpc("views://mainview")).status).toBe(200);
    expect((await rpc("https://evil.example")).status).toBe(403);
    expect((await rpc("http://127.0.0.1.evil.example")).status).toBe(403);
    expect(await wsOpens("http://127.0.0.1:3000")).toBe(true);
    expect(await wsOpens("https://evil.example")).toBe(false);
  });

  test("CORS: preflight and responses carry the allowed origin only", async () => {
    const pre = await fetch(`${base}/rpc/profiles`, {
      method: "OPTIONS",
      headers: { origin: "http://localhost:5173", "access-control-request-method": "POST" },
    });
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
    expect(pre.headers.get("access-control-allow-methods")).toContain("POST");
    expect(pre.headers.get("access-control-allow-headers")).toContain("authorization");
    const ok = await rpc("http://localhost:5173");
    expect(ok.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
    expect((await rpc(null)).headers.get("access-control-allow-origin")).toBeNull();
    const denied = await fetch(`${base}/rpc/profiles`, {
      method: "OPTIONS",
      headers: { origin: "https://evil.example" },
    });
    expect(denied.status).toBe(403);
    expect(denied.headers.get("access-control-allow-origin")).toBeNull();
  });
});
