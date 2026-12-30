import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { waitFor } from "../shared/wait.ts";
import { parseJson } from "../shared/wire.ts";
import type { McpOAuthConfig, McpOAuthStatus } from "../types.ts";

export interface McpOAuthOptions {
  home: string;
  server: string;
  url: string;
  config: McpOAuthConfig;
}

interface Grant {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
}

interface Login {
  url: string;
  state: string;
  verifier: string;
  redirectUri: string;
  listener: Bun.Server<undefined>;
  controller: AbortController;
  timer: Timer;
  claimed: boolean;
}

interface Refresh {
  controller: AbortController;
  token: Promise<string>;
}

const CALLBACK_PATH = "/callback";
const LOGIN_TIMEOUT_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
const LISTENER_IDLE_SECONDS = 30;
const REFRESH_MARGIN_MS = 60_000;
const LOOPBACK = new Set(["127.0.0.1", "[::1]", "localhost"]);
const BEARER_TOKEN = /^[\x21-\x7E]+$/u;
const ERROR_CODES = new Set([
  "access_denied",
  "invalid_client",
  "invalid_grant",
  "invalid_request",
  "invalid_scope",
  "invalid_target",
  "server_error",
  "temporarily_unavailable",
  "unauthorized_client",
  "unsupported_grant_type",
  "unsupported_response_type",
]);
const PAGE_HEADERS = {
  "cache-control": "no-store",
  connection: "close",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  "content-type": "text/html; charset=utf-8",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

/** Its message is safe to show and log: never provider text, tokens or secrets. */
class OAuthError extends Error {
  readonly code: string | undefined;

  constructor(message: string, code?: string) {
    super(message);
    this.name = "OAuthError";
    this.code = code;
  }
}

function safeError(error: unknown) {
  return error instanceof OAuthError ? error : new OAuthError("OAuth request failed");
}

function providerError(value: unknown) {
  const code = typeof value === "string" && ERROR_CODES.has(value) ? value : "unknown error";
  return new OAuthError(`OAuth provider refused the request (${code})`, code);
}

function notConnected() {
  return new OAuthError("OAuth not connected; sign in first");
}

function sha256(text: string) {
  return createHash("sha256").update(text).digest("base64url");
}

function identityOf({ server, url, config }: McpOAuthOptions) {
  const { clientId, authorizationUrl, tokenUrl, scopes } = config;
  return sha256(
    JSON.stringify([server, url, clientId, authorizationUrl, tokenUrl, scopes.toSorted()]),
  );
}

/** HTTPS, or HTTP on a loopback host, without embedded credentials or a fragment. */
export function isOAuthEndpoint(value: string) {
  const url = URL.parse(value);
  if (!url || url.username || url.password || url.hash) {
    return false;
  }
  return url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname));
}

function requireEndpoint(label: string, value: string) {
  if (!isOAuthEndpoint(value)) {
    throw new OAuthError(
      `OAuth ${label} must be HTTPS or loopback HTTP, without credentials or a fragment`,
    );
  }
}

/** RFC 8707 resource: origin and path only, since the query and userinfo may hold server secrets. */
function resourceOf(serverUrl: string) {
  const { origin, pathname } = new URL(serverUrl);
  return pathname === "/" ? origin : `${origin}${pathname}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isStoredGrant(value: unknown): value is Grant & { identity: string } {
  return (
    isRecord(value) &&
    typeof value["identity"] === "string" &&
    typeof value["accessToken"] === "string" &&
    ["string", "undefined"].includes(typeof value["refreshToken"]) &&
    ["number", "undefined"].includes(typeof value["expiresAt"])
  );
}

function accessTokenOf(body: Record<string, unknown>) {
  const token = body["access_token"];
  if (typeof token !== "string" || !BEARER_TOKEN.test(token)) {
    throw new OAuthError("OAuth provider returned no usable access token");
  }
  const type = body["token_type"] ?? "bearer";
  if (typeof type !== "string" || type.toLowerCase() !== "bearer") {
    throw new OAuthError("OAuth provider returned an unsupported token type");
  }
  return token;
}

function lifetimeOf(value: unknown) {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) {
    return Number.NaN;
  }
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : Number.NaN;
}

function grantOf(reply: unknown, requestedAt: number): Grant {
  const body = isRecord(reply) ? reply : {};
  const refreshToken = body["refresh_token"];
  const lifetime = lifetimeOf(body["expires_in"]);
  return {
    accessToken: accessTokenOf(body),
    ...(typeof refreshToken === "string" && refreshToken && { refreshToken }),
    ...(Number.isFinite(lifetime) && { expiresAt: requestedAt + lifetime * 1000 }),
  };
}

function codeOf(params: URLSearchParams) {
  if (params.has("error")) {
    throw providerError(params.get("error"));
  }
  const code = params.get("code");
  if (!code) {
    throw new OAuthError("OAuth provider returned no authorization code");
  }
  return code;
}

function page(status: number, text: string) {
  return new Response(`<!doctype html><title>Pan</title><p>${text}</p>`, {
    status,
    headers: PAGE_HEADERS,
  });
}

async function postForm(url: string, body: URLSearchParams, signal: AbortSignal) {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { accept: "application/json" },
      body,
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    });
    return { ok: response.ok, reply: parseJson(await response.text()) };
  } catch {
    signal.throwIfAborted();
    throw new OAuthError("OAuth token endpoint is unreachable");
  }
}

/** OAuth 2.0 authorization code + PKCE for one HTTP MCP server; grants persist in `<home>/mcp-oauth`. */
export class McpOAuth {
  private readonly config: McpOAuthConfig;
  private readonly url: string;
  private readonly identity: string;
  private readonly file: string;
  private pending: Login | undefined;
  private refreshing: Refresh | undefined;
  private error: string | undefined;
  private closed = false;

  constructor(options: McpOAuthOptions) {
    this.config = options.config;
    this.url = options.url;
    this.identity = identityOf(options);
    this.file = path.join(options.home, "mcp-oauth", `${sha256(options.server)}.json`);
  }

  status(): McpOAuthStatus {
    if (this.pending) {
      return { state: "pending" };
    }
    if (this.error) {
      return { state: "error", error: this.error };
    }
    return { state: this.hasGrant() ? "connected" : "disconnected" };
  }

  /** Whether stored credentials are worth trying, even while `status()` reports an error. */
  hasGrant() {
    return Boolean(this.load());
  }

  sameIdentity(other: McpOAuth | undefined) {
    return this.identity === other?.identity;
  }

  /** The URL to open in a browser on this machine; an unanswered sign-in keeps its URL. */
  async login() {
    this.assertOpen();
    if (this.pending?.claimed) {
      throw new OAuthError("OAuth sign-in is finishing");
    }
    if (this.pending) {
      return this.pending.url;
    }
    this.pending = this.startLogin();
    this.error = undefined;
    return this.pending.url;
  }

  async logout() {
    this.cancelRefresh();
    this.error = undefined;
    this.forget();
    await this.cancelLogin();
  }

  async close() {
    this.closed = true;
    this.cancelRefresh();
    await this.cancelLogin();
  }

  async token(signal?: AbortSignal) {
    const grant = this.current(signal);
    const { expiresAt = Infinity, refreshToken } = grant;
    if (!refreshToken || Date.now() < expiresAt - REFRESH_MARGIN_MS) {
      return grant.accessToken;
    }
    return this.sharedRefresh(grant, signal);
  }

  /** A replacement for a token the server answered 401 to. */
  async refresh(rejectedToken: string, signal?: AbortSignal) {
    const grant = this.current(signal);
    return grant.accessToken === rejectedToken
      ? this.sharedRefresh(grant, signal)
      : this.token(signal);
  }

  reject(token: string) {
    if (!this.closed && this.load()?.accessToken === token) {
      this.cancelRefresh();
      this.forget();
      this.error = "MCP server rejected the refreshed token. Sign in again.";
    }
  }

  private assertOpen() {
    if (this.closed) {
      throw new OAuthError("OAuth connection closed");
    }
  }

  private current(signal?: AbortSignal) {
    this.assertOpen();
    signal?.throwIfAborted();
    const grant = this.load();
    if (!grant) {
      throw notConnected();
    }
    return grant;
  }

  private load(): Grant | undefined {
    if (this.pending) {
      return undefined;
    }
    const stored = this.read();
    if (!isStoredGrant(stored) || stored.identity !== this.identity) {
      return undefined;
    }
    const { refreshToken, expiresAt = Infinity } = stored;
    return refreshToken || Date.now() < expiresAt ? stored : undefined;
  }

  private read() {
    try {
      return parseJson(readFileSync(this.file, "utf8"));
    } catch {
      return undefined;
    }
  }

  private save(grant: Grant) {
    mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const temp = `${this.file}.${crypto.randomUUID()}`;
    const text = JSON.stringify({ ...grant, identity: this.identity });
    writeFileSync(temp, text, { flag: "wx", mode: 0o600 });
    renameSync(temp, this.file);
  }

  private forget() {
    rmSync(this.file, { force: true });
  }

  private listen() {
    const { redirectPort = 0 } = this.config;
    try {
      return Bun.serve({
        hostname: "127.0.0.1",
        port: redirectPort,
        idleTimeout: LISTENER_IDLE_SECONDS,
        development: false,
        fetch: async (request) => this.callback(request),
      });
    } catch {
      throw new OAuthError(`OAuth callback port ${redirectPort} is unavailable`);
    }
  }

  private startLogin(): Login {
    requireEndpoint("server URL", this.url);
    requireEndpoint("authorization URL", this.config.authorizationUrl);
    requireEndpoint("token URL", this.config.tokenUrl);
    const listener = this.listen();
    try {
      this.cancelRefresh();
      this.forget();
      return this.buildLogin(listener);
    } catch (error) {
      void listener.stop(true);
      throw error;
    }
  }

  private buildLogin(listener: Login["listener"]): Login {
    const redirectUri = `http://127.0.0.1:${listener.port}${CALLBACK_PATH}`;
    const state = randomBytes(32).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    const url = this.authorizationUrl(redirectUri, state, verifier);
    const timer = setTimeout(() => {
      this.endLogin(new OAuthError("OAuth sign-in timed out"));
    }, LOGIN_TIMEOUT_MS);
    return {
      url,
      state,
      verifier,
      redirectUri,
      listener,
      controller: new AbortController(),
      timer,
      claimed: false,
    };
  }

  private authorizationUrl(redirectUri: string, state: string, verifier: string) {
    const url = new URL(this.config.authorizationUrl);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", this.config.clientId);
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("resource", resourceOf(this.url));
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge", sha256(verifier));
    url.searchParams.set("code_challenge_method", "S256");
    if (this.config.scopes.length) {
      url.searchParams.set("scope", this.config.scopes.join(" "));
    }
    return url.href;
  }

  private async callback(request: Request) {
    const { pathname, searchParams } = new URL(request.url);
    if (request.method !== "GET" || pathname !== CALLBACK_PATH) {
      return page(404, "Not found.");
    }
    const { pending } = this;
    if (!pending || pending.claimed || searchParams.get("state") !== pending.state) {
      return page(400, "This sign-in link is not valid.");
    }
    return this.finishLogin(pending, searchParams);
  }

  private async finishLogin(pending: Login, params: URLSearchParams) {
    pending.claimed = true;
    clearTimeout(pending.timer);
    try {
      await this.exchange(pending, codeOf(params));
      this.endLogin();
      return page(200, "Connected. You can close this tab.");
    } catch (error) {
      if (this.pending === pending) {
        this.endLogin(safeError(error));
      }
      return page(400, "Sign-in failed. Return to Pan.");
    }
  }

  private async exchange({ redirectUri, verifier, controller }: Login, code: string) {
    const grant = await this.requestGrant(
      {
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      },
      controller.signal,
    );
    controller.signal.throwIfAborted();
    this.cancelRefresh();
    this.save(grant);
  }

  private endLogin(error?: OAuthError) {
    void this.pending?.listener.stop(!this.pending.claimed);
    this.pending = undefined;
    this.error = error?.message;
  }

  private async cancelLogin() {
    const { pending } = this;
    this.pending = undefined;
    clearTimeout(pending?.timer);
    pending?.controller.abort(new OAuthError("OAuth sign-in cancelled"));
    await pending?.listener.stop(true);
  }

  private cancelRefresh() {
    this.refreshing?.controller.abort(new OAuthError("OAuth refresh cancelled"));
    this.refreshing = undefined;
  }

  private async requestGrant(params: Record<string, string>, signal: AbortSignal) {
    const { clientId, clientSecret, tokenUrl } = this.config;
    const resource = resourceOf(this.url);
    const body = new URLSearchParams({ ...params, client_id: clientId, resource });
    if (clientSecret) {
      body.set("client_secret", clientSecret);
    }
    const requestedAt = Date.now();
    const { ok, reply } = await postForm(tokenUrl, body, signal);
    signal.throwIfAborted();
    if (!ok) {
      throw providerError(isRecord(reply) ? reply["error"] : undefined);
    }
    return grantOf(reply, requestedAt);
  }

  private async sharedRefresh(grant: Grant, signal?: AbortSignal) {
    if (!this.refreshing) {
      const controller = new AbortController();
      this.refreshing = { controller, token: this.renew(grant, controller.signal) };
    }
    return waitFor(this.refreshing.token, signal);
  }

  private async renew(grant: Grant, signal: AbortSignal) {
    try {
      const next = await this.renewedGrant(grant, signal);
      this.error = undefined;
      return next.accessToken;
    } catch (error) {
      signal.throwIfAborted();
      const safe = safeError(error);
      this.error = safe.message;
      throw safe;
    } finally {
      if (!signal.aborted) {
        this.refreshing = undefined;
      }
    }
  }

  private async renewedGrant(grant: Grant, signal: AbortSignal) {
    try {
      const next = await this.requestRefresh(grant, signal);
      signal.throwIfAborted();
      const replacement = this.replacementOf(grant);
      if (!replacement) {
        this.save(next);
      }
      return replacement ?? next;
    } catch (error) {
      if (!(error instanceof OAuthError) || error.code !== "invalid_grant") {
        throw error;
      }
      return this.replaceRevoked(grant);
    }
  }

  private replaceRevoked(grant: Grant) {
    const replacement = this.replacementOf(grant);
    if (!replacement) {
      this.forget();
      throw new OAuthError("OAuth authorization expired; sign in again");
    }
    return replacement;
  }

  /** A grant stored since `grant` was read, by a new sign-in or another Pan process. */
  private replacementOf(grant: Grant) {
    const stored = this.load();
    if (!stored) {
      throw notConnected();
    }
    return stored.accessToken === grant.accessToken ? undefined : stored;
  }

  private async requestRefresh({ refreshToken }: Grant, signal: AbortSignal): Promise<Grant> {
    if (!refreshToken) {
      throw new OAuthError("OAuth provider issued no refresh token", "invalid_grant");
    }
    const params = { grant_type: "refresh_token", refresh_token: refreshToken };
    return { refreshToken, ...(await this.requestGrant(params, signal)) };
  }
}
