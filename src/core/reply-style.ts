import { appendBridgeNote } from "../shared/bridge.ts";
import type { AgentOutput, Input, PreparedPrompt } from "../types.ts";
import type { Store } from "./store.ts";

interface Delivery {
  prompt: PreparedPrompt;
  release: () => void;
}

export class ReplyStyle {
  private sending: Delivery | null = null;
  private readonly store: Store;
  private readonly instructions: () => string;
  private context = 0;
  private pending: Promise<void> | null = null;

  constructor(store: Store, instructions: () => string) {
    this.store = store;
    this.instructions = instructions;
  }

  compacted(id: string) {
    this.context += 1;
    if (this.store.compactOutput(id) === "active") {
      this.store.setCompactOutput(id, "stale");
    }
  }

  /** A provider may publish the accepted user item before acknowledging a steer. */
  accepted() {
    this.finish(this.sending, true);
  }

  private finish(delivery: Delivery | null, delivered: boolean) {
    if (!delivery || this.sending !== delivery) {
      return;
    }
    this.sending = null;
    delivery.release();
    if (delivered) {
      delivery.prompt.delivered?.();
    }
  }

  async dispatch(prepare: () => PreparedPrompt, send: (input: Input) => Promise<void>) {
    const previous = this.pending;
    let release: (() => void) | undefined;
    this.pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    if (previous) {
      await previous;
    }
    const delivery = { prompt: prepare(), release: () => release?.() };
    this.sending = delivery;
    try {
      await send(delivery.prompt.input);
      this.finish(delivery, true);
    } finally {
      this.finish(delivery, false);
    }
  }

  prepare(id: string, input: Input, mode: AgentOutput): PreparedPrompt {
    const text = this.instructions();
    const compact = mode === "compact" && Boolean(text);
    const state = this.store.compactOutput(id);
    if (compact ? state === "active" : state === "off") {
      return { input };
    }
    const instruction = compact
      ? `Pan compact reply mode is on until cancelled.\n${text}`
      : "Stop applying Pan's earlier compact reply instruction. Resume your normal response style and level of detail.";
    const { context } = this;
    return {
      input: { ...input, text: appendBridgeNote(input.text, instruction) },
      delivered: () => {
        const active = context === this.context ? "active" : "stale";
        this.store.setCompactOutput(id, compact ? active : "off");
      },
    };
  }
}
