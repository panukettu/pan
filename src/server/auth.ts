import { timingSafeEqual } from "node:crypto";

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

export function authorized(request: Request, token: string) {
  const given = Buffer.from(presentedToken(request));
  const expected = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** A client that offered subprotocols must get one back (browsers fail the handshake otherwise). */
export function upgradeHeaders(request: Request): Record<string, string> {
  return offeredProtocols(request).includes(PROTOCOL) ? { "sec-websocket-protocol": PROTOCOL } : {};
}
