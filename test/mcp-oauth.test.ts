import { afterEach, expect, jest, setSystemTime, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";

import { McpOAuth, isOAuthEndpoint } from "../src/core/mcp-oauth.ts";
import type { McpOAuthConfig } from "../src/types.ts";
import { tempHome } from "./fake-driver.ts";

const RESOURCE = "https://mcp.example.test/mcp";
const SECRET = "fake-client-secret";
const LEAK = "provider-echoed-secret";
const HOUR = 3_600_000;

const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  jest.useRealTimers();
  setSystemTime();
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

function sha256(text: string) {
  return createHash("sha256").update(text).digest("base64url");
}

/** An authorization server that consents at once, checks PKCE, and rotates refresh tokens. */
class Provider {
  readonly server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => this.route(request),
  });
  readonly origin = this.server.url.origin;
  readonly grants: URLSearchParams[] = [];
  readonly stolen: string[] = [];
  readonly codes = new Map<string, URLSearchParams>();
  denial = "";
  respond:
    | ((form: URLSearchParams) => Response | undefined | Promise<Response | undefined>)
    | undefined;
  issued = 0;
  refreshToken = "";

  constructor() {
    cleanups.push(() => this.server.stop(true));
  }

  private authorize(params: URLSearchParams) {
    const back = new URL(params.get("redirect_uri") ?? "");
    back.searchParams.set("state", params.get("state") ?? "");
    if (this.denial) {
      back.searchParams.set("error", this.denial);
      back.searchParams.set("error_description", LEAK);
    } else {
      const code = crypto.randomUUID();
      this.codes.set(code, params);
      back.searchParams.set("code", code);
    }
    return Response.redirect(back.href, 302);
  }

  private accepts(form: URLSearchParams) {
    if (form.get("client_id") !== "client" || form.get("client_secret") !== SECRET) return false;
    if (form.get("grant_type") === "refresh_token") {
      return form.get("refresh_token") === this.refreshToken;
    }
    const code = form.get("code") ?? "";
    const asked = this.codes.get(code);
    this.codes.delete(code);
    return (
      asked?.get("code_challenge") === sha256(form.get("code_verifier") ?? "") &&
      asked.get("redirect_uri") === form.get("redirect_uri")
    );
  }

  private async route(request: Request) {
    const url = new URL(request.url);
    if (url.pathname === "/authorize") return this.authorize(url.searchParams);
    const form = new URLSearchParams(await request.text());
    if (url.pathname === "/stolen") {
      this.stolen.push(form.toString());
      return new Response();
    }
    this.grants.push(form);
    const override = await this.respond?.(form);
    if (override) return override;
    return this.accepts(form) ? this.issue() : failure("invalid_grant");
  }

  issue() {
    this.issued += 1;
    this.refreshToken = `refresh-${this.issued}`;
    return Response.json({
      access_token: `access-${this.issued}`,
      refresh_token: this.refreshToken,
      token_type: "Bearer",
      expires_in: 3600,
    });
  }

  config(extra: Partial<McpOAuthConfig> = {}): McpOAuthConfig {
    return {
      clientId: "client",
      clientSecret: SECRET,
      authorizationUrl: `${this.origin}/authorize?access_type=offline&prompt=consent&state=fixed`,
      tokenUrl: `${this.origin}/token`,
      scopes: ["mail.read", "mail.send"],
      ...extra,
    };
  }
}

function failure(error: string, status = 400) {
  return Response.json({ error, error_description: LEAK }, { status });
}

interface Setup {
  home: string;
  provider: Provider;
  config?: McpOAuthConfig;
  server?: string;
  url?: string;
}

function open({ home, provider, config, server = "gmail", url = RESOURCE }: Setup) {
  const oauth = new McpOAuth({ home, server, url, config: config ?? provider.config() });
  cleanups.push(() => oauth.close());
  return oauth;
}

function fresh() {
  const setup = { home: tempHome(), provider: new Provider() };
  return { ...setup, oauth: open(setup) };
}

async function connected() {
  const setup = fresh();
  const response = await fetch(await setup.oauth.login());
  expect(response.status).toBe(200);
  return setup;
}

function callbackOf(authorization: string) {
  const params = new URL(authorization).searchParams;
  const callback = new URL(params.get("redirect_uri") ?? "");
  callback.searchParams.set("state", params.get("state") ?? "");
  return callback;
}

function files(home: string) {
  const dir = path.join(home, "mcp-oauth");
  return readdirSync(dir).map((name) => path.join(dir, name));
}

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}

/** Holds the provider's next token response until released. */
function hold(provider: Provider) {
  const arrived = gate();
  const release = gate();
  provider.respond = async () => {
    arrived.resolve();
    await release.promise;
    return undefined;
  };
  cleanups.push(() => release.resolve());
  return { arrived: arrived.promise, release: release.resolve };
}

async function messageOf(work: Promise<unknown>) {
  try {
    await work;
  } catch (error) {
    return String(error);
  }
  throw new Error("expected a rejection");
}

test("signs in through the browser and keeps the connection across restarts", async () => {
  const { home, provider, oauth } = fresh();
  expect(oauth.status()).toEqual({ state: "disconnected" });
  await expect(oauth.token()).rejects.toThrow("not connected");

  const url = await oauth.login();
  const params = new URL(url).searchParams;
  expect(oauth.status()).toEqual({ state: "pending" });
  expect(await oauth.login()).toBe(url);
  expect(params.get("access_type")).toBe("offline");
  expect(params.get("scope")).toBe("mail.read mail.send");
  expect(params.get("code_challenge_method")).toBe("S256");
  expect(params.getAll("state")).toHaveLength(1);
  expect(params.get("state")).not.toBe("fixed");
  expect(callbackOf(url).hostname).toBe("127.0.0.1");

  const page = await fetch(url);
  expect(page.status).toBe(200);
  expect(page.headers.get("cache-control")).toBe("no-store");
  expect(await page.text()).toContain("Connected");
  expect(oauth.status()).toEqual({ state: "connected" });
  expect(await oauth.token()).toBe("access-1");
  await expect(fetch(callbackOf(url))).rejects.toThrow();

  const [file = ""] = files(home);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
  await oauth.close();
  const restarted = open({ home, provider });
  expect(restarted.status()).toEqual({ state: "connected" });
  expect(await restarted.token()).toBe("access-1");
});

test("unset client credentials leave the server disconnected", () => {
  const provider = new Provider();
  const config = provider.config({ clientId: "", clientSecret: "" });
  const oauth = open({ home: tempHome(), provider, config });
  expect(oauth.status()).toEqual({ state: "disconnected" });
});

test("a grant replaced by another Pan process is adopted instead of dropped", async () => {
  const { home, provider, oauth } = await connected();
  const held = hold(provider);
  const stale = oauth.refresh("access-1");
  await held.arrived;
  provider.respond = undefined;
  expect(await open({ home, provider }).refresh("access-1")).toBe("access-2");
  held.release();
  expect(await stale).toBe("access-2");
  expect(oauth.status()).toEqual({ state: "connected" });
});

test("signs in as a public client", async () => {
  const provider = new Provider();
  const { clientSecret: _, ...config } = provider.config();
  provider.respond = (form) => (form.has("client_secret") ? undefined : provider.issue());
  const oauth = open({ home: tempHome(), provider, config });
  await fetch(await oauth.login());
  expect(await oauth.token()).toBe("access-1");
});

test.each([
  ["https://MCP.Example.test:443/mcp?key=embedded-key", "https://mcp.example.test/mcp"],
  ["https://mcp.example.test:8443/mcp/", "https://mcp.example.test:8443/mcp/"],
  ["https://mcp.example.test/?key=embedded-key", "https://mcp.example.test"],
])("names %p as resource %p in every authorization and token request", async (url, resource) => {
  const provider = new Provider();
  const authorizationUrl = `${provider.origin}/authorize?resource=fixed`;
  const oauth = open({
    home: tempHome(),
    provider,
    url,
    config: provider.config({ authorizationUrl }),
  });
  const authorization = await oauth.login();
  expect(new URL(authorization).searchParams.getAll("resource")).toEqual([resource]);
  expect(authorization).not.toContain("embedded-key");
  await fetch(authorization);
  await oauth.refresh("access-1");
  expect(provider.grants.map((form) => form.get("grant_type"))).toEqual([
    "authorization_code",
    "refresh_token",
  ]);
  for (const form of provider.grants) {
    expect(form.getAll("resource")).toEqual([resource]);
    expect(form.toString()).not.toContain("embedded-key");
  }
});

test("forged and replayed callbacks neither connect nor cancel the sign-in", async () => {
  const { provider, oauth } = fresh();
  const url = await oauth.login();
  const callback = callbackOf(url);
  const forged = new URL(callback);
  forged.searchParams.set("state", "forged");
  forged.searchParams.set("code", "forged");
  const elsewhere = new URL(callback);
  elsewhere.pathname = "/other";
  expect((await fetch(forged)).status).toBe(400);
  expect((await fetch(elsewhere)).status).toBe(404);
  expect((await fetch(callback, { method: "POST" })).status).toBe(404);
  expect(provider.grants).toHaveLength(0);
  expect(oauth.status()).toEqual({ state: "pending" });

  const held = hold(provider);
  const signIn = fetch(url);
  await held.arrived;
  await expect(oauth.login()).rejects.toThrow("finishing");
  callback.searchParams.set("code", "replayed");
  expect((await fetch(callback)).status).toBe(400);
  held.release();
  expect((await signIn).status).toBe(200);
  expect(provider.grants).toHaveLength(1);
});

test("a denied sign-in reports the error code without provider text", async () => {
  const { provider, oauth } = fresh();
  provider.denial = "access_denied";
  const page = await fetch(await oauth.login());
  expect(page.status).toBe(400);
  expect(await page.text()).not.toContain(LEAK);
  expect(oauth.status().state).toBe("error");
  expect(oauth.status().error).toContain("access_denied");
  expect(oauth.status().error).not.toContain(LEAK);

  provider.denial = "";
  await fetch(await oauth.login());
  expect(oauth.status()).toEqual({ state: "connected" });
});

test("token endpoint failures stay safe and credentials never follow redirects", async () => {
  const { provider, oauth } = fresh();
  const replies = [
    () => failure(LEAK),
    () => new Response(LEAK),
    () => Response.json({ access_token: `${LEAK}\n`, token_type: "Bearer" }),
    () => Response.json({ access_token: LEAK, token_type: "mac" }),
    () => Response.redirect(`${provider.origin}/stolen`, 307),
  ];
  for (const reply of replies) {
    provider.respond = reply;
    expect((await fetch(await oauth.login())).status).toBe(400);
    expect(oauth.status().state).toBe("error");
    expect(oauth.status().error).not.toContain(LEAK);
  }
  expect(provider.stolen).toEqual([]);
});

test("refuses endpoints that would expose credentials", async () => {
  const provider = new Provider();
  const home = tempHome();
  const insecure = "http://auth.example.test/token";
  const setups: Setup[] = [
    { home, provider, config: provider.config({ tokenUrl: insecure }) },
    { home, provider, config: provider.config({ authorizationUrl: "file:///etc/passwd" }) },
    { home, provider, url: "http://mcp.example.test/mcp" },
  ];
  for (const setup of setups) {
    await expect(open(setup).login()).rejects.toThrow("HTTPS");
  }
});

test.each([
  ["https://auth.example.test/token?prompt=consent", true],
  ["http://127.0.0.1:8080/token", true],
  ["http://[::1]/token", true],
  ["http://localhost/token", true],
  ["http://localhost.example.test/token", false],
  ["https://user:pass@auth.example.test/token", false],
  ["https://auth.example.test/token#part", false],
  ["javascript:alert(1)", false],
  ["", false],
])("endpoint %p accepted: %p", (url, accepted) => {
  expect(isOAuthEndpoint(url)).toBe(accepted);
});

test("a new sign-in supersedes a refresh in flight", async () => {
  const { provider, oauth } = await connected();
  const held = hold(provider);
  const refresh = messageOf(oauth.refresh("access-1"));
  await held.arrived;
  provider.respond = undefined;
  expect((await fetch(await oauth.login())).status).toBe(200);
  expect(await refresh).toContain("cancelled");
  held.release();
  expect(await oauth.token()).toBe("access-2");
  expect(await oauth.refresh("access-2")).toBe("access-3");
  expect(oauth.status()).toEqual({ state: "connected" });
});

test("an expiring token is refreshed once for concurrent callers and rotates", async () => {
  const { home, provider, oauth } = await connected();
  setSystemTime(Date.now() + HOUR - 30_000);
  const held = hold(provider);
  const abandoned = new AbortController();
  const callers = [oauth.token(), oauth.token(), oauth.refresh("access-1")];
  const quitter = messageOf(oauth.token(abandoned.signal));
  await held.arrived;
  abandoned.abort(new Error("caller left"));
  expect(await quitter).toContain("caller left");
  held.release();
  expect(await Promise.all(callers)).toEqual(["access-2", "access-2", "access-2"]);
  expect(provider.grants).toHaveLength(2);

  setSystemTime(Date.now() + HOUR);
  expect(await open({ home, provider }).token()).toBe("access-3");
  expect(await oauth.token()).toBe("access-3");
});

test("a rejected token is refreshed only while it is still current", async () => {
  const { provider, oauth } = await connected();
  expect(await oauth.refresh("access-1")).toBe("access-2");
  expect(await oauth.refresh("access-1")).toBe("access-2");
  expect(provider.grants).toHaveLength(2);
});

test("keeps the refresh token when the provider does not rotate it", async () => {
  const { provider, oauth } = await connected();
  provider.respond = () => Response.json({ access_token: "same-refresh", expires_in: 3600 });
  expect(await oauth.refresh("access-1")).toBe("same-refresh");
  provider.respond = undefined;
  expect(await oauth.refresh("same-refresh")).toBe("access-2");
});

test("an outage keeps the credentials while a revoked grant drops them", async () => {
  const { home, provider, oauth } = await connected();
  provider.respond = () => failure("server_error", 503);
  expect(await messageOf(oauth.refresh("access-1"))).not.toContain(LEAK);
  expect(oauth.status().state).toBe("error");
  expect(oauth.hasGrant()).toBe(true);

  provider.respond = undefined;
  expect(await oauth.refresh("access-1")).toBe("access-2");
  expect(oauth.status()).toEqual({ state: "connected" });

  provider.respond = () => failure("invalid_grant");
  await expect(oauth.refresh("access-2")).rejects.toThrow("sign in again");
  expect(oauth.status().state).toBe("error");
  expect(oauth.hasGrant()).toBe(false);
  await expect(oauth.token()).rejects.toThrow("not connected");
  expect(files(home)).toEqual([]);
});

test("a grant without a refresh token ends when its access token does", async () => {
  const { provider, oauth } = fresh();
  provider.respond = () =>
    Response.json({ access_token: "short", token_type: "bearer", expires_in: 30 });
  await fetch(await oauth.login());
  expect(await oauth.token()).toBe("short");
  setSystemTime(Date.now() + 31_000);
  expect(oauth.status()).toEqual({ state: "disconnected" });
  await expect(oauth.token()).rejects.toThrow("not connected");
});

test("credentials are not reused for another server, target, issuer, client or scope", async () => {
  const { home, provider, oauth } = await connected();
  const others: Partial<Setup>[] = [
    { server: "other" },
    { url: "https://elsewhere.example.test/mcp" },
    { config: provider.config({ tokenUrl: `${provider.origin}/token2` }) },
    { config: provider.config({ authorizationUrl: `${provider.origin}/authorize2` }) },
    { config: provider.config({ clientId: "other" }) },
    { config: provider.config({ scopes: ["mail.read"] }) },
  ];
  for (const other of others) {
    const changed = open({ home, provider, ...other });
    expect(changed.status()).toEqual({ state: "disconnected" });
    await expect(changed.token()).rejects.toThrow("not connected");
  }
  expect(open({ home: tempHome(), provider }).status()).toEqual({ state: "disconnected" });
  expect(await oauth.token()).toBe("access-1");
});

test("logout forgets credentials and a refresh in flight cannot restore them", async () => {
  const { home, provider, oauth } = await connected();
  const held = hold(provider);
  const refresh = messageOf(oauth.refresh("access-1"));
  await held.arrived;
  await oauth.logout();
  held.release();
  expect(await refresh).toContain("cancelled");
  expect(oauth.status()).toEqual({ state: "disconnected" });
  expect(files(home)).toEqual([]);
});

test("logout cancels a sign-in before and during the code exchange", async () => {
  const { provider, oauth } = fresh();
  const url = await oauth.login();
  await oauth.logout();
  expect(oauth.status()).toEqual({ state: "disconnected" });
  await expect(fetch(callbackOf(url))).rejects.toThrow();

  const held = hold(provider);
  const signIn = messageOf(fetch(await oauth.login()));
  await held.arrived;
  await oauth.logout();
  held.release();
  await signIn;
  expect(oauth.status()).toEqual({ state: "disconnected" });
});

test("close aborts work but keeps stored credentials", async () => {
  const { home, provider, oauth } = await connected();
  const held = hold(provider);
  const refresh = messageOf(oauth.refresh("access-1"));
  await held.arrived;
  await oauth.close();
  held.release();
  expect(await refresh).toContain("cancelled");
  await expect(oauth.token()).rejects.toThrow("closed");
  await expect(oauth.login()).rejects.toThrow("closed");
  const reopened = open({ home, provider });
  expect(await reopened.token()).toBe("access-1");
  const url = await reopened.login();
  await reopened.close();
  await expect(fetch(callbackOf(url))).rejects.toThrow();
});

test("an unanswered sign-in times out", async () => {
  const { oauth } = await connected();
  jest.useFakeTimers();
  const url = await oauth.login();
  jest.advanceTimersByTime(5 * 60_000);
  jest.useRealTimers();
  expect(oauth.status()).toEqual({ state: "error", error: "OAuth sign-in timed out" });
  await expect(oauth.token()).rejects.toThrow("not connected");
  await expect(fetch(callbackOf(url))).rejects.toThrow();
});

test("a configured callback port is used, reported when taken, and freed", async () => {
  const blocker = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const redirectPort = blocker.port ?? 0;
  const provider = new Provider();
  const oauth = open({
    home: tempHome(),
    provider,
    config: provider.config({ redirectPort }),
  });
  await expect(oauth.login()).rejects.toThrow(`port ${redirectPort}`);
  await blocker.stop(true);
  expect(callbackOf(await oauth.login()).port).toBe(String(redirectPort));
  await oauth.logout();
  expect((await fetch(await oauth.login())).status).toBe(200);
  await Bun.sleep(20);
  const blocker2 = Bun.serve({
    hostname: "127.0.0.1",
    port: redirectPort,
    fetch: () => new Response(),
  });
  try {
    await expect(oauth.login()).rejects.toThrow(`port ${redirectPort}`);
    expect(oauth.status()).toEqual({ state: "connected" });
    expect(await oauth.token()).toBe("access-1");
  } finally {
    await blocker2.stop(true);
  }
  expect(callbackOf(await oauth.login()).port).toBe(String(redirectPort));
});

test("startLogin releases the callback listener when clearing credentials fails", async () => {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const redirectPort = probe.port ?? 0;
  await probe.stop(true);
  const home = tempHome();
  const provider = new Provider();
  const oauth = open({ home, provider, config: provider.config({ redirectPort }) });
  await fetch(await oauth.login());
  const [grantPath] = files(home);
  rmSync(grantPath!, { force: true });
  mkdirSync(grantPath!);
  await expect(oauth.login()).rejects.toThrow();
  const rebound = Bun.serve({
    hostname: "127.0.0.1",
    port: redirectPort,
    fetch: () => new Response(),
  });
  await rebound.stop(true);
});

test("empty or boolean expires_in is ignored instead of expiring the token immediately", async () => {
  for (const expires_in of ["", false, 0]) {
    const { provider, oauth } = fresh();
    provider.respond = () =>
      Response.json({ access_token: "live-token", token_type: "bearer", expires_in });
    await fetch(await oauth.login());
    expect(oauth.status()).toEqual({ state: "connected" });
    expect(await oauth.token()).toBe("live-token");
  }
});
