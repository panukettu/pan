import { splitPeerId } from "../shared/format.ts";
import { waitFor } from "../shared/wait.ts";
import type { PanClient, PeerParents, Peers, PeerWork } from "../types.ts";
import { PeerLink } from "./peer-link.ts";
import { connectRemote, type RemoteOps } from "./remote.ts";

class PeerPool implements Peers, PeerWork {
  readonly hosts: readonly string[];
  private readonly parents: PeerParents;
  private readonly ops: Partial<RemoteOps>;
  private readonly links = new Map<string, PeerLink>();
  private readonly dials = new Map<string, Promise<PeerLink>>();
  private readonly shutdown = new AbortController();

  constructor(hosts: readonly string[], parents: PeerParents, ops: Partial<RemoteOps>) {
    this.hosts = hosts;
    this.parents = parents;
    this.ops = { ...ops, signal: this.shutdown.signal };
  }

  async api(host: string, callerId: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    this.shutdown.signal.throwIfAborted();
    if (!this.hosts.includes(host)) {
      const known = this.hosts.join(", ") || "none";
      throw new Error(`${JSON.stringify(host)} is not a configured remote host (${known})`);
    }
    const parent = this.parents.peerParent(callerId);
    const link = this.links.get(host) ?? (await waitFor(this.dial(host), signal));
    return link.apiFor(parent);
  }

  dispose() {
    for (const link of this.links.values()) {
      link.close();
    }
    this.shutdown.abort(new Error("pan is shutting down"));
  }

  stateOf(ref: string) {
    const peer = splitPeerId(ref, this.hosts);
    return peer ? this.links.get(peer.host)?.stateOf(peer.id) : undefined;
  }

  owes(parentId: string) {
    return [...this.links.values()].some((link) => link.awaits(parentId));
  }

  private async dial(host: string) {
    const dialing = this.dials.get(host) ?? this.connect(host);
    this.dials.set(host, dialing);
    return dialing;
  }

  private async connect(host: string) {
    try {
      const client = await connectRemote(host, this.ops);
      return this.join(host, client);
    } finally {
      this.dials.delete(host);
    }
  }

  private join(host: string, client: PanClient) {
    const link = new PeerLink(host, client, this.parents);
    if (this.shutdown.signal.aborted) {
      link.close();
    }
    this.shutdown.signal.throwIfAborted();
    this.links.set(host, link);
    client.subscribe((event) => {
      link.observe(event);
      if (event.type === "connection" && event.state === "closed") {
        this.links.delete(host);
      }
    });
    return link;
  }
}

/** The pans on `hosts`, for sessions of `parents`. */
export function createPeers(
  hosts: readonly string[],
  parents: PeerParents,
  ops: Partial<RemoteOps> = {},
): Peers {
  const pool = new PeerPool(hosts, parents, ops);
  parents.trackPeers(pool);
  return pool;
}
