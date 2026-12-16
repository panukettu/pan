import type { WaitEntry } from "../types.ts";
import type { LiveSession } from "./live.ts";

export interface NotifyHost {
  liveOf: (id: string) => LiveSession | undefined;
  isClosing: (id: string) => boolean;
  isWaitedBy: (rootId: string, workerId: string) => boolean;
  disposed: () => boolean;
}

const NOTIFY_BATCH_MS = 50;

/** The worker's whole final reply: the update is its result, as a sub-agent's final message is. */
function formatReply(reply: string) {
  return reply || "(no reply)";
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

function logSendFailure(rootId: string, error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`pan: failed sending worker update to ${rootId}: ${message}\n`);
}

/** Queues settled worker updates per orchestrator, batching bursts and flushing when the orchestrator is idle. */
export class WorkerNotifier {
  private readonly host: NotifyHost;
  private readonly pending = new Map<string, Map<string, WaitEntry>>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly flushing = new Set<LiveSession>();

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

  transfer(fromId: string, toId: string) {
    const batch = this.pending.get(fromId);
    this.drop(fromId);
    if (!batch || batch.size === 0) {
      return;
    }
    for (const entry of batch.values()) {
      this.enqueue(toId, entry);
    }
  }

  dispose() {
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    this.pending.clear();
  }

  private schedule(rootId: string) {
    if (this.timers.has(rootId)) {
      return;
    }
    const orch = readyOrchestrator(rootId, this.host);
    if (!orch || this.flushing.has(orch)) {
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
    const batch = this.pending.get(rootId);
    if (!orch || this.flushing.has(orch) || !batch || batch.size === 0) {
      return;
    }
    await this.deliver(rootId, orch, batch);
  }

  private async deliver(rootId: string, orch: LiveSession, batch: Map<string, WaitEntry>) {
    const sent = new Map(batch);
    this.flushing.add(orch);
    try {
      await orch.send({ text: formatWorkerUpdates([...sent.values()]) });
    } catch (error) {
      this.flushing.delete(orch);
      logSendFailure(rootId, error);
      return;
    }
    this.pruneSent(rootId, batch, sent);
    this.flushing.delete(orch);
    if (this.pending.has(rootId)) {
      this.schedule(rootId);
    }
  }

  private pruneSent(rootId: string, batch: Map<string, WaitEntry>, sent: Map<string, WaitEntry>) {
    for (const [id, entry] of sent) {
      if (batch.get(id) === entry) {
        batch.delete(id);
      }
    }
    if (batch.size === 0 && this.pending.get(rootId) === batch) {
      this.pending.delete(rootId);
    }
  }
}
