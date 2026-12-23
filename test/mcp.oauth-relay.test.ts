import { afterEach, beforeEach, expect, test } from "bun:test";

import { connect } from "../src/client/client.ts";
import { Pan } from "../src/core/pan.ts";
import { serve } from "../src/server/server.ts";
import { wire } from "../src/shared/wire.ts";
import type { HttpMcpRelay, PanClient } from "../src/types.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";

const token = "local-test";
let host: ReturnType<typeof serve>;
let pan: Pan;
let client: PanClient;

beforeEach(async () => {
  pan = new Pan({ config: testConfig(tempHome()), drivers: fakeDrivers().drivers });
  host = serve(pan, 0, { token });
  client = await connect({ url: `ws://127.0.0.1:${host.port}/ws`, token });
});

afterEach(async () => {
  client.close();
  await host.stop(true);
  await pan.dispose();
});

function mailServer(base: string): HttpMcpRelay {
  return {
    type: "http",
    url: base + "/mcp",
    oauth: {
      clientId: "desktop-id",
      authorizationUrl: base + "/authorize?access_type=offline",
      tokenUrl: base + "/token",
      scopes: ["read"],
    },
  };
}

test("MCP settings reject unsafe OAuth configuration and report missing credentials", async () => {
  const mail = mailServer("https://example.org");
  for (const patch of [
    { clientSecret: "literal-secret" },
    { tokenUrl: "http://example.org/token" },
    { authorizationUrl: "javascript:alert(1)" },
    { redirectPort: 65536 },
    { scopes: ["read write"] },
    { accessToken: "token" },
  ]) {
    const oauth = { ...mail.oauth!, ...patch };
    await expect(client.mcpServers({ mail: { ...mail, oauth } })).rejects.toThrow("oauth");
  }
  for (const patch of [{ url: "http://example.org/mcp" }, { headers: { AUTHORIZATION: "x" } }]) {
    await expect(client.mcpServers({ mail: { ...mail, ...patch } })).rejects.toThrow("oauth");
  }
  const oauth = { ...mail.oauth!, clientSecret: "${PAN_TEST_MAIL_NOT_SET}" };
  const servers = await client.mcpServers({ mail: { ...mail, oauth } });
  expect(servers[0]?.missingEnv).toEqual(["PAN_TEST_MAIL_NOT_SET"]);
  await expect(login()).rejects.toThrow("PAN_TEST_MAIL_NOT_SET");
  await expect(client.mcpOAuth({ server: "unknown", action: "logout" })).rejects.toThrow();
});

async function login() {
  const { url } = await client.mcpOAuth({ server: "mail", action: "login" });
  return new URL(url!);
}

interface Rpc {
  id: number;
  method: string;
}

class Mail {
  grants: string[] = [];
  headers: string[] = [];
  starts = 0;
  reject = false;
  echo = "";
  deleted: string[] = [];

  async fetch(req: Request) {
    if (new URL(req.url).pathname === "/token") {
      const form = new URLSearchParams(await req.text());
      this.grants.push(form.get("grant_type")!);
      return Response.json({
        access_token: "access-" + this.grants.length,
        refresh_token: "refresh-secret",
        token_type: "Bearer",
        expires_in: 3600,
      });
    }
    this.headers.push(req.headers.get("authorization") ?? "");
    if (this.reject || this.headers.at(-1) !== "Bearer access-" + this.grants.length) {
      return new Response("denied " + this.headers.at(-1), { status: 401 });
    }
    if (req.method === "DELETE") {
      this.deleted.push(this.headers.at(-1)!);
      return new Response(null, { status: 204 });
    }
    const { id, method } = wire<Rpc>(await req.json());
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    if (method === "initialize") this.starts++;
    if (this.echo && method === "tools/call") {
      const error = { code: -32000, message: `invalid ${this.headers.at(-1)}` };
      if (this.echo === "tool") {
        const content = [{ type: "text", text: error.message }];
        return Response.json({ jsonrpc: "2.0", id, result: { isError: true, content } });
      }
      if (this.echo === "malformed")
        return Response.json({ jsonrpc: "2.0", id, error: { code: -32000 } });
      const rpc = { jsonrpc: "2.0", id, error };
      if (this.echo === "json") return Response.json(rpc);
      return new Response(`data: ${JSON.stringify(rpc)}\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    }
    const tools = [{ name: "search", inputSchema: { type: "object" } }];
    const content = [{ type: "text", text: "inbox" }];
    const result = method === "tools/list" ? { tools } : { content };
    return Response.json(
      { jsonrpc: "2.0", id, result },
      { headers: { "mcp-session-id": "s" + this.starts } },
    );
  }
}

async function consent(pending?: URL) {
  const url = pending ?? (await login());
  expect(url.searchParams.get("access_type")).toBe("offline");
  expect((await client.mcpServers())[0]?.oauth?.state).toBe("pending");
  const callback = new URL(url.searchParams.get("redirect_uri")!);
  callback.searchParams.set("code", "test-code");
  callback.searchParams.set("state", url.searchParams.get("state")!);
  const response = await fetch(callback);
  expect(response.ok).toBe(true);
  const statuses = await client.mcpServers();
  expect(statuses[0]?.oauth).toEqual({ state: "connected" });
  expect(JSON.stringify(statuses)).not.toMatch(/access-\d|refresh-secret|test-code/u);
}

test("browser login enables MCP discovery, retries a rejected token once and forgets tools on logout", async () => {
  const mail = new Mail();
  using server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => mail.fetch(req) });
  const entry = mailServer(server.url.origin);
  const list = await client.mcpServers({ mail: entry });
  expect(list[0]?.oauth?.state).toBe("disconnected");
  expect(await client.mcpTools()).toEqual([]);
  expect(mail.headers).toEqual([]);
  await consent();
  expect(await client.mcpTools()).toMatchObject([{ name: "mail__search" }]);
  expect(mail.headers).toEqual(Array(3).fill("Bearer access-1"));
  const request = { server: "mail", tool: "search", arguments: {} };
  mail.grants.push("expired");
  expect(await client.mcpCall(request)).toMatchObject({ content: [{ text: "inbox" }] });
  expect(mail.grants).toEqual(["authorization_code", "expired", "refresh_token"]);
  expect(mail.headers.slice(-2)).toEqual(["Bearer access-1", "Bearer access-3"]);
  mail.reject = true;
  await expect(client.mcpCall(request)).rejects.toThrow(/^MCP HTTP 401$/u);
  expect(mail.grants).toHaveLength(4);
  expect((await client.mcpServers())[0]?.oauth?.state).toBe("error");
  expect(await client.mcpTools()).toEqual([]);
  mail.reject = false;
  await client.mcpOAuth({ server: "mail", action: "logout" });
  expect(await client.mcpTools()).toEqual([]);
  await expect(client.mcpCall(request)).rejects.toThrow();
  await consent();
  expect(await client.mcpTools()).toMatchObject([{ name: "mail__search" }]);
  expect(mail.starts).toBe(2);
});

test("a new login cannot initialize an MCP session using the previous account", async () => {
  const mail = new Mail();
  using server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => mail.fetch(req) });
  await client.mcpServers({ mail: mailServer(server.url.origin) });
  await consent();
  const next = await login();
  expect(await client.mcpTools()).toEqual([]);
  await expect(client.mcpCall({ server: "mail", tool: "search", arguments: {} })).rejects.toThrow();
  await consent(next);
  expect(await client.mcpTools()).toMatchObject([{ name: "mail__search" }]);
  expect(mail.headers).toEqual(Array(3).fill("Bearer access-2"));
});

test("editing another MCP server preserves a pending login and removal forgets the grant", async () => {
  const mail = new Mail();
  using server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => mail.fetch(req) });
  const entry = mailServer(server.url.origin);
  entry.oauth!.tokenUrl += "?key=private-value";
  const [masked] = await client.mcpServers({ mail: entry });
  expect(JSON.stringify(masked)).not.toContain("private-value");
  await client.mcpServers({ mail: masked!.config });
  expect(pan.config.mcpServers["mail"]).toEqual(entry);
  await expect(client.mcpServers({ mail: null, renamed: masked!.config })).rejects.toThrow(
    "masked",
  );
  const url = await login();
  const [same] = await client.mcpServers({ mail: masked!.config });
  expect(same?.oauth?.state).toBe("pending");
  const statuses = await client.mcpServers({ docs: { type: "http", url: "https://example.test" } });
  expect(statuses.find((s) => s.name === "mail")?.oauth?.state).toBe("pending");
  await client.mcpServers({ docs: null });
  await consent(url);
  await client.mcpServers({ mail: null });
  const [added] = await client.mcpServers({ mail: entry });
  expect(added?.oauth?.state).toBe("disconnected");
});

test("a denied account switch leaves no access to the first mailbox", async () => {
  const mail = new Mail();
  using server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => mail.fetch(req) });
  await client.mcpServers({ mail: mailServer(server.url.origin) });
  await consent();
  const next = await login();
  const callback = new URL(next.searchParams.get("redirect_uri")!);
  callback.searchParams.set("state", next.searchParams.get("state")!);
  callback.searchParams.set("error", "access_denied");
  expect((await fetch(callback)).status).toBe(400);
  expect(await client.mcpTools()).toEqual([]);
  await expect(client.mcpCall({ server: "mail", tool: "search", arguments: {} })).rejects.toThrow(
    "not connected",
  );
});

test("changing scopes forgets the old grant even if the change is undone", async () => {
  const mail = new Mail();
  using server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => mail.fetch(req) });
  const entry = mailServer(server.url.origin);
  await client.mcpServers({ mail: entry });
  await consent();
  const [changed] = await client.mcpServers({
    mail: { ...entry, oauth: { ...entry.oauth!, scopes: ["other"] } },
  });
  expect(changed?.oauth?.state).toBe("disconnected");
  const [restored] = await client.mcpServers({ mail: entry });
  expect(restored?.oauth?.state).toBe("disconnected");
});

test("a Gmail-style server can be renamed while private query values stay masked", async () => {
  const entry = mailServer("https://example.test");
  entry.oauth!.authorizationUrl += "&prompt=consent";
  const [mail] = await client.mcpServers({ mail: entry });
  const [work] = await client.mcpServers({ mail: null, work: mail!.config });
  expect(work?.name).toBe("work");
  expect(pan.config.mcpServers["work"]).toEqual(entry);
  entry.oauth!.authorizationUrl += "&login_hint=private";
  expect(JSON.stringify(await client.mcpServers({ work: entry }))).not.toContain("private");
});

test("OAuth RPC errors cannot echo credentials in JSON or event streams", async () => {
  const mail = new Mail();
  using server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => mail.fetch(req) });
  await client.mcpServers({ mail: mailServer(server.url.origin) });
  await consent();
  for (const echo of ["json", "events"]) {
    mail.echo = echo;
    await expect(client.mcpCall({ server: "mail", tool: "search", arguments: {} })).rejects.toThrow(
      "invalid Bearer ***",
    );
  }
  const request = { server: "mail", tool: "search", arguments: {} };
  mail.echo = "tool";
  expect(await client.mcpCall(request)).toMatchObject({
    isError: true,
    content: [{ text: "invalid Bearer ***" }],
  });
  mail.echo = "malformed";
  await expect(client.mcpCall(request)).rejects.toThrow("MCP request failed");
});

test("logout and removal close the corresponding authenticated MCP sessions", async () => {
  const mail = new Mail();
  using server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => mail.fetch(req) });
  await client.mcpServers({ mail: mailServer(server.url.origin) });
  await consent();
  await client.mcpTools();
  await client.mcpOAuth({ server: "mail", action: "logout" });
  await consent();
  await client.mcpTools();
  await client.mcpServers({ mail: null });
  expect(mail.deleted).toEqual(["Bearer access-1", "Bearer access-2"]);
});
