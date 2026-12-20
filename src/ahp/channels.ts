import type {
  ActionEnvelope,
  ActionOrigin,
  AhpServerNotification,
  StateAction,
} from "@microsoft/agent-host-protocol";

import type { AhpSocket } from "../types.ts";

export const ROOT = "ahp-root://";
const HISTORY = 2048;
const RECONNECT_LIMIT = 1024;

export function send(socket: AhpSocket, raw: string) {
  if (socket.send(raw) === 0) {
    socket.close(4003, "backpressure");
  }
}

export interface Peer {
  socket: AhpSocket;
  clientId: string;
  /** Null while restoring, before even origin echoes can be delivered. */
  subscriptions: Set<string> | null;
  receive: (raw: string) => void;
}

export class Channels {
  readonly peers = new Map<AhpSocket, Peer>();
  private readonly disconnected = new Set<string>();
  private readonly history: ActionEnvelope[] = [];
  seq = 0;

  private active(clientId: string) {
    return [...this.peers.values()].some((peer) => peer.clientId === clientId);
  }

  connect(peer: Peer, clientId: string, reconnect = false) {
    if (reconnect && !this.disconnected.has(clientId) && !this.active(clientId)) {
      return false;
    }
    this.disconnected.delete(clientId);
    peer.clientId = clientId;
    peer.subscriptions = null;
    return true;
  }

  close(socket: AhpSocket) {
    const clientId = this.peers.get(socket)?.clientId;
    this.peers.delete(socket);
    if (!clientId || this.active(clientId)) {
      return undefined;
    }
    this.disconnected.add(clientId);
    if (this.disconnected.size > RECONNECT_LIMIT) {
      const oldest = this.disconnected.values().next().value;
      if (oldest !== undefined) {
        this.disconnected.delete(oldest);
      }
    }
    return clientId;
  }

  notify(notification: AhpServerNotification) {
    const { channel } = notification.params;
    const origin = notification.method === "action" ? notification.params.origin : undefined;
    const raw = JSON.stringify(notification);
    for (const peer of this.peers.values()) {
      const { subscriptions, clientId } = peer;
      if (subscriptions && (subscriptions.has(channel) || clientId === origin?.clientId)) {
        send(peer.socket, raw);
      }
    }
  }

  publish(channel: string, action: StateAction, origin?: ActionOrigin, rejectionReason?: string) {
    this.seq += 1;
    const params: ActionEnvelope = {
      channel,
      action,
      serverSeq: this.seq,
      origin,
      ...(rejectionReason ? { rejectionReason } : {}),
    };
    this.history.push(params);
    if (this.history.length > HISTORY) {
      this.history.shift();
    }
    this.notify({ jsonrpc: "2.0", method: "action", params });
  }

  replay(seq: number, subscriptions: Set<string>) {
    if (seq < this.seq - this.history.length || seq > this.seq) {
      return undefined;
    }
    return this.history.filter((e) => e.serverSeq > seq && subscriptions.has(e.channel));
  }
}
