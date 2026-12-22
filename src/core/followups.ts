import { errorText } from "../shared/errors.ts";
import type { Followups, Input, QueuedMessage, QueueUpdate } from "../types.ts";

type Deliver = (input: Input) => Promise<void>;

interface Entry {
  message: QueuedMessage;
  deliver: Deliver;
}

interface Host {
  busy: () => boolean;
  canSteer: () => boolean;
  changed: (followups: Followups) => void;
}

function checkContent({ text, images }: Input) {
  if (typeof text !== "string" || (!text.trim() && !images?.length)) {
    throw new Error("empty follow-up");
  }
}

export class FollowupQueue {
  private readonly host: Host;
  private readonly entries: Entry[] = [];
  private paused: string | null = null;
  private dispatching = false;
  private closed = false;

  constructor(host: Host) {
    this.host = host;
  }

  snapshot(): Followups {
    return {
      canSteer: this.host.canSteer(),
      messages: this.entries.map(({ message }) => structuredClone(message)),
      paused: this.paused,
    };
  }

  publish() {
    this.host.changed(this.snapshot());
  }

  async submit(input: Input, deliver: Deliver) {
    this.checkOpen();
    checkContent(input);
    if (this.host.busy() || this.dispatching || this.entries.length) {
      const message = { ...structuredClone(input), id: crypto.randomUUID() };
      this.entries.push({ message, deliver });
      this.publish();
      return;
    }
    await this.dispatch(input, deliver);
  }

  private checkOpen() {
    if (this.closed) {
      throw new Error("session is closing");
    }
  }

  update(req: QueueUpdate) {
    this.checkOpen();
    if (req.action === "resume") {
      this.paused = null;
    } else {
      this.change(req);
    }
    if (!this.entries.length) {
      this.paused = null;
    }
    this.publish();
    this.drain();
  }

  private change(req: Exclude<QueueUpdate, { action: "resume" }>) {
    const index = this.entries.findIndex(({ message }) => message.id === req.messageId);
    const entry = this.entries[index];
    if (!entry) {
      throw new Error("message is no longer queued");
    }
    if (req.action === "edit") {
      const message = { ...entry.message, text: req.text };
      checkContent(message);
      entry.message = message;
    } else if (req.action === "remove") {
      this.entries.splice(index, 1);
    } else if (req.action === "up" || req.action === "down") {
      this.move(index, index + (req.action === "up" ? -1 : 1), entry);
    } else {
      throw new Error("unknown queue action");
    }
  }

  private move(from: number, to: number, entry: Entry) {
    if (this.entries[to]) {
      this.entries.splice(from, 1);
      this.entries.splice(to, 0, entry);
    }
  }

  pause(reason: string) {
    if (this.entries.length && !this.paused) {
      this.paused = reason || "send failed";
      this.publish();
    }
  }

  close() {
    this.closed = true;
    if (this.entries.length) {
      this.entries.length = 0;
      this.paused = null;
      this.publish();
    }
  }

  drain() {
    if (this.closed || this.paused || this.dispatching || this.host.busy()) {
      return;
    }
    const next = this.entries.shift();
    if (next) {
      const { text, images } = next.message;
      void this.dispatch({ text, ...(images ? { images } : {}) }, next.deliver, next);
    }
  }

  private failed(queued: Entry | undefined, error: unknown) {
    const reason = errorText(error);
    if (!queued) {
      this.pause(reason);
      throw error;
    }
    if (!this.closed) {
      this.entries.unshift(queued);
      this.paused = reason || "send failed";
      this.publish();
    }
  }

  private async dispatch(input: Input, deliver: Deliver, queued?: Entry) {
    this.dispatching = true;
    try {
      if (queued) {
        this.publish();
      }
      await deliver(input);
    } catch (error) {
      this.failed(queued, error);
    } finally {
      this.dispatching = false;
      this.drain();
    }
  }
}
