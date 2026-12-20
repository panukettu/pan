import { timingSafeEqual } from "node:crypto";

import type { ServeOptions } from "../types.ts";

const PROTOCOL = "pan";
const BEARER_PROTOCOL = `${PROTOCOL}.bearer.`;
const BEARER_HEADER = "Bearer ";

function offeredProtocols(request: Request) {
  const header = request.headers.get("sec-websocket-protocol") ?? "";
  return header.split(",").map((p) => p.trim());
}

/** The token from `Authorization: Bearer …`, or from the subprotocol browsers use since they can't set headers. */
function presentedToken(request: Request) {
  const header = request.headers.get("authorization");
  if (header?.startsWith(BEARER_HEADER)) {
    return header.slice(BEARER_HEADER.length);
  }
  const bearer = offeredProtocols(request).find((p) => p.startsWith(BEARER_PROTOCOL));
  return bearer?.slice(BEARER_PROTOCOL.length) ?? "";
}

function matches(value: string, token: string) {
  const given = Buffer.from(value);
  const expected = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** A client that offered subprotocols must get one back (browsers fail the handshake otherwise). */
export function upgradeHeaders(request: Request): Record<string, string> {
  return offeredProtocols(request).includes(PROTOCOL) ? { "sec-websocket-protocol": PROTOCOL } : {};
}

export function authorized(request: Request, token: string) {
  return matches(presentedToken(request), token);
}

function ahpTokenMatches(value: string | null, { token, ahpToken }: ServeOptions) {
  return Boolean(value && (matches(value, ahpToken ?? token) || matches(value, token)));
}

export function ahpAuthorized(request: Request, url: URL, host: ServeOptions) {
  const header = request.headers.get("authorization");
  const bearer = header?.startsWith(BEARER_HEADER) ? header.slice(BEARER_HEADER.length) : null;
  return ahpTokenMatches(url.searchParams.get("tkn"), host) || ahpTokenMatches(bearer, host);
}
