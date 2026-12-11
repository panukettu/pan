import { homedir } from "node:os";

import { type LineProc, spawnLines } from "../../core/proc.ts";
import { clip } from "../../shared/text.ts";
import { VERSION } from "../../shared/version.ts";
import { parseJson, wire } from "../../shared/wire.ts";
import type { ClientRequest } from "./protocol/ClientRequest.ts";
import type { ServerNotification } from "./protocol/ServerNotification.ts";
import type { ServerRequest } from "./protocol/ServerRequest.ts";
import { type ThreadListener, ThreadRouter } from "./router.ts";

export type { ThreadListener } from "./router.ts";
export type Method = ClientRequest["method"];
export type ParamsOf<M extends Method> = Extract<ClientRequest, { method: M }>["params"];

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

interface Incoming {
  id?: number | string;
  method?: string;
  params?: { threadId?: string };
  result?: unknown;
  error?: { message?: string };
}

const INITIALIZE = {
  clientInfo: { name: "pan", title: "pan", version: VERSION },
  capabilities: { experimentalApi: true },
};

/** One `codex app-server` process shared by every codex thread pan drives. */
export class CodexHost {
  private proc: LineProc | null = null;
  private ready: Promise<void> | null = null;
  private seq = 0;
  private readonly pending = new Map<number, Pending>();
  private readonly router = new ThreadRouter();
  private readonly env: Record<string, string>;

  constructor(env: Record<string, string>) {
    this.env = env;
  }

  isRunning() {
    return this.proc !== null;
  }

  async request<T, M extends Method = Method>(method: M, params: ParamsOf<M>): Promise<T> {
    await this.start();
    return this.send<T>(method, params);
  }

  listen(threadId: string, listener: ThreadListener) {
    return this.router.listen(threadId, listener);
  }

  async dispose() {
    const { proc } = this;
    this.proc = null;
    this.ready = null;
    if (!proc) {
      return;
    }
    proc.end();
    proc.proc.kill();
    await proc.proc.exited;
  }

  private async start() {
    this.ready ??= this.boot();
    try {
      await this.ready;
    } catch (error) {
      this.ready = null;
      throw error;
    }
  }

  private async boot() {
    const proc: LineProc = spawnLines({
      argv: ["codex", "app-server"],
      cwd: homedir(),
      env: this.env,
      onLine: (line) => this.onLine(line),
      onExit: (code, stderr) => this.onExit(proc, code, stderr),
    });
    this.proc = proc;
    try {
      await this.send("initialize", INITIALIZE);
    } catch (error) {
      proc.proc.kill();
      await proc.proc.exited;
      throw error;
    }
    proc.write({ method: "initialized" });
  }

  private async send<T>(method: string, params: unknown): Promise<T> {
    const { proc } = this;
    if (!proc) {
      throw new Error("codex app-server is not running");
    }
    this.seq += 1;
    const id = this.seq;
    const result = await new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      proc.write({ id, method, params });
    });
    return wire<T>(result);
  }

  private onLine(line: string) {
    const message = wire<Incoming | null>(parseJson(line));
    if (!message) {
      return;
    }
    if (message.method && message.id !== undefined) {
      this.onServerRequest(message);
      return;
    }
    if (message.method) {
      this.onNotification(message);
      return;
    }
    this.settle(message);
  }

  /**
   * A sub-agent's `serverRequest/resolved` goes to the ancestor that got its request; one about no thread (e.g.
   * `skills/changed`) to every thread.
   */
  private onNotification(message: Incoming) {
    this.router.learn(message);
    const threadId = message.params?.threadId;
    if (!threadId) {
      for (const listener of this.router.all()) {
        listener.notify(wire<ServerNotification>(message));
      }
      return;
    }
    const listener =
      message.method === "serverRequest/resolved"
        ? this.router.owner(threadId)
        : this.router.own(threadId);
    listener?.notify(wire<ServerNotification>(message));
  }

  private settle(message: Incoming) {
    const pending = this.pending.get(Number(message.id));
    if (!pending) {
      return;
    }
    this.pending.delete(Number(message.id));
    if (message.error) {
      pending.reject(new Error(message.error.message ?? "codex request failed"));
    } else {
      pending.resolve(message.result);
    }
  }

  private onServerRequest(message: Incoming) {
    const listener = this.router.owner(message.params?.threadId);
    try {
      if (!listener) {
        throw new Error(`no listener for ${message.method}`);
      }
      listener.request(wire<ServerRequest>(message), (result) => {
        this.proc?.write({ id: message.id, result });
      });
    } catch (error) {
      this.proc?.write({ id: message.id, error: { code: -32_000, message: String(error) } });
    }
  }

  /** A process replaced by a newer one (its boot failed) must not tear down the newer one's state. */
  private onExit(proc: LineProc, code: number | null, stderr: string) {
    if (this.proc && this.proc !== proc) {
      return;
    }
    const error = clip(stderr || `codex app-server exited with ${code}`, 400);
    for (const pending of this.pending.values()) {
      pending.reject(new Error(error));
    }
    this.pending.clear();
    for (const listener of this.router.all()) {
      listener.exit(error);
    }
    this.router.clear();
    this.proc = null;
    this.ready = null;
  }
}
