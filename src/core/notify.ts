import { clip } from "../shared/text.ts";
import type { WaitEntry } from "../types.ts";
import type { LiveSession } from "./live.ts";

export interface NotifyHost {
  liveOf: (id: string) => LiveSession | undefined;
  isClosing: (id: string) => boolean;
  isWaitedBy: (rootId: string, workerId: string) => boolean;
  disposed: () => boolean;
}

const NOTIFY_BATCH_MS = 50;
const REPLY_CLIP_CHARS = 2000;

function formatReply(reply: string) {
  if (!reply) {
    return "(no reply)";
  }
  if (reply.length <= REPLY_CLIP_CHARS) {
    return reply;
  }
  return `${clip(reply, REPLY_CLIP_CHARS)}\n(truncated; use read_session for full transcript)`;
}

function formatEntry(entry: WaitEntry) {
  const head = `## ${entry.id} (${entry.profile}, ${entry.state})`;
  if (entry.prompt) {
    return `${head}\nwaiting on user prompt: ${entry.prompt}`;
  }
  if (entry.error) {
    return `${head}\nerror: ${entry.error}${entry.reply ? `\n\n${formatReply(entry.reply)}` : ""}`;
  }
  return `${head}\n${formatReply(entry.reply)}`;
}

export function formatWorkerUpdates(entries: WaitEntry[]) {
  return `[pan] worker update:\n\n${entries.map(formatEntry).join("\n\n")}`;
}

function readyOrchestrator(rootId: string, host: NotifyHost): LiveSession | null {
  if (host.disposed() || host.isClosing(rootId)) {
    return null;
  }
  const orch = host.liveOf(rootId);
  if (!orch || orch.isInFlight()) {
    return null;
  }
  return orch.info.state === "idle" || orch.info.state === "error" ? orch : null;
}

/** Queues settled worker updates per orchestrator, batching bursts and flushing when the orchestrator is idle. */
export class WorkerNotifier {
  private readonly host: NotifyHost;
  private readonly pending = new Map<string, Map<string, WaitEntry>>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(host: NotifyHost) {
    this.host = host;
  }

  enqueue(rootId: string, entry: WaitEntry) {
    if (this.host.disposed() || this.host.isClosing(rootId) || !this.host.liveOf(rootId)) {
      return;
    }
    if (this.host.isWaitedBy(rootId, entry.id)) {
      return;
    }
    const batch = this.pending.get(rootId) ?? new Map<string, WaitEntry>();
    batch.set(entry.id, entry);
    this.pending.set(rootId, batch);
    this.schedule(rootId);
  }

  onOrchestratorSettled(rootId: string) {
    if (this.pending.has(rootId)) {
      this.schedule(rootId);
    }
  }

  clearFor(rootId: string, workerIds: string[]) {
    const batch = this.pending.get(rootId);
    if (!batch) {
      return;
    }
    for (const id of workerIds) {
      batch.delete(id);
    }
    if (batch.size === 0) {
      this.drop(rootId);
    }
  }

  drop(rootId: string) {
    const timer = this.timers.get(rootId);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(rootId);
    }
    this.pending.delete(rootId);
  }

  dispose() {
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    this.pending.clear();
  }

  private schedule(rootId: string) {
    if (this.timers.has(rootId) || !readyOrchestrator(rootId, this.host)) {
      return;
    }
    const timer = setTimeout(() => {
      void this.flush(rootId);
    }, NOTIFY_BATCH_MS);
    this.timers.set(rootId, timer);
  }

  private async flush(rootId: string) {
    this.timers.delete(rootId);
    const orch = readyOrchestrator(rootId, this.host);
    if (!orch) {
      return;
    }
    const batch = this.pending.get(rootId);
    if (!batch || batch.size === 0) {
      return;
    }
    this.pending.delete(rootId);
    try {
      await orch.send({ text: formatWorkerUpdates([...batch.values()]) });
    } catch {
      // orchestrator closed or detached mid-flush
    }
  }
}
