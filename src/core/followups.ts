import { errorText } from "../shared/errors.ts";
import type { Followups, Input, Item, NoticeItem, QueuedMessage, QueueUpdate } from "../types.ts";
import { notice } from "./items.ts";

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

/** The whole text and image paths, so the user can send them again. */
export function unsentNotice(messages: QueuedMessage[]) {
  const texts = messages.map(({ text, images = [] }, i) =>
    [`${i + 1}. ${text}`, ...images.map((path) => `image: ${path}`)].join("\n"),
  );
  return notice(
    ["the agent exited before it confirmed these queued messages:", ...texts].join("\n\n"),
    "error",
  );
}

/** Notices go where they happened among a provider's saved items. */
export function withNotices(items: Item[], notices: NoticeItem[]) {
  const all = [...items];
  for (const item of notices) {
    const next = all.findIndex(({ at }) => at > item.at);
    all.splice(next === -1 ? all.length : next, 0, item);
  }
  return all;
}

export class FollowupQueue {
  private readonly host: Host;
  private readonly entries: Entry[] = [];
  private paused: string | null = null;
  private dispatching = false;
  /** left the queue, not yet confirmed by the provider */
  private sending: Entry | null = null;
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

  /** Returns the messages it drops. */
  close() {
    const entries = this.closed || !this.sending ? this.entries : [this.sending, ...this.entries];
    const dropped = entries.map(({ message }) => message);
    this.closed = true;
    if (this.entries.length) {
      this.entries.length = 0;
      this.paused = null;
      this.publish();
    }
    return dropped;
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
    this.sending = queued ?? null;
    try {
      if (queued) {
        this.publish();
      }
      await deliver(input);
    } catch (error) {
      this.failed(queued, error);
    } finally {
      this.dispatching = false;
      this.sending = null;
      this.drain();
    }
  }
}
