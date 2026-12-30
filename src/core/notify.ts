import type { WaitEntry } from "../types.ts";
import type { LiveSession } from "./live.ts";

export interface NotifyHost {
  delivered: (from: string, to: string) => void;
  liveOf: (id: string) => LiveSession | undefined;
  isClosing: (id: string) => boolean;
  isPaused?: (parentId: string) => boolean;
  isWaitedBy: (parentId: string, workerId: string) => boolean;
  disposed: () => boolean;
}

const NOTIFY_BATCH_MS = 50;
const RELEASE_HINT =
  "[pan] Release sessions you no longer need with release_session; you can still resume them later.";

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

/** A worker that compacts its context has finished its work. */
function currentState(entry: WaitEntry, live: LiveSession | undefined) {
  return live?.compacting ? "idle" : (live?.info.state ?? entry.state);
}

/** Updates as they stand now: a worker may have been sent more work since, and an answered prompt is no news. */
function currentUpdates(entries: WaitEntry[], host: NotifyHost) {
  return entries
    .map((entry) => ({ ...entry, state: currentState(entry, host.liveOf(entry.id)) }))
    .filter((entry) => !entry.prompt || entry.state === "waiting");
}

function isReleasable({ attached, state }: WaitEntry) {
  return attached && (state === "idle" || state === "error");
}

function formatWorkerUpdates(entries: WaitEntry[]) {
  const hint = entries.some(isReleasable) ? [RELEASE_HINT] : [];
  return `[pan] worker update:\n\n${[...entries.map(formatEntry), ...hint].join("\n\n")}`;
}

function parentBlocked(parentId: string, host: NotifyHost) {
  return host.disposed() || host.isClosing(parentId) || Boolean(host.isPaused?.(parentId));
}

function readyParent(parentId: string, host: NotifyHost): LiveSession | null {
  const parent = parentBlocked(parentId, host) ? undefined : host.liveOf(parentId);
  if (!parent || parent.isInFlight()) {
    return null;
  }
  return parent.info.state === "idle" || parent.info.state === "error" ? parent : null;
}

function logSendFailure(parentId: string, error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`pan: failed sending worker update to ${parentId}: ${message}\n`);
}

/** Queues settled worker updates per parent session, batching bursts and flushing when the parent is idle. */
export class WorkerNotifier {
  private readonly host: NotifyHost;
  private readonly pending = new Map<string, Map<string, WaitEntry>>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly flushing = new Set<LiveSession>();

  constructor(host: NotifyHost) {
    this.host = host;
  }

  enqueue(parentId: string, entry: WaitEntry) {
    if (this.host.disposed() || this.host.isClosing(parentId) || !this.host.liveOf(parentId)) {
      return;
    }
    if (this.host.isWaitedBy(parentId, entry.id)) {
      return;
    }
    const batch = this.pending.get(parentId) ?? new Map<string, WaitEntry>();
    batch.set(entry.id, entry);
    this.pending.set(parentId, batch);
    this.schedule(parentId);
  }

  hasPending(parentId: string) {
    return this.pending.has(parentId);
  }

  onParentSettled(parentId: string) {
    if (this.pending.has(parentId)) {
      this.schedule(parentId);
    }
  }

  clearFor(parentId: string, workerIds: string[]) {
    const batch = this.pending.get(parentId);
    if (!batch) {
      return;
    }
    for (const id of workerIds) {
      batch.delete(id);
    }
    if (batch.size === 0) {
      this.drop(parentId);
    }
  }

  drop(parentId: string) {
    const timer = this.timers.get(parentId);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(parentId);
    }
    this.pending.delete(parentId);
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

  private schedule(parentId: string) {
    if (this.timers.has(parentId)) {
      return;
    }
    const parent = readyParent(parentId, this.host);
    if (!parent || this.flushing.has(parent)) {
      return;
    }
    const timer = setTimeout(() => {
      void this.flush(parentId);
    }, NOTIFY_BATCH_MS);
    this.timers.set(parentId, timer);
  }

  private async flush(parentId: string) {
    this.timers.delete(parentId);
    const parent = readyParent(parentId, this.host);
    const batch = this.pending.get(parentId);
    if (!parent || this.flushing.has(parent) || !batch || batch.size === 0) {
      return;
    }
    await this.deliver(parentId, parent, batch);
  }

  private async deliver(parentId: string, parent: LiveSession, batch: Map<string, WaitEntry>) {
    const sent = new Map(batch);
    this.flushing.add(parent);
    try {
      await this.sendCurrent(parent, [...sent.values()]);
    } catch (error) {
      this.flushing.delete(parent);
      logSendFailure(parentId, error);
      return;
    }
    this.pruneSent(parentId, batch, sent);
    this.flushing.delete(parent);
    if (this.pending.has(parentId)) {
      this.schedule(parentId);
    }
  }

  private async sendCurrent(parent: LiveSession, entries: WaitEntry[]) {
    const updates = currentUpdates(entries, this.host);
    if (updates.length > 0) {
      await parent.send({ text: formatWorkerUpdates(updates) });
      for (const update of updates) {
        this.host.delivered(update.id, parent.info.id);
      }
    }
  }

  private pruneSent(parentId: string, batch: Map<string, WaitEntry>, sent: Map<string, WaitEntry>) {
    for (const [id, entry] of sent) {
      if (batch.get(id) === entry) {
        batch.delete(id);
      }
    }
    if (batch.size === 0 && this.pending.get(parentId) === batch) {
      this.pending.delete(parentId);
    }
  }
}
