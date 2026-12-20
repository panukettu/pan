import { pathToFileURL } from "node:url";

import {
  AhpErrorCodes,
  JsonRpcErrorCodes,
  rootReducer,
  type ActionOrigin,
  type CreateSessionParams,
  type RootAction,
  type RootState,
  type Snapshot,
} from "@microsoft/agent-host-protocol";
import { RpcError } from "@microsoft/agent-host-protocol/client";

import type { OnOpening, Pan } from "../core/pan.ts";
import type { ClientToolBridge, PanEvent, SessionInfo } from "../types.ts";
import { agents, providers, COORDINATOR, HOME } from "./agents.ts";
import { Channels, ROOT } from "./channels.ts";
import { sendPending } from "./dispatch.ts";
import { ActionType as A } from "./enums.ts";
import { Session } from "./session.ts";
import { vscodeWorkspace } from "./vscode-workspace.ts";

function sessionId(event: PanEvent) {
  if ("sessionId" in event) {
    return event.sessionId;
  }
  if (event.type === "session") {
    return event.session.id;
  }
  return event.type === "prompt" ? event.prompt.sessionId : undefined;
}

interface PendingLaunch {
  token?: string;
  session: Session;
  profile: string;
  cwd: string;
  orchestrator: boolean;
}

export class Workspace {
  readonly pan: Pan;
  readonly channels = new Channels();
  readonly ids: Map<string, string>;
  private readonly vscodeStoragePath: string | undefined;
  private readonly unsubscribe: () => void;
  readonly clientTools: ClientToolBridge = {
    list: (token) => this.forToken(token)?.clientTools.list() ?? [],
    call: async (token, name, args, signal) => {
      const session = this.forToken(token);
      if (!session) {
        throw new Error("Unknown VS Code session");
      }
      return session.clientTools.call(name, args, signal);
    },
  };
  private root: RootState = {
    agents: [],
    config: { schema: { type: "object", properties: {} }, values: {} },
  };
  private readonly sessions = new Map<string, Session>();
  private readonly bound = new Map<string, Session>();
  private readonly waiting = new Map<string, PanEvent[]>();
  private readonly pendingLaunches = new Map<Session, PendingLaunch>();
  private readonly disposed = new Set<string>();

  constructor(pan: Pan, vscodeStoragePath?: string) {
    this.pan = pan;
    this.vscodeStoragePath = vscodeStoragePath;
    this.ids = providers(pan.config);
    this.unsubscribe = pan.subscribe((event) => this.onEvent(event));
  }

  dispose() {
    this.unsubscribe();
    for (const session of this.sessions.values()) {
      session.current.cleanup();
    }
    this.sessions.clear();
    this.bound.clear();
    this.pendingLaunches.clear();
  }

  private forToken(token: string) {
    const info = this.pan.tokenInfo(token);
    if (!info) {
      return undefined;
    }
    const { id, provider, nativeId, profile, cwd, orchestrator } = info;
    const known = this.bound.get(id || (nativeId ? `${provider}:${nativeId}` : ""));
    if (known) {
      return known;
    }
    const pending = [...this.pendingLaunches.values()].find(
      (launch) =>
        launch.token === token &&
        launch.profile === profile &&
        launch.cwd === cwd &&
        launch.orchestrator === orchestrator,
    )?.session;
    return pending && this.sessions.get(pending.resource) === pending ? pending : undefined;
  }

  async refresh() {
    const catalog = await this.pan.catalog();
    const next = agents(this.pan.config, this.ids, catalog);
    if (JSON.stringify(next) !== JSON.stringify(this.root.agents)) {
      this.apply({ type: A.RootAgentsChanged, agents: next });
    }
  }

  apply(action: RootAction, origin?: ActionOrigin) {
    this.root = rootReducer(this.root, action);
    this.channels.publish(ROOT, action, origin);
  }

  profile(provider: string) {
    const profile = [...this.ids].find(([, id]) => id === provider)?.[0];
    if (!profile) {
      throw new RpcError(AhpErrorCodes.ProviderNotFound, "Unknown provider");
    }
    return profile;
  }

  private validateProvider(provider: string) {
    if (provider === COORDINATOR && !this.pan.config.bridge) {
      throw new RpcError(AhpErrorCodes.ProviderNotFound, "Panchestrator requires the bridge");
    }
    if (provider !== COORDINATOR) {
      this.profile(provider);
    }
  }

  async create(params: CreateSessionParams) {
    const { channel, provider = COORDINATOR } = params;
    if (!channel?.startsWith("ahp-session:/")) {
      throw new RpcError(JsonRpcErrorCodes.InvalidParams, "Invalid session URI");
    }
    const workingDirectories = params.workingDirectories?.length
      ? params.workingDirectories
      : ((await vscodeWorkspace(this.vscodeStoragePath)) ?? [HOME]);
    if (this.sessions.has(channel)) {
      throw new RpcError(AhpErrorCodes.SessionAlreadyExists, "Session already exists");
    }
    this.validateProvider(provider);
    const session = new Session(this.channels, this.pan.config, { ...params, workingDirectories });
    this.sessions.set(channel, session);
    session.added();
  }

  disconnect(clientId: string) {
    for (const session of this.sessions.values()) {
      if (session.state.activeClients.some((client) => client.clientId === clientId)) {
        session.apply({ type: A.SessionActiveClientRemoved, clientId });
      }
    }
  }

  private existing(info: SessionInfo) {
    const known = this.bound.get(info.id);
    if (known) {
      known.refresh(info);
      return known;
    }
    const channel = `ahp-session:/pan_${Buffer.from(info.id).toString("base64url")}`;
    const provider = info.orchestrator
      ? COORDINATOR
      : (this.ids.get(info.profile) ?? info.provider);
    const params = { channel, provider, workingDirectories: [pathToFileURL(info.cwd).href] };
    const session = new Session(this.channels, this.pan.config, params, info);
    this.sessions.set(channel, session);
    this.bound.set(info.id, session);
    return session;
  }

  async list() {
    const infos = await this.pan.sessions({});
    const items = infos
      .filter((i) => !this.waiting.has(i.id) && !this.disposed.has(i.id))
      .map((info) => this.existing(info).summary());
    for (const session of this.sessions.values()) {
      if (!session.info) {
        items.push(session.summary());
      }
    }
    return { items };
  }

  private find(uri: string) {
    return (
      this.sessions.get(uri) ??
      [...this.sessions.values()].find((s) => s.current.state.resource === uri)
    );
  }

  get(uri: string) {
    const session = this.find(uri);
    if (!session) {
      throw new RpcError(AhpErrorCodes.NotFound, "Unknown session or chat");
    }
    return session;
  }

  async hydrate(session: Session) {
    if (session.info && !session.hydrated) {
      session.hydrate(await this.pan.detail(session.info.id));
    }
  }

  private needsRefresh(uri: string) {
    if (uri === ROOT) {
      return false;
    }
    const session = this.find(uri);
    return !session || session.info?.attached === false;
  }

  async restore(uris: string[]) {
    if (uris.some((uri) => this.needsRefresh(uri))) {
      await this.list();
    }
    return new Set(uris.filter((uri) => uri === ROOT || this.find(uri)));
  }

  async prepareSnapshots(uris: Set<string>) {
    for (const uri of uris) {
      const session = this.find(uri);
      if (
        session &&
        (session.current.state.resource === uri || session.info?.state === "waiting")
      ) {
        await this.hydrate(session);
      }
    }
  }

  snapshot(resource: string): Snapshot {
    const fromSeq = this.channels.seq;
    if (resource === ROOT) {
      return { resource, state: this.root, fromSeq };
    }
    const session = this.get(resource);
    const chat = session.current.state;
    const state = chat.resource === resource ? chat : session.state;
    return { resource, state, fromSeq };
  }

  cancelClientTools(uri: string, turnId: string) {
    const session = this.find(uri);
    const chat = session?.current.state;
    if (session && chat?.resource === uri && chat.activeTurn?.id === turnId) {
      session.clientTools.endTurn();
    }
  }

  isLaunching(uri: string) {
    const session = this.sessions.get(uri);
    return session && this.pendingLaunches.has(session);
  }

  async remove(uri: string) {
    const session = this.get(uri);
    session.clientTools.endTurn();
    if (session.info?.attached) {
      await this.pan.release(session.info.id);
    }
    this.forget(session);
  }

  private forget(session: Session) {
    if (!this.sessions.delete(session.resource)) {
      return;
    }
    session.current.cleanup();
    if (session.info) {
      this.bound.delete(session.info.id);
    }
    this.channels.notify({
      jsonrpc: "2.0",
      method: "root/sessionRemoved",
      params: { channel: ROOT, session: session.resource },
    });
  }

  // A driver can finish its first turn before start returns its native id.
  async bind(pending: PendingLaunch, launch: (onOpening: OnOpening) => Promise<SessionInfo>) {
    const { session } = pending;
    if (this.sessions.get(session.resource) !== session) {
      session.current.cleanup();
      return;
    }
    this.pendingLaunches.set(session, pending);
    try {
      const info = await launch((token, cwd) => {
        pending.token = token;
        pending.cwd = cwd;
      });
      await this.attach(session, info);
    } finally {
      this.pendingLaunches.delete(session);
      this.finishStart();
    }
  }

  private async attach(session: Session, info: SessionInfo) {
    if (this.sessions.get(session.resource) !== session) {
      this.disposed.add(info.id);
      try {
        await this.pan.release(info.id);
      } finally {
        this.waiting.delete(info.id);
        session.current.cleanup();
      }
      return;
    }
    session.info = info;
    this.bound.set(info.id, session);
    this.flush(info.id);
    await this.refresh();
  }

  private finishStart() {
    if (!this.pendingLaunches.size) {
      for (const id of this.waiting.keys()) {
        this.flush(id);
      }
    }
  }

  private flush(id: string) {
    const events = this.waiting.get(id) ?? [];
    this.waiting.delete(id);
    for (const event of events) {
      this.project(id, event);
    }
  }

  private onEvent(event: PanEvent) {
    if (event.type === "models") {
      void this.refresh();
    }
    const id = sessionId(event);
    if (!id) {
      return;
    }
    if (this.pendingLaunches.size && !this.bound.has(id)) {
      const buffer = this.waiting.get(id) ?? [];
      buffer.push(event);
      this.waiting.set(id, buffer);
      return;
    }
    this.project(id, event);
  }

  private discover(info: SessionInfo) {
    if (this.disposed.has(info.id) && !info.attached) {
      return undefined;
    }
    this.disposed.delete(info.id);
    const session = this.existing(info);
    session.added();
    void this.refresh();
    return session;
  }

  private project(id: string, event: PanEvent) {
    let session = this.bound.get(id);
    if (event.type !== "session") {
      session?.project(event);
      return;
    }
    if (event.session.state === "closed") {
      if (session) {
        this.forget(session);
      }
      return;
    }
    session ??= this.discover(event.session);
    if (session) {
      session.project(event);
      sendPending(this, session);
    }
  }
}
