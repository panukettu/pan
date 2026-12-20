const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const LOOPBACK_HOST_HEADER = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/iu;

/** DNS rebinding: a page on a rebound name reaches 127.0.0.1 with that name as `Host`, so only loopback names pass. */
export function hostAllowed(host: string | null) {
  return host !== null && LOOPBACK_HOST_HEADER.test(host);
}

function isLoopback(origin: string) {
  try {
    const url = new URL(origin);
    return (
      (url.protocol === "http:" || url.protocol === "https:") && LOOPBACK_HOSTS.has(url.hostname)
    );
  } catch {
    return false;
  }
}

function listed(origin: string, allowed: string[]) {
  return allowed.some((a) => origin === a || (a.endsWith("://") && origin.startsWith(a)));
}

/**
 * Browsers always send `Origin` on WebSocket upgrades and cross-site requests; non-browser clients (CLI, MCP
 * bridge) send none. Accept no origin, loopback web origins on any port, and configured extras.
 */
export function originAllowed(origin: string | null, allowed: string[]) {
  return origin === null || isLoopback(origin) || listed(origin, allowed);
}

export function ahpOriginAllowed(origin: string | null, allowed: string[]) {
  return originAllowed(origin, allowed) || origin?.startsWith("vscode-file://");
}

function corsHeaders(origin: string | null): Record<string, string> {
  return origin
    ? {
        "access-control-allow-origin": origin,
        "access-control-expose-headers": "mcp-session-id",
        vary: "Origin",
      }
    : {};
}

export function withCors(response: Response, origin: string | null) {
  for (const [key, value] of Object.entries(corsHeaders(origin))) {
    response.headers.set(key, value);
  }
  return response;
}

export function preflight(origin: string | null) {
  return new Response(null, {
    status: 204,
    headers: {
      ...corsHeaders(origin),
      "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
      "access-control-allow-headers":
        "authorization, content-type, x-pan-session, mcp-session-id, mcp-protocol-version",
      "access-control-max-age": "600",
    },
  });
}
