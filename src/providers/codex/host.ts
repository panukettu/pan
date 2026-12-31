import { homedir } from "node:os";

import { type LineProc, spawnLines, stopProc } from "../../core/proc.ts";
import { skillNames, skillsDir } from "../../core/skills.ts";
import { errorText } from "../../shared/errors.ts";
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

const IDLE_MS = 60_000;
const HANDSHAKE_MS = 30_000;

const INITIALIZE = {
  clientInfo: { name: "pan", title: "pan", version: VERSION },
  capabilities: { experimentalApi: true },
};

/** One `codex app-server` process shared by every codex thread pan drives; idles out when unused. */
export class CodexHost {
  private proc: LineProc | null = null;
  private ready: Promise<void> | null = null;
  private seq = 0;
  private readonly pending = new Map<number, Pending>();
  private readonly router = new ThreadRouter();
  private readonly env: Record<string, string>;
  private readonly idleMs: number;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private busy = 0;

  constructor(env: Record<string, string>, idleMs = IDLE_MS) {
    this.env = env;
    this.idleMs = idleMs;
  }

  isRunning() {
    return this.proc !== null;
  }

  async request<T, M extends Method = Method>(
    method: M,
    params: ParamsOf<M>,
    timeoutMs?: number,
  ): Promise<T> {
    this.busy += 1;
    this.clearIdle();
    try {
      await this.start();
      return await this.send<T>(method, params, timeoutMs);
    } finally {
      this.busy = Math.max(0, this.busy - 1);
      this.touchIdle();
    }
  }

  listen(threadId: string, listener: ThreadListener) {
    this.clearIdle();
    const unlisten = this.router.listen(threadId, listener);
    return () => {
      unlisten();
      this.touchIdle();
    };
  }

  async dispose() {
    this.clearIdle();
    const { proc } = this;
    this.proc = null;
    this.ready = null;
    if (!proc) {
      return;
    }
    proc.end();
    await stopProc(proc.proc);
  }

  private clearIdle() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private touchIdle() {
    this.clearIdle();
    if (this.idleMs <= 0 || this.router.size > 0 || this.busy > 0 || !this.proc) {
      return;
    }
    this.idleTimer = setTimeout(() => {
      if (this.router.size === 0 && this.busy === 0) {
        void this.dispose();
      }
    }, this.idleMs);
    this.idleTimer.unref();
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
      await this.send("initialize", INITIALIZE, HANDSHAKE_MS);
    } catch (error) {
      await stopProc(proc.proc);
      throw error;
    }
    proc.write({ method: "initialized" });
    await this.shareSkills();
  }

  private async shareSkills() {
    if (skillNames().length === 0) {
      return;
    }
    try {
      await this.send("skills/extraRoots/set", { extraRoots: [skillsDir()] }, HANDSHAKE_MS);
    } catch (error) {
      process.stderr.write(`pan: codex did not load ${skillsDir()}: ${errorText(error)}\n`);
    }
  }

  private armTimeout(id: number, method: string, timeoutMs: number, reject: (err: Error) => void) {
    return setTimeout(() => {
      if (this.pending.delete(id)) {
        reject(new Error(`${method} timed out`));
      }
    }, timeoutMs);
  }

  private async send<T>(method: string, params: unknown, timeoutMs?: number): Promise<T> {
    const { proc } = this;
    if (!proc) {
      throw new Error("codex app-server is not running");
    }
    this.seq += 1;
    const id = this.seq;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await new Promise((resolve, reject) => {
        this.pending.set(id, { resolve, reject });
        if (timeoutMs !== undefined) {
          timer = this.armTimeout(id, method, timeoutMs, reject);
        }
        proc.write({ id, method, params });
      });
      return wire<T>(result);
    } finally {
      clearTimeout(timer);
    }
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
    this.clearIdle();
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
