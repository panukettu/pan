import { clip } from "../shared/text.ts";
import type {
  DriverEvent,
  Handle,
  Item,
  PanEvent,
  PendingPrompt,
  SessionCommand,
  SessionModel,
  SessionInfo,
  SessionState,
} from "../types.ts";
import { latestMessage } from "./items.ts";

const TITLE_CHARS = 80;

export type Emit = (event: PanEvent) => void;

type MetaEvent = Extract<DriverEvent, { type: "meta" }>;

interface TurnWaiter {
  resolve: (error: string | null) => void;
}

/** A session pan holds a process for: its timeline, pending prompts and state. */
export class LiveSession {
  info: SessionInfo;
  handle: Handle | null = null;
  readonly token = crypto.randomUUID();
  private readonly items: Item[] = [];
  private readonly index = new Map<string, number>();
  private readonly prompts = new Map<string, PendingPrompt>();
  private readonly waiters: TurnWaiter[] = [];
  private offered: SessionCommand[] = [];
  private models: SessionModel[] = [];
  private readonly emit: Emit;
  private ready = false;
  private running = false;
  private onUsage: ((event: Extract<DriverEvent, { type: "usage" }>) => void) | null = null;

  constructor(info: SessionInfo, emit: Emit) {
    this.info = info;
    this.emit = emit;
  }

  usageHandler(handler: (event: Extract<DriverEvent, { type: "usage" }>) => void) {
    this.onUsage = handler;
  }

  /** Called once the native id is known; from here on events reach subscribers. */
  activate(handle: Handle, seed: Item[]) {
    this.handle = handle;
    this.info = {
      ...this.info,
      nativeId: handle.nativeId,
      id: `${this.info.provider}:${handle.nativeId}`,
    };
    for (const item of seed) {
      this.upsert(item);
    }
    this.ready = true;
    this.setState("idle");
  }

  timeline() {
    return [...this.items];
  }

  pending() {
    return [...this.prompts.values()];
  }

  commands() {
    return this.offered;
  }

  offeredModels() {
    return this.models;
  }

  /** Text the assistant produced after the most recent user message. */
  lastReply() {
    const lastUser = this.items.findLastIndex((i) => i.kind === "user");
    return this.items
      .slice(lastUser + 1)
      .filter((i) => i.kind === "assistant")
      .map((i) => (i.kind === "assistant" ? i.text : ""))
      .join("\n\n")
      .trim();
  }

  async nextTurnEnd() {
    const error = await new Promise<string | null>((resolve) => {
      this.waiters.push({ resolve });
    });
    return error;
  }

  apply(event: DriverEvent) {
    switch (event.type) {
      case "item": {
        this.upsert(event.item);
        this.publish({ type: "item", sessionId: this.info.id, item: event.item });
        break;
      }
      case "delta": {
        this.appendDelta(event.itemId, event.text);
        break;
      }
      case "prompt": {
        const prompt = { ...event.prompt, sessionId: this.info.id };
        this.prompts.set(prompt.id, prompt);
        this.publish({ type: "prompt", prompt });
        this.setState("waiting");
        break;
      }
      default: {
        this.applyLifecycle(event);
      }
    }
  }

  private applyLifecycle(event: DriverEvent) {
    if (event.type === "prompt_resolved") {
      this.onResolved(event.promptId);
    }
    if (event.type === "turn") {
      this.onTurn(event.phase, event.error);
    }
    if (event.type === "meta") {
      this.onMeta(event);
    }
    if (event.type === "exit") {
      this.onExit(event.error);
    }
    this.applyReport(event);
  }

  /** What the session reports beside its own state: usage, the commands and models it offers. */
  private applyReport(event: DriverEvent) {
    if (event.type === "usage") {
      this.onUsage?.(event);
    }
    if (event.type === "commands") {
      this.offered = event.commands;
      this.publish({ type: "commands", sessionId: this.info.id, commands: event.commands });
    }
    if (event.type === "models") {
      this.models = event.models;
      this.publish({ type: "models", sessionId: this.info.id, models: event.models });
    }
  }

  private onResolved(promptId: string) {
    if (!this.prompts.delete(promptId)) {
      return;
    }
    this.publish({ type: "prompt_resolved", sessionId: this.info.id, promptId });
    if (this.prompts.size > 0) {
      return this.setState("waiting");
    }
    return this.setState(this.running ? "running" : "idle");
  }

  private onTurn(phase: "started" | "ended", error: string | null) {
    this.publish({ type: "turn", sessionId: this.info.id, phase, error });
    this.running = phase === "started";
    if (phase === "started") {
      return this.setState("running");
    }
    this.setState(error ? "error" : "idle");
    for (const waiter of this.waiters.splice(0)) {
      waiter.resolve(error);
    }
    return undefined;
  }

  private onMeta({ title, model, effort, context, permissions }: MetaEvent) {
    this.info = {
      ...this.info,
      ...(title ? { title } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      context: context ?? this.contextAfter(model),
      ...(permissions ? { permissions } : {}),
    };
    this.publishInfo();
  }

  /** Another model's window is unknown until the provider reports it. */
  private contextAfter(model: string | undefined) {
    const { context } = this.info;
    const switched = model !== undefined && model !== this.info.model;
    return context && switched ? { ...context, windowTokens: null } : context;
  }

  /** Once per process: a driver may report the exit itself while pan is closing it. */
  private onExit(error: string | null) {
    if (!this.info.attached) {
      return;
    }
    this.handle = null;
    const reason = error ?? "session process exited";
    if (this.running) {
      this.onTurn("ended", reason);
    }
    for (const waiter of this.waiters.splice(0)) {
      waiter.resolve(reason);
    }
    this.dropPrompts();
    this.info = { ...this.info, attached: false };
    this.setState(error ? "error" : "closed");
  }

  private dropPrompts() {
    for (const promptId of this.prompts.keys()) {
      this.publish({ type: "prompt_resolved", sessionId: this.info.id, promptId });
    }
    this.prompts.clear();
  }

  private upsert(item: Item) {
    const at = this.index.get(item.id);
    if (at === undefined) {
      this.index.set(item.id, this.items.length);
      this.items.push(item);
    } else {
      this.items[at] = item;
    }
    const title = this.info.title || (item.kind === "user" ? clip(item.text, TITLE_CHARS) : "");
    this.info = { ...this.info, title, updatedAt: Date.now() };
  }

  private appendDelta(itemId: string, text: string) {
    const at = this.index.get(itemId);
    const item = at === undefined ? undefined : this.items[at];
    if (at === undefined || !item || item.kind === "tool" || item.kind === "notice") {
      return;
    }
    this.items[at] = { ...item, text: item.text + text };
    this.publish({ type: "delta", sessionId: this.info.id, itemId, text });
  }

  private setState(state: SessionState) {
    const lastMessage = latestMessage(this.items) || this.info.lastMessage;
    this.info = { ...this.info, state, lastMessage, updatedAt: Date.now() };
    this.publishInfo();
  }

  rename(name: string | null) {
    this.info = { ...this.info, name };
    this.publishInfo();
  }

  private publishInfo() {
    this.publish({ type: "session", session: this.info });
  }

  private publish(event: PanEvent) {
    if (this.ready) {
      this.emit(event);
    }
  }
}
