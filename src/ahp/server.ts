import {
  AhpErrorCodes,
  JsonRpcErrorCodes,
  PROTOCOL_VERSION,
  type AhpRequest,
  type AhpClientNotification,
  type InitializeParams,
  type InitializeResult,
  type ReconnectParams,
  type ReconnectResult,
  type Snapshot,
} from "@microsoft/agent-host-protocol";
import { RpcError } from "@microsoft/agent-host-protocol/client";

import type { Pan } from "../core/pan.ts";
import { VERSION } from "../shared/version.ts";
import { parseJson, wire } from "../shared/wire.ts";
import type { AhpHandler, AhpSocket } from "../types.ts";
import { HOME, sessionConfig, defaultPermissions, COORDINATOR } from "./agents.ts";
import { send, type Peer } from "./channels.ts";
import { dispatch } from "./dispatch.ts";
import { ActionType as A, ReconnectResultType } from "./enums.ts";
import { resource } from "./fs.ts";
import { Workspace } from "./workspace.ts";

async function subscribe(ws: Workspace, peer: Peer, uri: string) {
  const snapshot = await ws.snapshot(uri);
  peer.subscriptions.add(uri);
  return snapshot;
}

async function trySubscribe(ws: Workspace, peer: Peer, uri: string) {
  try {
    return await subscribe(ws, peer, uri);
  } catch (error) {
    if (error instanceof RpcError && error.code === AhpErrorCodes.NotFound) {
      return undefined;
    }
    throw error;
  }
}

async function restore(ws: Workspace, peer: Peer, uris: string[]) {
  const snapshots: Snapshot[] = [];
  const missing: string[] = [];
  peer.subscriptions.clear();
  for (const uri of uris) {
    const snapshot = await trySubscribe(ws, peer, uri);
    if (snapshot) {
      snapshots.push(snapshot);
    } else {
      missing.push(uri);
    }
  }
  return { snapshots, missing };
}

async function initialize(
  ws: Workspace,
  peer: Peer,
  params: InitializeParams,
): Promise<InitializeResult> {
  if (
    !Array.isArray(params.protocolVersions) ||
    !params.protocolVersions.includes(PROTOCOL_VERSION)
  ) {
    throw new RpcError(AhpErrorCodes.UnsupportedProtocolVersion, "Unsupported protocol version", {
      supportedVersions: [PROTOCOL_VERSION],
    });
  }
  await ws.refresh();
  ws.channels.connect(peer, params.clientId);
  const { snapshots } = await restore(ws, peer, params.initialSubscriptions ?? []);
  return {
    protocolVersion: PROTOCOL_VERSION,
    serverSeq: ws.channels.seq,
    serverInfo: { name: "pan", version: VERSION },
    defaultDirectory: HOME,
    snapshots,
  };
}

async function reconnect(
  ws: Workspace,
  peer: Peer,
  params: ReconnectParams,
): Promise<ReconnectResult> {
  if (!ws.channels.connect(peer, params.clientId, true)) {
    throw new RpcError(AhpErrorCodes.NotFound, "Unknown client");
  }
  const { snapshots, missing } = await restore(ws, peer, params.subscriptions);
  const actions = ws.channels.replay(params.lastSeenServerSeq, peer.subscriptions);
  return actions
    ? { type: ReconnectResultType.Replay, actions, missing }
    : { type: ReconnectResultType.Snapshot, snapshots };
}

function fetchTurns(ws: Workspace, channel: string) {
  const chat = ws.get(channel).current;
  if (chat.state.resource !== channel) {
    throw new RpcError(JsonRpcErrorCodes.InvalidParams, "Expected a chat");
  }
  chat.apply({ type: A.ChatTurnsLoaded, turns: [] });
  return {};
}

function resolveConfig(ws: Workspace, params: AhpRequest<"resolveSessionConfig">["params"]) {
  const { config } = ws.pan;
  const provider = params.provider ?? COORDINATOR;
  return sessionConfig(provider, defaultPermissions(config, provider), params.config);
}

async function sessionRequest(ws: Workspace, request: AhpRequest) {
  switch (request.method) {
    case "listSessions": {
      return ws.list();
    }
    case "resolveSessionConfig": {
      return resolveConfig(ws, request.params);
    }
    case "createSession": {
      await ws.create(request.params);
      return null;
    }
    case "createChat":
    case "moveChat": {
      throw new RpcError(
        JsonRpcErrorCodes.InvalidParams,
        "Pan supports one fixed chat per session",
      );
    }
    case "fetchTurns": {
      return fetchTurns(ws, request.params.channel);
    }
    case "disposeSession": {
      await ws.remove(request.params.channel);
      return null;
    }
    default: {
      return await resource(request);
    }
  }
}

async function request(ws: Workspace, peer: Peer, frame: AhpRequest) {
  switch (frame.method) {
    case "initialize": {
      return await initialize(ws, peer, frame.params);
    }
    case "reconnect": {
      return await reconnect(ws, peer, frame.params);
    }
    case "authenticate": {
      return {};
    }
    case "subscribe": {
      return { snapshot: await subscribe(ws, peer, frame.params.channel) };
    }
    default: {
      return await sessionRequest(ws, frame);
    }
  }
}

async function notification(ws: Workspace, peer: Peer, frame: AhpClientNotification) {
  if (frame.method === "unsubscribe") {
    peer.subscriptions.delete(frame.params.channel);
  } else if (frame.method === "dispatchAction" && peer.clientId && frame.params?.action) {
    await dispatch(ws, peer.clientId, frame.params);
  }
}

function failure(error: unknown) {
  if (error instanceof RpcError) {
    return { code: error.code, message: error.message, data: error.data };
  }
  return {
    code: JsonRpcErrorCodes.InternalError,
    message: error instanceof Error ? error.message : String(error),
  };
}

async function handle(ws: Workspace, peer: Peer, frame: AhpRequest | AhpClientNotification) {
  try {
    if (!("id" in frame)) {
      await notification(ws, peer, frame);
      return;
    }
    const result = await request(ws, peer, frame);
    send(peer.socket, JSON.stringify({ jsonrpc: "2.0", id: frame.id, result }));
  } catch (error) {
    if ("id" in frame) {
      send(peer.socket, JSON.stringify({ jsonrpc: "2.0", id: frame.id, error: failure(error) }));
    }
  }
}

const toolActions = new Set([
  A.ChatToolCallComplete,
  A.ChatToolCallContentChanged,
  A.SessionActiveClientRemoved,
]);

class Connection implements Peer {
  readonly socket: AhpSocket;
  readonly subscriptions = new Set<string>();
  clientId = "";
  private readonly ws: Workspace;
  private readonly queue: (AhpRequest | AhpClientNotification)[] = [];

  constructor(ws: Workspace, socket: AhpSocket) {
    this.ws = ws;
    this.socket = socket;
  }

  receive(raw: string) {
    const frame = wire<AhpRequest | AhpClientNotification | null>(parseJson(raw));
    if (!frame || typeof frame.method !== "string") {
      return;
    }
    if (frame.method === "ping") {
      if ("id" in frame) {
        send(this.socket, JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: null }));
      }
      return;
    }
    if (this.queue.length && this.unblockTurn(frame)) {
      void handle(this.ws, this, frame);
      return;
    }
    if (this.queue.push(frame) === 1) {
      void this.drain();
    }
  }

  private startingTurn() {
    const [current] = this.queue;
    return (
      current?.method === "dispatchAction" && current.params?.action?.type === A.ChatTurnStarted
    );
  }

  // A driver can be waiting for a client tool inside the queued turn start.
  private unblockTurn(frame: AhpRequest | AhpClientNotification) {
    if (frame.method === "disposeSession") {
      return this.ws.isLaunching(frame.params.channel);
    }
    if (!this.startingTurn() || frame.method !== "dispatchAction" || !frame.params?.action) {
      return false;
    }
    const { channel, action } = frame.params;
    if (action.type === A.ChatTurnCancelled) {
      // Keep the interrupt queued until the driver has returned a handle.
      this.ws.cancelClientTools(channel, action.turnId);
    }
    return toolActions.has(action.type);
  }

  private async drain() {
    while (this.queue[0] && this.ws.channels.peers.has(this.socket)) {
      await handle(this.ws, this, this.queue[0]);
      this.queue.shift();
    }
  }
}

interface AhpOptions {
  vscodeStoragePath?: string;
}

export function ahpHandler(pan: Pan, options: AhpOptions = {}): Required<AhpHandler> {
  const ws = new Workspace(pan, options.vscodeStoragePath);
  const { peers } = ws.channels;
  return {
    clientTools: ws.clientTools,
    open(socket) {
      peers.set(socket, new Connection(ws, socket));
    },
    message(socket, raw) {
      peers.get(socket)?.receive(raw);
    },
    close(socket) {
      const clientId = ws.channels.close(socket);
      if (clientId) {
        ws.disconnect(clientId);
      }
    },
    dispose() {
      ws.dispose();
      for (const socket of peers.keys()) {
        socket.close();
      }
      peers.clear();
    },
  };
}
