import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import nodePath from "node:path";

import type {
  client as AcpClientFactory,
  ClientConnection,
  CreateElicitationRequest,
  CreateElicitationResponse,
  InitializeRequest,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
} from "@agentclientprotocol/sdk";

import { raceTimeout, stopProc } from "../../core/proc.ts";
import { shareSkillsWithAgy } from "../../core/skills.ts";
import { isJson } from "../../shared/config.ts";
import { headlessEnv } from "../../shared/env.ts";
import { errorText } from "../../shared/errors.ts";
import { VERSION } from "../../shared/version.ts";
import { AGY_SUMMARIES, agyMcpDir, pruneStaleAgyMcpDirs, runningConversations } from "./busy.ts";
import { elicitationParams } from "./elicitation.ts";

/** What one ACP session listens to on the shared connection. */
export interface AcpListener {
  update: (notification: SessionNotification) => void;
  permission: (
    request: RequestPermissionRequest,
    signal: AbortSignal,
  ) => Promise<RequestPermissionResponse>;
  elicitation: (
    request: CreateElicitationRequest,
    signal: AbortSignal,
  ) => Promise<CreateElicitationResponse>;
  exit: (error: string) => void;
}

const CANCELLED: RequestPermissionResponse = { outcome: { outcome: "cancelled" } };
const IDLE_MS = 60_000;
const HANDSHAKE_MS = 30_000;

const INITIALIZE: InitializeRequest = {
  protocolVersion: 1,
  clientCapabilities: { elicitation: { form: {} } },
  clientInfo: { name: "pan", version: VERSION },
};

/** The part of a host sessions and history reads use; tests substitute a fake. */
export type AcpHost = Pick<
  AgyHost,
  "agent" | "hold" | "hasListener" | "isListener" | "listen" | "dispose"
> & {
  supportsSystemPromptAppend?: () => boolean;
  supportsHttpMcp?: () => boolean;
  recycleIfIdle?: () => Promise<void>;
};

function shareSkills() {
  try {
    shareSkillsWithAgy();
  } catch (error) {
    process.stderr.write(`pan: agy did not get pan's skills: ${errorText(error)}\n`);
  }
}

function pruneAgyMcp(summaries: string) {
  try {
    pruneStaleAgyMcpDirs(agyMcpDir(summaries), {
      active: runningConversations(summaries).size > 0,
    });
  } catch (error) {
    process.stderr.write(`pan: failed pruning stale agy MCP cache: ${errorText(error)}\n`);
  }
}

function advertisesAppend(antigravity: unknown) {
  const prompt = isJson(antigravity) ? antigravity["systemPrompt"] : null;
  return isJson(prompt) && prompt["append"] === true;
}

/** One `agy acp` process shared by every Antigravity session pan drives; idles out when unused. */
export class AgyHost {
  private connection: Promise<ClientConnection> | null = null;
  private proc: Bun.Subprocess<"pipe", "pipe", "ignore"> | null = null;
  private readonly listeners = new Map<string, AcpListener>();
  private readonly env: Record<string, string>;
  private readonly idleMs: number;
  private readonly summaries: string;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private generation = 0;
  private busy = 0;
  private used = false;
  private closing: Promise<void> | null = null;
  private canAppend = false;
  private httpMcp = false;
  private appDir: string | null = null;

  static forApp(env: Record<string, string>) {
    const host = new AgyHost(env, 0);
    host.appDir = mkdtempSync(nodePath.join(tmpdir(), "pan-agy-"));
    return host;
  }

  constructor(env: Record<string, string>, idleMs = IDLE_MS, summaries = AGY_SUMMARIES) {
    this.env = env;
    this.idleMs = idleMs;
    this.summaries = summaries;
  }

  /** Hold the idle timer off while an RPC sequence runs without a registered listener. */
  hold() {
    this.busy += 1;
    this.clearIdle();
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      this.busy = Math.max(0, this.busy - 1);
      this.touchIdle();
    };
  }

  async agent() {
    this.clearIdle();
    this.connection ??= this.boot(this.generation);
    const pending = this.connection;
    try {
      const connection = await pending;
      this.touchIdle();
      return connection.agent;
    } catch (error) {
      if (this.connection === pending) {
        this.connection = null;
      }
      throw error;
    }
  }

  supportsHttpMcp() {
    return this.httpMcp;
  }

  supportsSystemPromptAppend() {
    return this.canAppend;
  }

  hasListener(sessionId: string) {
    return this.listeners.has(sessionId);
  }

  isListener(sessionId: string, listener: AcpListener) {
    return this.listeners.get(sessionId) === listener;
  }

  /** Recycle a dirty idle `agy acp` process so a new session starts with clean workspace and MCP state. */
  async recycleIfIdle() {
    if (this.used && this.listeners.size === 0 && this.busy === 0 && this.proc) {
      await this.dispose();
      return;
    }
    await this.closing;
  }

  /** The returned unlisten only removes this listener, never one registered later for the id. */
  listen(sessionId: string, listener: AcpListener) {
    this.clearIdle();
    this.used = true;
    this.listeners.set(sessionId, listener);
    return () => {
      if (this.listeners.get(sessionId) === listener) {
        this.listeners.delete(sessionId);
        this.touchIdle();
      }
    };
  }

  async dispose() {
    const proc = this.detachProc();
    if (!proc) {
      this.removeAppDir();
      await this.closing;
      return;
    }
    const finish = this.stopAndClean(proc);
    this.closing = finish;
    try {
      await finish;
    } finally {
      if (this.closing === finish) {
        this.closing = null;
      }
    }
  }

  private detachProc() {
    this.generation += 1;
    this.used = false;
    this.clearIdle();
    const { proc } = this;
    this.connection = null;
    this.proc = null;
    return proc;
  }

  private async stopAndClean(proc: Bun.Subprocess) {
    try {
      await stopProc(proc);
    } finally {
      if (this.appDir) {
        this.removeAppDir();
      } else {
        pruneAgyMcp(this.summaries);
      }
    }
  }

  private removeAppDir() {
    if (this.appDir) {
      rmSync(this.appDir, { recursive: true, force: true });
      this.appDir = null;
    }
  }

  private clearIdle() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private touchIdle() {
    this.clearIdle();
    if (this.idleMs <= 0 || this.listeners.size > 0 || this.busy > 0 || !this.proc) {
      return;
    }
    this.idleTimer = setTimeout(() => {
      if (this.listeners.size === 0 && this.busy === 0) {
        void this.dispose();
      }
    }, this.idleMs);
    this.idleTimer.unref();
  }

  private spawnAcp() {
    const argv = ["agy", "acp"];
    if (this.appDir) {
      argv.push(
        "--process-per-session",
        "--gemini-dir",
        this.appDir,
        "--sandbox",
        "--disable-telemetry",
        "--log-file",
        "/dev/null",
      );
    } else {
      shareSkills();
      pruneAgyMcp(this.summaries);
    }
    return Bun.spawn(argv, {
      cwd: homedir(),
      env: headlessEnv(process.env, this.env),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    });
  }

  private async boot(gen: number) {
    const { client, ndJsonStream } = await import("@agentclientprotocol/sdk");
    await this.closing;
    if (gen !== this.generation) {
      throw new Error("agy host disposed");
    }
    const proc = this.spawnAcp();
    this.proc = proc;
    void this.watchExit(proc);
    const connection = this.app(client).connect(ndJsonStream(writableOf(proc.stdin), proc.stdout));
    await this.initialize(connection, proc, gen);
    return connection;
  }

  private async initialize(connection: ClientConnection, proc: Bun.Subprocess, gen: number) {
    try {
      const { agentCapabilities } = await raceTimeout(
        connection.agent.request("initialize", INITIALIZE),
        HANDSHAKE_MS,
        "agy acp initialize timed out",
      );
      if (gen !== this.generation) {
        throw new Error("agy host disposed");
      }
      this.httpMcp = agentCapabilities?.mcpCapabilities?.http === true;
      this.canAppend = advertisesAppend(agentCapabilities?._meta?.["antigravity"]);
    } catch (error) {
      await stopProc(proc);
      throw error;
    }
  }

  private app(createClient: typeof AcpClientFactory) {
    return createClient({ name: "pan" })
      .onNotification("session/update", (ctx) => {
        this.listeners.get(ctx.params.sessionId)?.update(ctx.params);
      })
      .onRequest("session/request_permission", async (ctx) => {
        const listener = this.listeners.get(ctx.params.sessionId);
        return listener ? listener.permission(ctx.params, ctx.signal) : CANCELLED;
      })
      .onRequest("elicitation/create", elicitationParams, async ({ params, signal }) => {
        if (!params) {
          return { action: "cancel" };
        }
        const listener = this.listeners.get(params.sessionId);
        return listener ? listener.elicitation(params, signal) : { action: "cancel" };
      });
  }

  private async watchExit(proc: Bun.Subprocess) {
    const code = await proc.exited;
    if (this.proc !== proc) {
      return;
    }
    this.clearIdle();
    this.used = false;
    this.connection = null;
    this.proc = null;
    for (const listener of this.listeners.values()) {
      listener.exit(`agy acp exited with ${code}`);
    }
    this.listeners.clear();
    this.removeAppDir();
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
