import { afterEach, beforeEach, expect, test } from "bun:test";
import { statSync } from "node:fs";

import { connect } from "../src/client/client.ts";
import { Pan } from "../src/core/pan.ts";
import { mcpHttpHandler } from "../src/mcp/server.ts";
import { claudeDriver } from "../src/providers/claude/index.ts";
import { serve } from "../src/server/server.ts";
import type { PanClient, PanEvent } from "../src/types.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";
import { afterFirstTurn, afterTurnOf, fakeCli, until } from "./fakes/harness.ts";

const token = "daemon-token";
const mcpToken = "bridge-secret";
let cli: ReturnType<typeof fakeCli>;
let host: ReturnType<typeof serve>;
let pan: Pan;
let client: PanClient;

function peer() {
  return connect({ url: `ws://127.0.0.1:${host.port}/ws`, token });
}

beforeEach(async () => {
  cli = fakeCli("claude");
  const config = testConfig(tempHome());
  pan = new Pan({
    config,
    drivers: { ...fakeDrivers().drivers, claude: claudeDriver([]) },
    bridge: (session) => ({
      url: `http://127.0.0.1:${host.port}/mcp`,
      headers: { authorization: `Bearer ${mcpToken}`, "x-pan-session": session },
      instructions: config.instructions.bridge,
    }),
  });
  host = serve(pan, 0, { token, mcpToken, mcp: mcpHttpHandler(pan) });
  client = await peer();
});

afterEach(async () => {
  client.close();
  await host.stop(true);
  await pan.dispose();
  cli.remove();
});

interface RequestBody {
  id: number;
  method: string;
  params: { name: string; arguments: { query: string } };
}

class Mail {
  grants: string[] = [];
  calls: string[] = [];
  echo = false;
  redirect = false;
  forwarded = false;

  async fetch(req: Request) {
    const url = new URL(req.url);
    if (url.pathname === "/other") this.forwarded = true;
    if (url.pathname === "/token") {
      if (this.redirect) return Response.redirect(url.origin + "/other", 307);
      const form = new URLSearchParams(await req.text());
      this.grants.push(form.get("code") ?? form.get("refresh_token")!);
      return Response.json({
        access_token: "access-" + this.grants.length,
        refresh_token: "refresh-secret",
        token_type: "Bearer",
        expires_in: 3600,
      });
    }
    const auth = req.headers.get("authorization") ?? "";
    if (auth !== "Bearer access-" + this.grants.length) return new Response(null, { status: 401 });
    const { id, method, params } = (await req.json()) as RequestBody;
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    const tools = [{ name: "search", inputSchema: { type: "object" } }];
    if (method === "tools/call") {
      this.calls.push(auth);
      if (this.redirect || auth === "Bearer access-1") return new Response(auth, { status: 401 });
      if (this.echo) {
        const error = { code: -32000, message: "invalid " + auth };
        return Response.json({ jsonrpc: "2.0", id, error });
      }
      const text =
        params.name + " " + params.arguments.query + (this.grants.length ? "" : " " + auth);
      const content = [{ type: "text", text }];
      return Response.json({ jsonrpc: "2.0", id, result: { content } });
    }
    return Response.json({ jsonrpc: "2.0", id, result: { tools } });
  }
}

async function login(base: string) {
  const oauth = {
    clientId: "desktop-id",
    authorizationUrl: base + "/authorize",
    tokenUrl: base + "/token",
    scopes: ["read"],
  };
  await client.mcpServers({ mail: { type: "http", url: base + "/mcp", oauth } });
  expect(await client.mcpTools()).toEqual([]);
  const { url } = await client.mcpOAuth({ server: "mail", action: "login" });
  const params = new URL(url!).searchParams;
  const callback = new URL(params.get("redirect_uri")!);
  callback.searchParams.set("code", "test-code");
  callback.searchParams.set("state", "wrong");
  expect((await fetch(callback)).ok).toBeFalse();
  callback.searchParams.set("state", params.get("state")!);
  expect((await fetch(callback)).ok).toBeTrue();
  const settings = JSON.stringify(await client.mcpServers());
  expect(settings).not.toMatch(/access-\d|refresh-secret|test-code/u);
}

test("an agent can search mail after sign-in, refresh once on rejection and see errors without tokens", async () => {
  const mail = new Mail();
  using server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => mail.fetch(req) });
  await login(server.url.origin);
  const endpoint = `http://127.0.0.1:${host.port}`;
  const headers = { authorization: `Bearer ${mcpToken}` };
  expect((await fetch(endpoint + "/mcp")).status).toBe(401);
  expect((await fetch(endpoint + "/mcp", { headers })).status).toBe(400);
  expect((await fetch(endpoint + "/ws", { headers })).status).toBe(401);
  const { id } = await afterFirstTurn(client, "claude", "mail__search");
  expect((await client.detail(id)).items.at(-1)).toMatchObject({ text: "search inbox" });
  const argv: string[] = await Bun.file(cli.root + "/args").json();
  expect(argv.join(" ")).not.toContain(mcpToken);
  const config = argv[argv.indexOf("--mcp-config") + 1]!;
  expect(statSync(config).mode & 0o777).toBe(0o600);
  expect(mail.grants).toEqual(["test-code", "refresh-secret"]);
  expect(mail.calls).toEqual(["Bearer access-1", "Bearer access-2"]);
  mail.echo = true;
  const reply = await afterTurnOf(client, id, async () =>
    client.send({ ids: [id], text: "mail__search" }),
  );
  expect(reply).toBe("invalid Bearer ***");
  const listing = await afterTurnOf(client, id, async () =>
    client.send({ ids: [id], text: "list_sessions" }),
  );
  expect(listing).toContain(id);
  const detail = JSON.stringify(await client.detail(id));
  expect(detail).not.toMatch(/access-\d|refresh-secret|bridge-secret/u);
  const request = { server: "mail", tool: "search", arguments: {} };
  mail.redirect = true;
  await expect(client.mcpCall(request)).rejects.toThrow("unreachable");
  expect(mail.forwarded).toBeFalse();
  mail.redirect = false;
  await client.mcpOAuth({ server: "mail", action: "logout" });
  expect(await client.mcpTools()).toEqual([]);
  await client.release(id);
  expect(await Bun.file(config).exists()).toBeFalse();
  await expect(client.mcpCall(request)).rejects.toThrow("not connected");
});

test("a private app can use its own tool but cannot write, share its session or resume it", async () => {
  const mail = new Mail();
  using server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => mail.fetch(req) });
  const headers = { authorization: "Bearer access-0" };
  const events: PanEvent[] = [];
  client.subscribe((e) => events.push(e));
  const other = await peer();
  try {
    const { sessions, errors } = await client.start({
      agents: [{ profile: "claude" }],
      cwd: cli.root,
      text: "search",
      appMcp: { name: "mail", url: server.url.href, headers },
      permissions: "ask",
      worktree: "none",
      readOnly: true,
    });
    expect(errors).toEqual([]);
    const { id } = sessions[0]!;
    await until(() => events.some((e) => e.type === "turn" && e.phase === "ended"));
    expect((await client.detail(id)).items.at(-1)).toMatchObject({
      text: "search inbox [redacted]",
    });
    await expect(other.detail(id)).rejects.toThrow("another connection");
    await client.send({ ids: [id], text: "rm build" });
    await until(() => events.filter((e) => e.type === "turn" && e.phase === "ended").length === 2);
    expect((await client.detail(id)).items.at(-1)).toMatchObject({ text: "decision deny" });
    expect(JSON.stringify(events)).not.toContain("access-0");
    await client.release(id);
    await expect(client.send({ ids: [id], text: "again" })).rejects.toThrow("app MCP");
  } finally {
    other.close();
  }
});
