import type { PeerParents, Peers } from "../types.ts";
import { PeerLink } from "./peer-link.ts";
import type { RemoteOps } from "./remote.ts";

/** The pans on `hosts`, for sessions of `parents`. */
export function createPeers(
  hosts: readonly string[],
  parents: PeerParents,
  ops: Partial<RemoteOps> = {},
): Peers {
  const shutdown = new AbortController();
  const { signal: disposed } = shutdown;
  const links = new Map<string, PeerLink>();
  for (const host of hosts) {
    const link = new PeerLink(host, parents, { ...ops, signal: disposed });
    links.set(host, link);
    parents.trackPeers(link);
  }
  return {
    hosts,
    api: async (host, callerId, signal) => {
      signal?.throwIfAborted();
      disposed.throwIfAborted();
      const link = links.get(host);
      if (!link) {
        const known = hosts.join(", ") || "none";
        throw new Error(`${JSON.stringify(host)} is not a configured remote host (${known})`);
      }
      return link.api(parents.peerParent(callerId), signal);
    },
    dispose: () => {
      for (const link of links.values()) {
        link.close();
      }
      shutdown.abort(new Error("pan is shutting down"));
    },
  };
}
