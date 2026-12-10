import { homedir } from "node:os";

import {
  type ClientConnection,
  client,
  type InitializeRequest,
  ndJsonStream,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
} from "@agentclientprotocol/sdk";

import { VERSION } from "../../shared/version.ts";

/** What one ACP session listens to on the shared connection. */
export interface AcpListener {
  update: (notification: SessionNotification) => void;
  permission: (
    request: RequestPermissionRequest,
    signal: AbortSignal,
  ) => Promise<RequestPermissionResponse>;
  exit: (error: string) => void;
}

const CANCELLED: RequestPermissionResponse = { outcome: { outcome: "cancelled" } };

const INITIALIZE: InitializeRequest = {
  protocolVersion: 1,
  clientCapabilities: {},
  clientInfo: { name: "pan", version: VERSION },
};

/** The part of a host sessions and history reads use; tests substitute a fake. */
export type AcpHost = Pick<AgyHost, "agent" | "hasListener" | "isListener" | "listen" | "dispose">;

/** One `agy acp` process shared by every Antigravity session pan drives. */
export class AgyHost {
  private connection: Promise<ClientConnection> | null = null;
  private proc: Bun.Subprocess<"pipe", "pipe", "ignore"> | null = null;
  private readonly listeners = new Map<string, AcpListener>();
  private readonly env: Record<string, string>;

  constructor(env: Record<string, string>) {
    this.env = env;
  }

  async agent() {
    this.connection ??= this.boot();
    try {
      const connection = await this.connection;
      return connection.agent;
    } catch (error) {
      this.connection = null;
      throw error;
    }
  }

  hasListener(sessionId: string) {
    return this.listeners.has(sessionId);
  }

  isListener(sessionId: string, listener: AcpListener) {
    return this.listeners.get(sessionId) === listener;
  }

  /** The returned unlisten only removes this listener, never one registered later for the id. */
  listen(sessionId: string, listener: AcpListener) {
    this.listeners.set(sessionId, listener);
    return () => {
      if (this.listeners.get(sessionId) === listener) {
        this.listeners.delete(sessionId);
      }
    };
  }

  async dispose() {
    const { proc } = this;
    this.connection = null;
    this.proc = null;
    proc?.kill();
    await proc?.exited;
  }

  private async boot() {
    const proc = Bun.spawn(["agy", "acp"], {
      cwd: homedir(),
      env: { ...process.env, ...this.env },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    });
    this.proc = proc;
    void this.watchExit(proc);
    const connection = this.app().connect(ndJsonStream(writableOf(proc.stdin), proc.stdout));
    try {
      await connection.agent.request("initialize", INITIALIZE);
    } catch (error) {
      proc.kill();
      await proc.exited;
      throw error;
    }
    return connection;
  }

  private app() {
    return client({ name: "pan" })
      .onNotification("session/update", (ctx) => {
        this.listeners.get(ctx.params.sessionId)?.update(ctx.params);
      })
      .onRequest("session/request_permission", async (ctx) => {
        const listener = this.listeners.get(ctx.params.sessionId);
        return listener ? listener.permission(ctx.params, ctx.signal) : CANCELLED;
      });
  }

  private async watchExit(proc: Bun.Subprocess) {
    const code = await proc.exited;
    if (this.proc !== proc) {
      return;
    }
    this.connection = null;
    this.proc = null;
    for (const listener of this.listeners.values()) {
      listener.exit(`agy acp exited with ${code}`);
    }
    this.listeners.clear();
  }
}

function writableOf(sink: Bun.FileSink) {
  return new WritableStream<Uint8Array>({
    write: (chunk) => {
      void sink.write(chunk);
      void sink.flush();
    },
  });
}
