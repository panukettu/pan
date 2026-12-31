import type {
  AvailableCommand,
  ContentBlock,
  CreateElicitationRequest,
  CreateElicitationResponse,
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
import { isJson } from "../../shared/config.ts";
import { shownMessage } from "../../shared/images.ts";
import type {
  DriverPrompt,
  DriverSink,
  Handle,
  Input,
  OpenOptions,
  OptionKind,
  PreparedPrompt,
  PromptOption,
  PromptOutcome as Resolution,
  SessionSettings,
} from "../../types.ts";
import { type Unoffered, unoffered } from "../offer.ts";
import { questionPrompt, requireOption } from "../questions.ts";
import { type Content, fieldAnswer, formFields } from "./elicitation.ts";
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
  answer: (optionId: string, text?: string) => Resolution;
  cancel: () => void;
}

interface Selection<T> {
  outcome: Resolution;
  value: T;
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
  const server = opts.appMcp ?? opts.bridge;
  if (!server) {
    return [];
  }
  const headers = Object.entries(server.headers).map(([name, value]) => ({ name, value }));
  return [{ type: "http", name: opts.appMcp?.name ?? "pan", url: server.url, headers }];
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

function isAppTool(tool: RequestPermissionRequest["toolCall"], server: string) {
  const { name, rawInput } = tool;
  if (name === "call_mcp_tool" || (!name && tool._meta?.["is_mcp_tool_call"] === true)) {
    return isJson(rawInput) && rawInput["ServerName"] === server;
  }
  return name?.startsWith(`mcp_${server}_`);
}

function readOnlyPermission(request: RequestPermissionRequest, opts: OpenOptions) {
  if (opts.appMcp && isAppTool(request.toolCall, opts.appMcp.name)) {
    return selected(pickOption(request, ["allow_once"]));
  }
  return selected(pickOption(request, ["reject_once", "reject_always"]));
}

function pickOption(request: RequestPermissionRequest, kinds: PermissionOption["kind"][]) {
  return request.options.find((o) => kinds.includes(o.kind));
}

function openingOptions({ appSignal }: OpenOptions) {
  appSignal?.throwIfAborted();
  return appSignal ? { cancellationSignal: appSignal, stopWaitingOnCancel: true } : undefined;
}

/** Sets the mode, and the model when one is asked for; returns the config options that leaves. */
async function initialConfig(agent: Agent, sessionId: string, opts: OpenOptions) {
  const modeId = opts.readOnly ? "plan" : MODES[opts.permissions];
  await agent.request("session/set_mode", { sessionId, modeId }, openingOptions(opts));
  const model = opts.model ?? opts.profile.model;
  if (!model) {
    return null;
  }
  const response = await agent.request(
    "session/set_config_option",
    {
      sessionId,
      configId: "model",
      value: model,
    },
    openingOptions(opts),
  );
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
  private readonly queue: (() => PreparedPrompt)[] = [];
  private agentRef: Agent | null = null;
  private options: SessionConfigOption[] = [];
  private opts: OpenOptions | null = null;
  /** Fallback for hosts without system prompt append. */
  private pendingBridgeNote: string | null = null;
  private running = false;
  private closed = false;
  private turnAbort = new AbortController();
  private unlisten: (() => void) | null = null;

  constructor(host: AcpHost, sink: DriverSink) {
    this.host = host;
    this.sink = sink;
    this.timeline = new AcpTimeline(sink, false);
  }

  async open(opts: OpenOptions) {
    this.opts = opts;
    await this.host.recycleIfIdle?.();
    const release = this.host.hold();
    try {
      await this.startSession(opts);
    } catch (error) {
      await this.close();
      throw error;
    } finally {
      release();
    }
  }

  private async startSession(opts: OpenOptions) {
    const agent = await this.host.agent();
    this.agentRef = agent;
    const base = this.sessionRequest(opts);
    const opened = opts.resume
      ? { sessionId: opts.resume }
      : await agent.request("session/new", base, openingOptions(opts));
    this.listen(opened);
    await this.resumeAndConfigure(agent, base, opts);
  }

  private listen(opened: NewSessionResponse) {
    this.nativeId = opened.sessionId;
    this.onConfig(opened.configOptions);
    this.unlisten = this.host.listen(this.nativeId, {
      update: (n) => this.onUpdate(n),
      permission: async (request, signal) => this.onPermission(request, signal),
      elicitation: async (request, signal) =>
        this.opts?.appMcp ? { action: "decline" } : this.onElicitation(request, signal),
      exit: (error) => {
        this.stopTurn();
        this.sink({ type: "exit", error });
      },
    });
  }

  private sessionRequest(opts: OpenOptions): NewSessionRequest {
    if (opts.appMcp && !this.host.supportsHttpMcp?.()) {
      throw new Error("agy does not support HTTP MCP");
    }
    const base = { cwd: opts.cwd, mcpServers: mcpServers(opts) };
    const append = opts.systemPrompt;
    if (append && this.host.supportsSystemPromptAppend?.()) {
      return { ...base, _meta: { antigravity: { systemPrompt: { append } } } };
    }
    this.pendingBridgeNote = append || null;
    return base;
  }

  async send(input: Input) {
    return this.enqueue(input, () => ({ input }));
  }

  async enqueue(input: Input, prepare: () => PreparedPrompt) {
    this.sink({
      type: "item",
      item: textItem("user", shownMessage(input.text, input.images ?? [])),
    });
    this.queue.push(prepare);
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

  private stopTurn() {
    this.queue.length = 0;
    this.turnAbort.abort();
  }

  async interrupt() {
    this.stopTurn();
    await this.agent().notify("session/cancel", { sessionId: this.nativeId });
  }

  /** `full` is agy's auto mode with pan approving remaining permission requests. */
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

  async answer(promptId: string, optionId: string, text?: string) {
    const waiting = this.waiting.get(promptId);
    if (!waiting) {
      throw new Error(`no pending request ${promptId}`);
    }
    const outcome = waiting.answer(optionId, text);
    this.waiting.delete(promptId);
    this.sink({ type: "prompt_resolved", promptId, outcome });
    await Promise.resolve();
  }

  async close() {
    this.closed = true;
    this.stopTurn();
    this.unlisten?.();
    await this.closeSession();
    if (this.opts?.appMcp) {
      await this.host.dispose();
    }
  }

  private async closeSession() {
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
    waiting.cancel();
    this.sink({ type: "prompt_resolved", promptId: id, outcome: "cancelled" });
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
    for (let prepare = this.queue.shift(); prepare; prepare = this.queue.shift()) {
      if (this.turnAbort.signal.aborted) {
        this.turnAbort = new AbortController();
      }
      const prompt = prepare();
      error = await this.runWithContinuations(
        { ...prompt, input: this.withBridgeNote(prompt.input) },
        this.turnAbort.signal,
      );
    }
    this.running = false;
    if (!this.closed) {
      this.sink({ type: "turn", phase: "ended", error });
    }
  }

  private async runWithContinuations(input: PreparedPrompt, signal: AbortSignal) {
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
      current = { input: { text: CONTINUE_PROMPT } };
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

  private async prompt(
    { input, delivered }: PreparedPrompt,
    signal: AbortSignal,
  ): Promise<PromptOutcome> {
    try {
      const prompt = await promptBlocks(input);
      if (signal.aborted) {
        return { error: null, retryable: false };
      }
      const response = await this.agent().request("session/prompt", {
        sessionId: this.nativeId,
        prompt,
      });
      return this.promptOutcome(response.stopReason, signal, delivered);
    } catch (error) {
      if (signal.aborted) {
        return { error: null, retryable: false };
      }
      const message = error instanceof Error ? error.message : String(error);
      this.sink({ type: "item", item: notice(message, "error") });
      return { error: message, retryable: false };
    }
  }

  private promptOutcome(
    stopReason: string,
    signal: AbortSignal,
    delivered?: () => void,
  ): PromptOutcome {
    if (signal.aborted || stopReason === "cancelled") {
      return { error: null, retryable: false };
    }
    delivered?.();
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
      return readOnlyPermission(request, opts);
    }
    if (opts?.permissions === "full") {
      return selected(pickOption(request, ["allow_always", "allow_once"]));
    }
    const prompt = permissionPrompt(request);
    const pending = AbortSignal.any([signal, this.turnAbort.signal]);
    const option = await this.ask(prompt, pending, (optionId) => {
      requireOption(prompt.options, optionId);
      const value = request.options.find((o) => o.optionId === optionId);
      return {
        value,
        outcome: value && OPTION_KINDS[value.kind] === "deny" ? "denied" : "allowed",
      };
    });
    return selected(option?.value);
  }

  private async onElicitation(
    request: CreateElicitationRequest,
    signal: AbortSignal,
  ): Promise<CreateElicitationResponse> {
    const fields = formFields(request);
    if (!fields.length) {
      return { action: "cancel" };
    }
    const pending = AbortSignal.any([signal, this.turnAbort.signal]);
    const requestId = crypto.randomUUID();
    let content: Content = {};
    for (const [index, field] of fields.entries()) {
      const answer = await this.ask(
        questionPrompt(requestId, fields, index),
        pending,
        (optionId, text) => {
          if (optionId === "deny" || optionId === "cancel") {
            return { value: null, outcome: optionId === "deny" ? "denied" : "cancelled" };
          }
          return { value: fieldAnswer(field, optionId, text), outcome: "allowed" };
        },
      );
      if (!answer?.value) {
        return { action: answer?.outcome === "denied" ? "decline" : "cancel" };
      }
      content = { ...content, ...answer.value };
    }
    return { action: "accept", content };
  }

  private async ask<T>(
    prompt: DriverPrompt,
    signal: AbortSignal,
    select: (optionId: string, text?: string) => Selection<T>,
  ): Promise<Selection<T> | null> {
    if (signal.aborted) {
      return null;
    }
    const abort = () => this.cancelPrompt(prompt.id);
    signal.addEventListener("abort", abort, { once: true });
    try {
      return await new Promise<Selection<T> | null>((resolve) => {
        this.waiting.set(prompt.id, {
          answer: (optionId, text) => {
            const selection = select(optionId, text);
            resolve(selection);
            return selection.outcome;
          },
          cancel: () => resolve(null),
        });
        this.sink({ type: "prompt", prompt });
      });
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }
}

function permissionPrompt({
  toolCall: tool,
  options: offered,
}: RequestPermissionRequest): DriverPrompt {
  const options = offered.map((o): PromptOption => ({
    id: o.optionId,
    label: o.name,
    kind: OPTION_KINDS[o.kind],
  }));
  return {
    id: crypto.randomUUID(),
    kind: "permission",
    title: tool.title ?? "tool",
    detail: summarizeInput(tool.rawInput ?? tool.title ?? ""),
    options,
    at: Date.now(),
  };
}

function selected(option: PermissionOption | undefined): RequestPermissionResponse {
  if (!option) {
    return { outcome: { outcome: "cancelled" } };
  }
  return { outcome: { outcome: "selected", optionId: option.optionId } };
}
