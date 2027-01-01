import { withPlan } from "../shared/agent-output.ts";
import { chainOf, stripBridgeNoteItem, stripBridgePreview } from "../shared/bridge.ts";
import { errorText } from "../shared/errors.ts";
import { contextPercent } from "../shared/format.ts";
import { lastReply as replyFromItems, promptSummary } from "../shared/items.ts";
import { clip } from "../shared/text.ts";
import type {
  AgentOutput,
  AnswerRequest,
  ContextUse,
  DriverEvent,
  Handle,
  Input,
  Item,
  NoticeItem,
  PanEvent,
  PendingPrompt,
  PlanStep,
  PromptOutcome,
  SessionCommand,
  SessionModel,
  SessionInfo,
  SessionState,
} from "../types.ts";
import type { AppBinding } from "./app-mcp.ts";
import { FollowupQueue, unsentNotice } from "./followups.ts";
import { latestMessage, liveStatus, notice } from "./items.ts";
import type { ReplyStyle } from "./reply-style.ts";
import { turnSnapshot } from "./review.ts";

const TITLE_CHARS = 80;
const COMPACT = "compact";

export type Emit = (event: PanEvent) => void;

type MetaEvent = Extract<DriverEvent, { type: "meta" }>;

interface TurnWaiter {
  resolve: (error: string | null) => void;
}

function answerOutcome(prompt: PendingPrompt | undefined, optionId: string): PromptOutcome {
  const option = prompt?.options.find((o) => o.id === optionId);
  if (option?.kind === "deny" || (prompt?.kind === "question" && optionId === "deny")) {
    return "denied";
  }
  return optionId === "cancel" ? "cancelled" : "allowed";
}

/** Sync live status when assistant starts streaming or a reasoning block finishes its first line. */
function shouldSyncDelta(kind: "user" | "assistant" | "reasoning", prev: string, next: string) {
  if (kind === "assistant") {
    return !prev.trim() && Boolean(next.trim());
  }
  return kind === "reasoning" && !prev.includes("\n") && next.includes("\n");
}

/** A session pan holds a process for: its timeline, pending prompts and state. */
export class LiveSession {
  info: SessionInfo;
  readonly app: AppBinding | undefined;
  handle: Handle | null = null;
  readonly followups = new FollowupQueue({
    busy: () => this.isInFlight() || this.prompts.size > 0,
    canSteer: () => this.supportsSteer(),
    changed: (followups) => this.publish({ type: "followups", sessionId: this.info.id, followups }),
  });
  readonly token = crypto.randomUUID();
  /** Queued messages lost with the process; the provider's saved history won't have them. */
  unsent: NoticeItem | null = null;
  /** Whether the parent session gets the result of the work in progress. */
  owesParent = false;
  /** In the turn that compacts the context; its end is no result. */
  compacting = false;
  /** The working tree before the latest turn; null when it could not be recorded. */
  turnStart: Promise<string | null> | null = null;
  /** Threshold (%) of the last compaction, plus the lowest context seen since. */
  private compactedAt: number | null = null;
  private lowestSinceCompact: number | null = null;
  private prevCompaction: { at: number | null; lowest: number | null } | null = null;
  private readonly style: ReplyStyle;
  private manualCompact = false;
  private readonly compactAt: () => number | null;
  private readonly items: Item[] = [];
  private readonly index = new Map<string, number>();
  private readonly prompts = new Map<string, PendingPrompt>();
  private readonly answering = new Map<string, PromptOutcome>();
  private readonly waiters: TurnWaiter[] = [];
  private offered: SessionCommand[] = [];
  private models: SessionModel[] = [];
  private readonly emit: Emit;
  private ready = false;
  private running = false;
  private receivedUser = false;
  private pendingStarts = 0;
  private turnsEnded = 0;
  private initial: boolean;
  private interrupting = false;
  private advertisedCanSteer: boolean | null = null;
  private turnError: string | null = null;
  private onUsage: ((event: Extract<DriverEvent, { type: "usage" }>) => void) | null = null;

  constructor(
    info: SessionInfo,
    emit: Emit,
    compactAt: () => number | null,
    style: ReplyStyle,
    app?: AppBinding,
  ) {
    this.style = style;
    this.compactAt = compactAt;
    this.app = app;
    this.info = info;
    this.initial = !info.nativeId;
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
    this.setState(this.initial ? "starting" : "idle");
    this.advertisedCanSteer = this.supportsSteer();
    this.followups.publish();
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

  /** Final reply: assistant text after the most recent user message or tool call. */
  lastReply() {
    return replyFromItems(this.items);
  }

  /** Local turns pass a chain on without adding to it. */
  chain() {
    const ask = this.items.findLast((i) => i.kind === "user");
    return (ask?.kind === "user" && chainOf([ask.text])) || 0;
  }

  get preparing() {
    return this.initial;
  }

  async start(input: Input, output?: AgentOutput) {
    if (this.interrupting) {
      throw new Error("interrupted before first turn");
    }
    this.initial = false;
    await this.send(input, false, output);
  }

  async send(input: Input, steer = false, output?: AgentOutput) {
    this.app?.checkLive();
    const starting = !steer && !this.running;
    if (starting) {
      this.pendingStarts += 1;
    }
    try {
      await this.dispatch(input, steer, output);
    } catch (error) {
      this.rejectSend(starting, error);
    } finally {
      if (starting) {
        this.finishSend();
      }
    }
  }

  private rejectSend(starting: boolean, error: unknown): never {
    const failure = this.app ? new Error("app MCP provider send failed") : error;
    if (starting && this.pendingStarts === 1 && !this.running) {
      this.followups.pause(errorText(failure));
    }
    throw failure;
  }

  private finishSend() {
    this.pendingStarts -= 1;
    if (!this.isInFlight() && this.handle) {
      this.interrupting = false;
      this.publishInfo();
      this.followups.drain();
    }
  }

  private async dispatch(input: Input, steer: boolean, output?: AgentOutput) {
    const { handle } = this;
    if (!handle) {
      throw new Error("session is not attached");
    }
    if (!output || this.info.ephemeral) {
      return this.sendNow(handle, input, steer);
    }
    const prepare = () => this.style.prepare(this.info.id, input, output);
    const enqueue = handle.enqueue?.bind(handle);
    if (enqueue) {
      return this.startTurn(async () => enqueue(input, prepare));
    }
    return this.style.dispatch(prepare, async (message) => this.sendNow(handle, message, steer));
  }

  private async sendNow(handle: Handle, input: Input, steer: boolean) {
    if (steer && handle.steer) {
      return handle.steer(input);
    }
    return this.startTurn(async () => handle.send(input));
  }

  async runCommand(name: string, args: string) {
    if (name !== COMPACT) {
      const kept = this.turnStart;
      try {
        return await this.handle?.runCommand(name, args);
      } catch (error) {
        this.turnStart = kept;
        throw error;
      }
    }
    this.manualCompact = true;
    try {
      await this.handle?.runCommand(name, args);
    } catch (error) {
      this.manualCompact = false;
      throw error;
    }
  }

  /** Whether a turn that starts now can be reviewed: compacting is none, and asks record none. */
  private startsReviewed() {
    return !this.running && !this.compacting && !this.info.ephemeral;
  }

  private async startTurn(request: () => Promise<void>) {
    const ended = this.turnsEnded;
    const snapshot = this.startsReviewed() ? turnSnapshot(this.info.cwd) : null;
    await request();
    this.turnStart = snapshot ?? this.turnStart;
    // Providers can acknowledge input before turn/start or after turn/end.
    if (this.turnsEnded === ended && this.info.attached) {
      this.running = true;
    }
  }

  private aboveThreshold(at: number) {
    const percent = contextPercent(this.info.context);
    if (percent === null || percent < at) {
      return false;
    }
    return (
      this.compactedAt === null ||
      at < this.compactedAt ||
      (this.lowestSinceCompact !== null && this.lowestSinceCompact < at)
    );
  }

  private compactTarget() {
    const at = this.compactAt();
    const allowed =
      !this.app && !this.info.ephemeral && this.offered.some(({ name }) => name === COMPACT);
    return at !== null && allowed && this.aboveThreshold(at) ? at : null;
  }

  /** Holds the session busy at once, so queued messages and worker updates wait for the compacted context. */
  private async compact(at: number) {
    this.compacting = true;
    this.prevCompaction = { at: this.compactedAt, lowest: this.lowestSinceCompact };
    this.compactedAt = at;
    this.lowestSinceCompact = null;
    // The driver may still be finishing the turn that just ended.
    await Promise.resolve();
    try {
      await this.requestCompaction();
    } catch (error) {
      if (this.compacting) {
        this.endCompaction(errorText(error));
      }
    }
  }

  /** A session that was released or lost its process first ends the compaction as it exits. */
  private async requestCompaction() {
    const { handle } = this;
    if (this.interrupting) {
      this.endCompaction(null);
    } else if (this.compacting && handle && !this.followups.closed) {
      await this.startTurn(async () => handle.runCommand(COMPACT, ""));
    }
  }

  /** Holds a message until the context is compacted; refuses it if that was interrupted or the session closed. */
  async whenCompacted() {
    while (this.compacting) {
      const stopped = await this.nextTurnEnd();
      if (stopped || this.followups.closed) {
        throw new Error(`message not sent: ${stopped ?? "session is closing"}`);
      }
    }
  }

  async answer({ promptId, optionId, text }: AnswerRequest) {
    const prompt = this.prompts.get(promptId);
    this.answering.set(promptId, answerOutcome(prompt, optionId));
    try {
      await this.handle?.answer(promptId, optionId, text);
    } finally {
      this.answering.delete(promptId);
    }
  }

  requestInterrupt() {
    this.interrupting = this.isInFlight();
    this.followups.pause("interrupted");
  }

  private supportsSteer() {
    return Boolean(this.handle?.steer && (this.handle.canSteer?.() ?? true));
  }

  canSteer() {
    return this.running && !this.interrupting && !this.compacting && this.supportsSteer();
  }

  isInFlight() {
    const starting = this.initial || this.pendingStarts > 0;
    return this.info.attached && (starting || this.running || this.compacting);
  }

  /** Works, waits for an answer, or has messages queued: a release would lose something. */
  isBusy() {
    return (
      this.isInFlight() || this.prompts.size > 0 || this.followups.snapshot().messages.length > 0
    );
  }

  lastError() {
    return this.turnError;
  }

  /** One-line summary of the oldest pending prompt, or null when nothing waits. */
  pendingSummary() {
    const first = this.prompts.values().next().value;
    return first ? promptSummary(first) : null;
  }

  async nextTurnEnd() {
    const error = await new Promise<string | null>((resolve) => {
      this.waiters.push({ resolve });
    });
    return error;
  }

  apply(event: DriverEvent) {
    switch (event.type) {
      case "plan": {
        this.onPlan(event.steps);
        break;
      }
      case "item": {
        if (event.compacted && !this.info.ephemeral) {
          this.style.compacted(this.info.id);
        }
        this.onItem(event.item);
        break;
      }
      case "delta": {
        this.appendDelta(event.itemId, event.text);
        break;
      }
      case "prompt": {
        this.onPrompt(event.prompt);
        break;
      }
      default: {
        this.applyLifecycle(event);
      }
    }
  }

  private onPlan(steps: PlanStep[]) {
    const user = withPlan(this.items, steps);
    if (user) {
      this.upsert(user);
      this.publish({ type: "plan", sessionId: this.info.id, itemId: user.id, steps: user.plan });
    }
  }

  private message(raw: Item): Item {
    const item = stripBridgeNoteItem(raw);
    if (item.kind !== "user" || this.info.provider === "agy" || this.index.has(item.id)) {
      return item;
    }
    this.style.accepted();
    const steer = this.receivedUser;
    this.receivedUser = true;
    return steer ? { ...item, steer } : item;
  }

  private onItem(raw: Item) {
    const item = this.message(raw);
    this.upsert(item);
    this.publish({ type: "item", sessionId: this.info.id, item });
    this.syncStatus();
  }

  private onPrompt(raw: Omit<PendingPrompt, "sessionId">) {
    const prompt = { ...raw, sessionId: this.info.id };
    this.prompts.set(prompt.id, prompt);
    this.publish({ type: "prompt", prompt });
    this.setState("waiting");
  }

  private applyLifecycle(event: DriverEvent) {
    if (event.type === "prompt_resolved") {
      this.onResolved(event.promptId, event.outcome);
    }
    if (event.type === "turn") {
      if (event.interrupted) {
        this.requestInterrupt();
      }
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

  private onResolved(promptId: string, outcome = this.answering.get(promptId) ?? "cancelled") {
    if (!this.prompts.delete(promptId)) {
      return;
    }
    const afterPrompt = this.running ? "running" : "idle";
    this.setState(this.prompts.size > 0 ? "waiting" : afterPrompt);
    this.publish({ type: "prompt_resolved", sessionId: this.info.id, promptId, outcome });
    queueMicrotask(() => this.followups.drain());
  }

  private finishTurn(error: string | null, compactError?: string | null) {
    this.receivedUser = false;
    this.turnsEnded += 1;
    this.dropPrompts();
    const reason = this.interrupting ? "interrupted" : error;
    if ((this.manualCompact || this.compacting) && !reason && !compactError) {
      this.style.compacted(this.info.id);
    }
    this.manualCompact = false;
    this.interrupting &&= this.pendingStarts > 0;
    if (reason) {
      this.followups.pause(reason);
    }
    return reason;
  }

  private onTurn(phase: "started" | "ended", error: string | null) {
    if (phase === "started") {
      if (this.startsReviewed() && this.pendingStarts === 0 && !this.manualCompact) {
        this.turnStart = turnSnapshot(this.info.cwd);
      }
      this.running = true;
      this.turnError = null;
      this.publish({ type: "turn", sessionId: this.info.id, phase, error });
      this.setState("running");
    } else if (this.compacting) {
      this.endCompaction(error);
    } else {
      this.endTurn(error);
    }
  }

  private endTurn(error: string | null) {
    const stopped = this.finishTurn(error);
    this.running = false;
    this.turnError = error;
    this.publish({ type: "turn", sessionId: this.info.id, phase: "ended", error });
    const target = stopped ? null : this.compactTarget();
    if (target !== null) {
      void this.compact(target);
    }
    this.settle(error, error);
  }

  /** The turn before it keeps its result: a failure is only noted, and doesn't hold up queued messages. */
  private endCompaction(error: string | null) {
    const interrupted = this.finishTurn(null, error);
    if (interrupted && this.prevCompaction) {
      this.compactedAt = this.prevCompaction.at;
      this.lowestSinceCompact = this.prevCompaction.lowest;
    }
    this.prevCompaction = null;
    if (error && !interrupted) {
      this.onItem(notice(`compacting failed: ${error}`, "error"));
    }
    if (this.running) {
      this.running = false;
      this.publish({ type: "turn", sessionId: this.info.id, phase: "ended", error: null });
    }
    this.compacting = false;
    this.settle(null, interrupted);
  }

  private settle(error: string | null, waiting: string | null) {
    this.setState(error ? "error" : "idle");
    this.flushWaiters(waiting);
    queueMicrotask(() => this.followups.drain());
  }

  private onMeta({ title, model, effort, context, permissions }: MetaEvent) {
    this.info = {
      ...this.info,
      ...(title ? { title: stripBridgePreview(title) } : {}),
      ...(model ? { model } : {}),
      ...(effort === undefined ? {} : { effort }),
      context: context ?? this.contextAfter(model),
      ...(permissions ? { permissions } : {}),
    };
    this.trackContext(context ?? null);
    this.publishInfo();
    this.syncCanSteer();
  }

  /** Codex reports 0 tokens while it compacts, so reports from that turn don't count. */
  private trackContext(context: ContextUse | null) {
    if (this.compacting || this.compactedAt === null) {
      return;
    }
    const percent = contextPercent(context);
    if (percent !== null) {
      this.lowestSinceCompact =
        this.lowestSinceCompact === null ? percent : Math.min(this.lowestSinceCompact, percent);
    }
  }

  private syncCanSteer() {
    const canSteer = this.supportsSteer();
    if (this.ready && canSteer !== this.advertisedCanSteer) {
      this.advertisedCanSteer = canSteer;
      this.followups.publish();
    }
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
    this.reportUnsent();
    this.dropHandle();
    const reason = error ?? "session process exited";
    this.turnError = error ?? this.turnError;
    this.flushWaiters(reason);
    this.endOnExit(this.compacting ? error : reason);
    this.dropPrompts();
    this.info = { ...this.info, attached: false };
    this.setState(error ? "error" : "closed");
  }

  private endOnExit(error: string | null) {
    if (this.running) {
      this.onTurn("ended", error);
    }
    this.compacting = false;
  }

  /** A deliberate release closed the queue already, so it reports nothing. */
  private reportUnsent() {
    const messages = this.followups.close();
    if (messages.length) {
      this.unsent = unsentNotice(messages);
      this.onItem(this.unsent);
    }
  }

  /** An idle or compacting process that exits has nothing left to report. */
  private dropHandle() {
    this.handle = null;
    this.advertisedCanSteer = null;
    this.owesParent &&= this.isInFlight() && !this.compacting;
    this.initial = false;
  }

  private flushWaiters(reason: string | null) {
    for (const waiter of this.waiters.splice(0)) {
      waiter.resolve(reason);
    }
  }

  private dropPrompts() {
    for (const promptId of this.prompts.keys()) {
      this.publish({
        type: "prompt_resolved",
        sessionId: this.info.id,
        promptId,
        outcome: "cancelled",
      });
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
    const nextText = item.text + text;
    this.items[at] = { ...item, text: nextText };
    this.publish({ type: "delta", sessionId: this.info.id, itemId, text });
    if (shouldSyncDelta(item.kind, item.text, nextText)) {
      this.syncStatus();
    }
  }

  private syncStatus() {
    const status = liveStatus(this.items, this.pending(), this.info.state);
    if (status === this.info.status) {
      return;
    }
    this.info = { ...this.info, status };
    this.publishInfo();
  }

  private setState(state: SessionState) {
    const lastMessage = latestMessage(this.items) || this.info.lastMessage;
    const status = liveStatus(this.items, this.pending(), state);
    this.info = { ...this.info, state, lastMessage, status, updatedAt: Date.now() };
    this.publishInfo();
  }

  rename(name: string | null) {
    this.info = { ...this.info, name };
    this.publishInfo();
  }

  setParent(parentId: string | null) {
    this.info = { ...this.info, parentId };
    this.publishInfo();
  }

  setArchived(archived: boolean) {
    this.info = { ...this.info, archived };
    this.publishInfo();
  }

  setAllowedProfiles(allowedProfiles: string[] | null) {
    this.info = { ...this.info, allowedProfiles };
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
