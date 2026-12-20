import type {
  AvailableCommand,
  ContentBlock,
  McpServer,
  NewSessionRequest,
  NewSessionResponse,
  PermissionOption,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionConfigOption,
  SessionNotification,
} from "@agentclientprotocol/sdk";

import { encodeImage } from "../../core/images.ts";
import { notice, summarizeInput, textItem } from "../../core/items.ts";
import { CLOSE_RPC_TIMEOUT_MS, raceTimeout } from "../../core/proc.ts";
import { appendBridgeNote } from "../../shared/bridge.ts";
import type {
  DriverSink,
  Handle,
  Input,
  OpenOptions,
  OptionKind,
  PromptOption,
  SessionSettings,
} from "../../types.ts";
import { type Unoffered, unoffered } from "../offer.ts";
import { requireOption } from "../questions.ts";
import type { AcpHost } from "./host.ts";
import { AcpTimeline, choices, configEvents } from "./timeline.ts";

const MODES: Record<OpenOptions["permissions"], string> = {
  ask: "default",
  auto: "auto",
  full: "auto",
};

const OPTION_KINDS: Record<PermissionOption["kind"], OptionKind> = {
  allow_once: "allow",
  allow_always: "allow_always",
  reject_once: "deny",
  reject_always: "deny",
};

interface Waiting {
  options: PromptOption[];
  resolve: (response: RequestPermissionResponse) => void;
}

interface PromptOutcome {
  error: string | null;
  retryable: boolean;
}

const MAX_CONTINUATIONS = 2;
const RETRYABLE_ERROR = /^INVALID_ARGUMENT \(code 400\): Request contains an invalid argument\.$/u;
const CONTINUE_PROMPT =
  "[pan] Your last response was cut off by a backend error (INVALID_ARGUMENT). Check what already ran and continue from where you left off without repeating completed actions.";

type Agent = Awaited<ReturnType<AcpHost["agent"]>>;

export function mcpServers(opts: OpenOptions): McpServer[] {
  if (!opts.bridge) {
    return [];
  }
  const headers = Object.entries(opts.bridge.headers).map(([name, value]) => ({ name, value }));
  return [{ type: "http", name: "pan", url: opts.bridge.url, headers }];
}

export async function promptBlocks(input: Input): Promise<ContentBlock[]> {
  const images = await Promise.all((input.images ?? []).map(encodeImage));
  return [
    { type: "text", text: input.text },
    ...images.map((img): ContentBlock => ({
      type: "image",
      data: img.data,
      mimeType: img.mediaType,
    })),
  ];
}

function pickOption(request: RequestPermissionRequest, kinds: PermissionOption["kind"][]) {
  return request.options.find((o) => kinds.includes(o.kind));
}

async function newOrResumed(
  agent: Agent,
  base: NewSessionRequest,
  resume: string | null,
): Promise<NewSessionResponse> {
  if (resume) {
    return { sessionId: resume };
  }
  return agent.request("session/new", base);
}

/** Sets the mode, and the model when one is asked for; returns the config options that leaves. */
async function initialConfig(agent: Agent, sessionId: string, opts: OpenOptions) {
  const modeId = opts.readOnly ? "plan" : MODES[opts.permissions];
  await agent.request("session/set_mode", { sessionId, modeId });
  const model = opts.model ?? opts.profile.model;
  if (!model) {
    return null;
  }
  const response = await agent.request("session/set_config_option", {
    sessionId,
    configId: "model",
    value: model,
  });
  return response.configOptions;
}

/** The ACP config category behind a session's model and effort. */
const CATEGORIES: Record<Unoffered["kind"], string> = { model: "model", effort: "thought_level" };

export class AgySession implements Handle {
  nativeId = "";
  private readonly host: AcpHost;
  private readonly sink: DriverSink;
  private readonly timeline: AcpTimeline;
  private readonly waiting = new Map<string, Waiting>();
  private readonly queue: Input[] = [];
  private agentRef: Agent | null = null;
  private options: SessionConfigOption[] = [];
  private opts: OpenOptions | null = null;
  /** Fallback for hosts without system prompt append. */
  private pendingBridgeNote: string | null = null;
  private running = false;
  private turnAbort: AbortController | null = null;
  private unlisten: (() => void) | null = null;

  constructor(host: AcpHost, sink: DriverSink) {
    this.host = host;
    this.sink = sink;
    this.timeline = new AcpTimeline(sink, false);
  }

  async open(opts: OpenOptions) {
    this.opts = opts;
    const release = this.host.hold();
    try {
      const agent = await this.host.agent();
      this.agentRef = agent;
      const base = this.sessionRequest(opts);
      const opened = await newOrResumed(agent, base, opts.resume);
      this.nativeId = opened.sessionId;
      this.onConfig(opened.configOptions);
      this.unlisten = this.host.listen(this.nativeId, {
        update: (n) => this.onUpdate(n),
        permission: async (request, signal) => this.onPermission(request, signal),
        exit: (error) => {
          this.turnAbort?.abort();
          this.sink({ type: "exit", error });
        },
      });
      await this.setupOpened(base, opts);
    } finally {
      release();
    }
  }

  private sessionRequest(opts: OpenOptions): NewSessionRequest {
    const base = { cwd: opts.cwd, mcpServers: mcpServers(opts) };
    const append = opts.bridge?.instructions;
    if (append && this.host.supportsSystemPromptAppend?.()) {
      return { ...base, _meta: { antigravity: { systemPrompt: { append } } } };
    }
    this.pendingBridgeNote = append || null;
    return base;
  }

  private async setupOpened(base: NewSessionRequest, opts: OpenOptions) {
    try {
      await this.resumeAndConfigure(this.agent(), base, opts);
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  async send(input: Input) {
    this.sink({ type: "item", item: textItem("user", input.text) });
    this.queue.push(input);
    if (!this.running) {
      void this.drain();
    }
    await Promise.resolve();
  }

  private withBridgeNote(input: Input): Input {
    const note = this.pendingBridgeNote;
    if (note === null || input.text.startsWith("/")) {
      return input;
    }
    this.pendingBridgeNote = null;
    return { ...input, text: appendBridgeNote(input.text, note) };
  }

  async interrupt() {
    this.queue.length = 0;
    this.turnAbort?.abort();
    await this.agent().notify("session/cancel", { sessionId: this.nativeId });
    for (const id of this.waiting.keys()) {
      this.cancelPrompt(id);
    }
  }

  /** `full` is agy's auto mode with pan approving what agy still asks. */
  async configure({ model, effort, permissions }: SessionSettings) {
    if (model) {
      await this.setOption("model", model);
    }
    if (effort) {
      await this.setOption("effort", effort);
    }
    if (permissions && this.opts) {
      await this.agent().request("session/set_mode", {
        sessionId: this.nativeId,
        modeId: MODES[permissions],
      });
      this.opts = { ...this.opts, permissions };
      this.sink({ type: "meta", permissions });
    }
  }

  /** ACP slash commands are prompts whose text starts with `/name`. */
  async runCommand(name: string, args: string) {
    await this.send({ text: `/${name} ${args}`.trim() });
  }

  async answer(promptId: string, optionId: string) {
    const waiting = this.waiting.get(promptId);
    if (!waiting) {
      throw new Error(`no pending request ${promptId}`);
    }
    requireOption(waiting.options, optionId);
    this.waiting.delete(promptId);
    waiting.resolve({ outcome: { outcome: "selected", optionId } });
    this.sink({ type: "prompt_resolved", promptId });
    await Promise.resolve();
  }

  async close() {
    this.queue.length = 0;
    this.turnAbort?.abort();
    this.unlisten?.();
    for (const waiting of this.waiting.values()) {
      waiting.resolve({ outcome: { outcome: "cancelled" } });
    }
    this.waiting.clear();
    if (!this.agentRef || !this.nativeId) {
      return;
    }
    await Promise.allSettled([
      raceTimeout(
        this.agentRef.request("session/close", { sessionId: this.nativeId }),
        CLOSE_RPC_TIMEOUT_MS,
      ),
    ]);
  }

  private async resumeAndConfigure(agent: Agent, base: NewSessionRequest, opts: OpenOptions) {
    if (opts.resume) {
      const resumed = await agent.request("session/resume", { ...base, sessionId: opts.resume });
      this.onConfig(resumed.configOptions);
    }
    this.onConfig(await initialConfig(agent, this.nativeId, opts));
  }

  /** Sets the config option behind the model or effort to the value, refusing one it doesn't offer. */
  private async setOption(kind: Unoffered["kind"], value: string) {
    const category = CATEGORIES[kind];
    const option = this.options.find((o) => o.category === category);
    if (!option) {
      throw new Error(`agy offers no ${category} option`);
    }
    const offered = choices(this.options, category).map((c) => c.value);
    if (!offered.includes(value)) {
      throw unoffered({ owner: "agy", kind, value, offered });
    }
    const response = await this.agent().request("session/set_config_option", {
      sessionId: this.nativeId,
      configId: option.id,
      value,
    });
    this.onConfig(response.configOptions);
  }

  private onUpdate({ update }: SessionNotification) {
    if (update.sessionUpdate === "available_commands_update") {
      this.offer(update.availableCommands);
      return;
    }
    this.timeline.apply(update);
  }

  private offer(commands: AvailableCommand[]) {
    const offered = commands.map((c) => ({
      name: c.name,
      description: c.description,
      hint: c.input?.hint ?? "",
    }));
    this.sink({ type: "commands", commands: offered });
  }

  private onConfig(options: SessionConfigOption[] | null | undefined) {
    if (options) {
      this.options = options;
      for (const event of configEvents(options)) {
        this.sink(event);
      }
    }
  }

  private cancelPrompt(id: string) {
    const waiting = this.waiting.get(id);
    if (!waiting) {
      return;
    }
    this.waiting.delete(id);
    waiting.resolve({ outcome: { outcome: "cancelled" } });
    this.sink({ type: "prompt_resolved", promptId: id });
  }

  private agent() {
    if (!this.agentRef) {
      throw new Error("agy session is not open");
    }
    return this.agentRef;
  }

  private async drain() {
    this.running = true;
    this.sink({ type: "turn", phase: "started", error: null });
    let error: string | null = null;
    for (let input = this.queue.shift(); input; input = this.queue.shift()) {
      error = await this.runInput(input);
    }
    this.running = false;
    this.sink({ type: "turn", phase: "ended", error });
  }

  private async runInput(input: Input) {
    const abort = new AbortController();
    this.turnAbort = abort;
    try {
      return await this.runWithContinuations(this.withBridgeNote(input), abort.signal);
    } finally {
      if (this.turnAbort === abort) {
        this.turnAbort = null;
      }
    }
  }

  private async runWithContinuations(input: Input, signal: AbortSignal) {
    let current = input;
    for (let continuations = 0; ; continuations += 1) {
      const outcome = await this.prompt(current, signal);
      this.timeline.reset();
      if (!this.shouldContinue(outcome, continuations, signal)) {
        return outcome.error;
      }
      this.sink({
        type: "item",
        item: notice(`Continuing after backend error (${continuations + 1}/${MAX_CONTINUATIONS})`),
      });
      current = { text: CONTINUE_PROMPT };
    }
  }

  private shouldContinue(outcome: PromptOutcome, continuations: number, signal: AbortSignal) {
    return (
      outcome.retryable &&
      continuations < MAX_CONTINUATIONS &&
      !signal.aborted &&
      this.queue.length === 0
    );
  }

  private async prompt(input: Input, signal: AbortSignal): Promise<PromptOutcome> {
    try {
      const prompt = await promptBlocks(input);
      const response = await this.agent().request("session/prompt", {
        sessionId: this.nativeId,
        prompt,
      });
      return this.promptOutcome(response.stopReason, signal);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.sink({ type: "item", item: notice(message, "error") });
      return { error: message, retryable: false };
    }
  }

  private promptOutcome(stopReason: string, signal: AbortSignal): PromptOutcome {
    if (signal.aborted || stopReason === "cancelled") {
      return { error: null, retryable: false };
    }
    if (stopReason === "refusal") {
      return { error: "refused", retryable: false };
    }
    const agentError = this.timeline.terminalError();
    if (agentError) {
      return { error: agentError, retryable: RETRYABLE_ERROR.test(agentError) };
    }
    return { error: null, retryable: false };
  }

  private async onPermission(
    request: RequestPermissionRequest,
    signal: AbortSignal,
  ): Promise<RequestPermissionResponse> {
    const { opts } = this;
    if (opts?.readOnly) {
      return selected(pickOption(request, ["reject_once", "reject_always"]));
    }
    if (opts?.permissions === "full") {
      return selected(pickOption(request, ["allow_always", "allow_once"]));
    }
    const id = crypto.randomUUID();
    const options = request.options.map((o): PromptOption => ({
      id: o.optionId,
      label: o.name,
      kind: OPTION_KINDS[o.kind],
    }));
    const tool = request.toolCall;
    const detail = summarizeInput(tool.rawInput ?? tool.title ?? "");
    const response = await new Promise<RequestPermissionResponse>((resolve) => {
      this.waiting.set(id, { options, resolve });
      signal.addEventListener("abort", () => this.cancelPrompt(id), { once: true });
      this.sink({
        type: "prompt",
        prompt: {
          id,
          kind: "permission",
          title: tool.title ?? "tool",
          detail,
          options,
          at: Date.now(),
        },
      });
    });
    return response;
  }
}

function selected(option: PermissionOption | undefined): RequestPermissionResponse {
  if (!option) {
    return { outcome: { outcome: "cancelled" } };
  }
  return { outcome: { outcome: "selected", optionId: option.optionId } };
}
