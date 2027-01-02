import { appendBridgeNote } from "../shared/bridge.ts";
import type { AgentOutput, Input, InstructionsConfig, PreparedPrompt } from "../types.ts";
import type { OutputMode, Store } from "./store.ts";

interface Delivery {
  prompt: PreparedPrompt;
  release: () => void;
}

export type OutputInstructions = Pick<InstructionsConfig, "compact" | "taskList">;

interface ModeRule {
  mode: OutputMode;
  text: (inst: OutputInstructions) => string;
  enable: (text: string) => string;
  disable: string;
}

const MODE_RULES: readonly ModeRule[] = [
  {
    mode: "compact",
    text: (inst) => inst.compact,
    enable: (text) => `Pan compact reply mode is on until cancelled.\n${text}`,
    disable:
      "Stop applying Pan's earlier compact reply instruction. Resume your normal response style and level of detail.",
  },
  {
    mode: "task-list",
    text: (inst) => inst.taskList,
    enable: (text) => `Pan task-list mode is on until cancelled.\n${text}`,
    disable: "Stop applying Pan's earlier task-list instruction.",
  },
];

interface Transition {
  mode: OutputMode;
  enable: boolean;
  note: string;
}

function transitionsFor(
  store: Store,
  id: string,
  mode: AgentOutput,
  inst: OutputInstructions,
): Transition[] {
  const result: Transition[] = [];
  for (const rule of MODE_RULES) {
    const text = rule.text(inst);
    const enable = mode === rule.mode && Boolean(text);
    const state = store.outputState(id, rule.mode);
    if (enable ? state !== "active" : state !== "off") {
      result.push({ mode: rule.mode, enable, note: enable ? rule.enable(text) : rule.disable });
    }
  }
  return result;
}

export class ReplyStyle {
  private sending: Delivery | null = null;
  private readonly store: Store;
  private readonly instructions: () => OutputInstructions;
  private context = 0;
  private pending: Promise<void> | null = null;

  constructor(store: Store, instructions: () => OutputInstructions) {
    this.store = store;
    this.instructions = instructions;
  }

  compacted(id: string) {
    this.context += 1;
    for (const rule of MODE_RULES) {
      if (this.store.outputState(id, rule.mode) === "active") {
        this.store.setOutputState(id, rule.mode, "stale");
      }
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
    const changes = transitionsFor(this.store, id, mode, this.instructions());
    if (!changes.length) {
      return { input };
    }
    const note = changes.map((c) => c.note).join("\n\n");
    const { context } = this;
    return {
      input: { ...input, text: appendBridgeNote(input.text, note) },
      delivered: () => {
        const active = context === this.context ? "active" : "stale";
        for (const change of changes) {
          this.store.setOutputState(id, change.mode, change.enable ? active : "off");
        }
      },
    };
  }
}
