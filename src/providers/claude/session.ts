import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import nodePath from "node:path";

import type {
  EffortLevel,
  McpServerStatus,
  ModelInfo,
  PermissionResult,
  PermissionUpdate,
  SDKControlRequest,
  SDKControlResponse,
  SDKMessage,
  SlashCommand,
} from "@anthropic-ai/claude-agent-sdk";

import { claudeDir, isIsolated, panHome, profileEnv } from "../../core/config.ts";
import { encodeImage } from "../../core/images.ts";
import { notice, summarizeInput, textItem } from "../../core/items.ts";
import { type LineProc, raceTimeout, spawnLines, stopProc } from "../../core/proc.ts";
import { CLAUDE_PREFIX, claudeSkillArgs, skillNames } from "../../core/skills.ts";
import { isJson } from "../../shared/config.ts";
import { shownMessage } from "../../shared/images.ts";
import { clip, sliceDetached } from "../../shared/text.ts";
import { parseJson, wire } from "../../shared/wire.ts";
import type {
  AppMcp,
  ContextUse,
  DriverPrompt,
  DriverSink,
  Handle,
  Input,
  OpenOptions,
  PromptOption,
  PermissionMode,
  Question,
  SessionModel,
  SessionSettings,
  ToolItem,
  ToolStatus,
} from "../../types.ts";
import { unoffered } from "../offer.ts";
import { answerText, dropRequest, questionPrompt, requireOption } from "../questions.ts";
import {
  claudeTool,
  compactNotice,
  type PromptUsage,
  promptContext,
  resultText,
} from "./transcript.ts";
import { rateLimitReport } from "./usage.ts";

interface CommandLifecycle {
  type: "command_lifecycle";
  command_uuid: string;
  state: string;
}

type ClaudeOut =
  | SDKMessage
  | SDKControlRequest
  | SDKControlResponse
  | CommandLifecycle
  | { type: "control_cancel_request"; request_id: string };

type UserBlock = Exclude<
  Extract<SDKMessage, { type: "user" }>["message"]["content"],
  string
>[number];

type AssistantBlock = Extract<SDKMessage, { type: "assistant" }>["message"]["content"][number];

type PermissionRequest = Extract<SDKControlRequest["request"], { subtype: "can_use_tool" }>;

type SystemMessage = Extract<SDKMessage, { type: "system" }>;

interface AskedQuestion {
  question: string;
  header?: string;
  options?: { label: string }[];
}

interface Waiting {
  requestId: string;
  request: PermissionRequest;
  /** answers so far to an AskUserQuestion request's questions */
  answers: string[];
}

const PERMISSION_FLAGS: Record<OpenOptions["permissions"], string[]> = {
  ask: ["--permission-mode", "manual"],
  auto: ["--permission-mode", "auto"],
  full: ["--dangerously-skip-permissions"],
};

const CONTROL_TIMEOUT_MS = 30_000;
/** The one request pan can do without: left unanswered, the session goes on. */
const OPTIONAL_CONTROL = "get_settings";

/** Control requests pan waits on; the CLI answers each with a `control_response`. */
interface ControlWait {
  resolve: (response: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * What `set_permission_mode` takes per pan mode. Every session pan runs is launched with
 * `--allow-dangerously-skip-permissions`, without which the CLI refuses to switch to bypassPermissions later.
 */
const RUNTIME_MODES: Record<PermissionMode, string> = {
  ask: "default",
  auto: "auto",
  full: "bypassPermissions",
};

const EFFORTS = ["low", "medium", "high", "xhigh", "max"] satisfies EffortLevel[];

function isEffort(value: string): value is EffortLevel {
  return EFFORTS.some((e) => e === value);
}

function sessionModel(model: ModelInfo): SessionModel {
  return {
    name: model.value,
    label: model.displayName,
    id: model.resolvedModel ?? model.value,
    efforts: model.supportedEffortLevels ?? [],
  };
}

const READ_ONLY_FLAGS = ["--permission-mode", "dontAsk", "--tools", "Read,Grep,Glob"];
const DEFAULT_MCP_TOOL_TIMEOUT = "3600000";
const EOF_GRACE_MS = 1500;

function findModel(name: string | null, models: SessionModel[]) {
  return name ? models.find((m) => m.name === name || m.id === name) : undefined;
}

function checkEffort(effort: string, model: SessionModel | undefined) {
  if (model && model.efforts.length > 0) {
    if (!model.efforts.includes(effort)) {
      throw unoffered({
        owner: model.name,
        kind: "effort",
        value: effort,
        offered: model.efforts,
      });
    }
    return;
  }
  if (!isEffort(effort)) {
    throw unoffered({ owner: "claude", kind: "effort", value: effort, offered: EFFORTS });
  }
}

function claudeEnv(opts: OpenOptions) {
  const env = profileEnv(opts.profile);
  if (
    (opts.bridge || opts.appMcp) &&
    !env["MCP_TOOL_TIMEOUT"] &&
    !process.env["MCP_TOOL_TIMEOUT"]
  ) {
    env["MCP_TOOL_TIMEOUT"] = DEFAULT_MCP_TOOL_TIMEOUT;
  }
  return env;
}

function permissionArgs(opts: OpenOptions) {
  if (opts.appMcp) {
    return [
      ...READ_ONLY_FLAGS,
      "--strict-mcp-config",
      "--await-initialize",
      "--allowedTools",
      `mcp__${opts.appMcp.name}__*`,
    ];
  }
  return opts.readOnly
    ? READ_ONLY_FLAGS
    : [...PERMISSION_FLAGS[opts.permissions], "--allow-dangerously-skip-permissions"];
}

function enabledPluginIds(dir: string) {
  const file = nodePath.join(dir, "settings.json");
  if (!existsSync(file)) {
    return [];
  }
  const parsed = parseJson(readFileSync(file, "utf8"));
  const enabled = isJson(parsed) ? parsed["enabledPlugins"] : null;
  if (!isJson(enabled)) {
    return [];
  }
  return Object.entries(enabled)
    .filter(([, active]) => active === true)
    .map(([id]) => id);
}

function matchingPluginIds(enabled: string[], name: string) {
  if (name.includes("@")) {
    return [name];
  }
  return enabled.filter((id) => id === name || id.startsWith(`${name}@`));
}

function disabledWorkerPlugins(opts: OpenOptions) {
  const skip = opts.profile.skipWorkerPlugins;
  if (opts.appMcp || (!opts.worker && !opts.ephemeral) || !skip) {
    return {};
  }
  const enabled = enabledPluginIds(claudeDir(opts.profile));
  const ids = skip === true ? enabled : skip.flatMap((name) => matchingPluginIds(enabled, name));
  return Object.fromEntries(ids.map((id) => [id, false] as const));
}

function workerPluginArgs(opts: OpenOptions) {
  const disabled = disabledWorkerPlugins(opts);
  return Object.keys(disabled).length > 0
    ? ["--settings", JSON.stringify({ enabledPlugins: disabled })]
    : [];
}

function profileArgs(opts: OpenOptions) {
  return opts.appMcp
    ? []
    : [...claudeSkillArgs(), ...workerPluginArgs(opts), ...(opts.profile.args ?? [])];
}

export function claudeArgs(opts: OpenOptions, nativeId: string, mcpConfigPath?: string | null) {
  const args = [
    "claude",
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--permission-prompt-tool",
    "stdio",
    ...permissionArgs(opts),
    ...(opts.resume ? ["--resume", opts.resume] : ["--session-id", nativeId]),
  ];
  const model = opts.model ?? opts.profile.model;
  if (model) {
    args.push("--model", model);
  }
  if (opts.ephemeral) {
    args.push("--no-session-persistence");
  }
  if (mcpConfigPath) {
    args.push("--mcp-config", mcpConfigPath);
  }
  if (opts.systemPrompt) {
    args.push("--append-system-prompt", opts.systemPrompt);
  }
  return [...args, ...profileArgs(opts)];
}

function bridgeConfig(bridge: NonNullable<OpenOptions["bridge"]>) {
  return { mcpServers: { pan: { type: "http", url: bridge.url, headers: bridge.headers } } };
}

function writeBridgeConfig(bridge: NonNullable<OpenOptions["bridge"]>, nativeId: string) {
  const dir = nodePath.join(panHome(), "mcp");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = nodePath.join(dir, `${process.pid}-${nativeId}-${crypto.randomUUID()}.json`);
  writeFileSync(file, JSON.stringify(bridgeConfig(bridge)), { mode: 0o600 });
  return file;
}

export async function userContent(input: Input) {
  const images = await Promise.all((input.images ?? []).map(encodeImage));
  return [
    { type: "text", text: input.text },
    ...images.map((img) => ({
      type: "image",
      source: { type: "base64", media_type: img.mediaType, data: img.data },
    })),
  ];
}

export class ClaudeSession implements Handle {
  readonly nativeId: string;
  private readonly profileId: string;
  private readonly isolated: boolean;
  private readonly sink: DriverSink;
  private readonly proc: LineProc;
  private mcpConfigPath: string | null;
  private readonly tools = new Map<string, ToolItem>();
  private readonly streamed = new Map<string, string[]>();
  private readonly waiting = new Map<string, Waiting>();
  private readonly controls = new Map<string, ControlWait>();
  private messageId = "";
  /** the model of the main thread's last reply, which keys its window in a result's `modelUsage` */
  private replyModel = "";
  private currentModel: string | null = null;
  private context: ContextUse | null = null;
  private blockIds = new Map<number, string>();
  private requestSeq = 0;
  private interrupts = 0;
  private steerable = false;
  private activeTurn = false;
  private cliInTurn = false;
  private turnSeq = 0;
  private readonly pendingCommands = new Set<string>();
  private deferredError: string | null = null;
  /** set once the process ends or is closed: no control request gets an answer after it */
  private exited = false;
  /** pan ends the process itself, so its exit code is no failure */
  private closing = false;
  /** counts model and effort changes, so a settings read started before one doesn't undo it */
  private effortEpoch = 0;
  /** what the CLI's `initialize` reply offers; none when it never replied */
  private readonly models: Promise<SessionModel[]>;
  private readonly appName: string | undefined;
  /** pan's skills that go by their bare name here: no command of the CLI's own has it */
  private readonly skills = new Set(skillNames());

  constructor(opts: OpenOptions, sink: DriverSink) {
    this.nativeId = opts.resume ?? crypto.randomUUID();
    this.profileId = opts.profile.id;
    this.isolated = isIsolated(opts.profile);
    this.currentModel = opts.model ?? opts.profile.model ?? null;
    this.sink = sink;
    this.mcpConfigPath = opts.bridge ? writeBridgeConfig(opts.bridge, this.nativeId) : null;
    try {
      this.proc = spawnLines({
        argv: claudeArgs(opts, this.nativeId, this.mcpConfigPath),
        cwd: opts.cwd,
        env: claudeEnv(opts),
        onLine: (line) => this.onLine(line),
        onExit: (code, stderr) => this.onExit(code, stderr),
      });
    } catch (error) {
      this.removeMcpConfig();
      throw error;
    }
    this.appName = opts.appMcp?.name;
    this.models = this.initialize(opts.appMcp);
  }

  canSteer() {
    return this.steerable;
  }

  async send(input: Input) {
    const content = await this.prepareContent(input);
    const uuid = crypto.randomUUID();
    this.activeTurn = true;
    this.pendingCommands.add(uuid);
    this.proc.write({
      type: "user",
      uuid,
      message: { role: "user", content },
      parent_tool_use_id: null,
    });
    this.sink({
      type: "item",
      item: textItem("user", shownMessage(input.text, input.images ?? [])),
    });
    this.sink({ type: "turn", phase: "started", error: null });
  }

  async steer(input: Input) {
    if (!this.steerable) {
      throw new Error("claude CLI does not support steering");
    }
    const { turnSeq } = this;
    const content = await this.prepareContent(input);
    if (!this.activeTurn || turnSeq !== this.turnSeq) {
      throw new Error("the turn ended before steering");
    }
    const uuid = crypto.randomUUID();
    this.pendingCommands.add(uuid);
    this.proc.write({
      type: "user",
      uuid,
      priority: "next",
      message: { role: "user", content },
      parent_tool_use_id: null,
    });
    this.sink({
      type: "item",
      item: textItem("user", shownMessage(input.text, input.images ?? [])),
    });
  }

  private async prepareContent(input: Input) {
    const { interrupts } = this;
    const content = await userContent({ ...input, text: this.expandSkill(input.text) });
    if (interrupts !== this.interrupts) {
      throw new Error("interrupted");
    }
    if (this.exited) {
      throw new Error("claude exited");
    }
    return content;
  }

  async interrupt() {
    this.interrupts += 1;
    this.control({
      subtype: "interrupt",
      ...(this.steerable ? { cancel_queued: true } : {}),
    });
    await Promise.resolve();
  }

  async configure(settings: SessionSettings) {
    await this.refuseUnoffered(settings);
    if (settings.permissions) {
      await this.request({
        subtype: "set_permission_mode",
        mode: RUNTIME_MODES[settings.permissions],
      });
      this.sink({ type: "meta", permissions: settings.permissions });
    }
    await this.applyModelAndEffort(settings);
  }

  private async applyModelAndEffort({ model, effort }: SessionSettings) {
    if (model || effort) {
      this.effortEpoch += 1;
    }
    if (model) {
      const response = await this.request({ subtype: "set_model", model });
      const resolved = typeof response["model"] === "string" ? response["model"] : model;
      this.currentModel = resolved;
      this.sink({ type: "meta", model: resolved });
    }
    if (model && !effort) {
      await this.reportEffort();
    }
    if (effort) {
      await this.request({ subtype: "apply_flag_settings", settings: { effortLevel: effort } });
      this.sink({ type: "meta", effort });
    }
  }

  /** The CLI expands `/name args` itself, as it does typed in its own terminal. */
  async runCommand(name: string, args: string) {
    await this.send({ text: `/${name} ${args}`.trim() });
  }

  async answer(promptId: string, optionId: string, text?: string) {
    const waiting = this.waiting.get(promptId);
    if (!waiting) {
      throw new Error(`no pending request ${promptId}`);
    }
    const questions = questionsOf(waiting.request);
    if (questions.length > 0 && optionId !== "deny") {
      const answer = answerText(questions[waiting.answers.length], optionId, text);
      this.answerQuestion(waiting, questions, answer);
    } else {
      this.respond(waiting.requestId, decide(waiting.request, optionId, text));
    }
    this.waiting.delete(promptId);
    this.sink({ type: "prompt_resolved", promptId });
    await Promise.resolve();
  }

  async close() {
    this.exited = true;
    this.closing = true;
    this.proc.end();
    try {
      await raceTimeout(this.proc.proc.exited, EOF_GRACE_MS);
    } catch {
      await stopProc(this.proc.proc);
    } finally {
      this.removeMcpConfig();
    }
  }

  private removeMcpConfig() {
    if (!this.mcpConfigPath) {
      return;
    }
    const file = this.mcpConfigPath;
    this.mcpConfigPath = null;
    rmSync(file, { force: true });
  }

  /** Asks the next question, or replies with every answer once the last one is in. */
  private answerQuestion(waiting: Waiting, questions: Question[], answer: string) {
    const answers = [...waiting.answers, answer];
    if (answers.length < questions.length) {
      this.ask({ ...waiting, answers });
      return;
    }
    const byQuestion = Object.fromEntries(questions.map((q, i) => [q.question, answers[i]]));
    const input = { ...waiting.request.input, answers: byQuestion };
    this.respond(waiting.requestId, { behavior: "allow", updatedInput: input });
  }

  private ask(waiting: Waiting) {
    const prompt = promptFor(waiting);
    this.waiting.set(prompt.id, waiting);
    this.sink({ type: "prompt", prompt });
  }

  private respond(requestId: string, response: PermissionResult) {
    this.proc.write({
      type: "control_response",
      response: { subtype: "success", request_id: requestId, response },
    });
  }

  async checkApp() {
    try {
      await this.models;
      await this.waitForTools();
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  private async waitForTools() {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const response = await this.request({ subtype: "mcp_status" });
      const servers = wire<McpServerStatus[]>(response["mcpServers"]);
      const server = servers.find((entry) => entry.name === this.appName);
      if (server?.status === "connected" && server.tools?.length) {
        return;
      }
      if (server?.status !== "pending") {
        break;
      }
      await Bun.sleep(100);
    }
    throw new Error("claude app MCP connection failed");
  }

  private async launch(app?: AppMcp) {
    const servers = app
      ? { mcpServers: { [app.name]: { type: "http", url: app.url, headers: app.headers } } }
      : {};
    const response = await this.request({ subtype: "initialize", ...servers });
    if (app && response["mcp_servers_applied"] !== true) {
      throw new Error("claude did not apply app MCP configuration");
    }
    return response;
  }

  private async initialize(app?: AppMcp) {
    try {
      const response = await this.launch(app);
      this.offer(wire<SlashCommand[]>(response["commands"] ?? []));
      const models = wire<ModelInfo[]>(response["models"] ?? []).map((m) => sessionModel(m));
      this.sink({ type: "models", models });
      void this.reportEffort();
      return models;
    } catch (error) {
      if (app) {
        throw error;
      }
      // the exit event carries the failure
      return [];
    }
  }

  /** The effort the next turn runs at, as the CLI applied it; its init frame names it only under Remote Control. */
  private async reportEffort() {
    const epoch = this.effortEpoch;
    try {
      const response = await this.request({ subtype: OPTIONAL_CONTROL });
      const effort = wire<{ effort?: unknown } | undefined>(response["applied"])?.effort;
      const current = epoch === this.effortEpoch && !this.exited;
      if (current && (typeof effort === "string" || effort === null)) {
        this.sink({ type: "meta", effort });
      }
    } catch {
      // a CLI without get_settings, one that didn't answer it, or one that exited
    }
  }

  /** The CLI takes models and efforts it doesn't offer, so pan refuses those before asking it. */
  private async refuseUnoffered({ model, effort }: SessionSettings) {
    if (!model && !effort) {
      return;
    }
    const models = await this.models;
    const matched = this.checkModel(model, models);
    if (effort) {
      checkEffort(effort, model ? matched : findModel(this.currentModel, models));
    }
  }

  private checkModel(model: string | undefined, models: SessionModel[]) {
    if (!model || this.isolated || models.length === 0) {
      return undefined;
    }
    const matched = findModel(model, models);
    if (!matched) {
      const offered = models.map((m) => m.name);
      throw unoffered({ owner: "claude", kind: "model", value: model, offered });
    }
    return matched;
  }

  /** `/name` of one of pan's skills as the CLI knows it. */
  private expandSkill(text: string) {
    const name = /^\/(?<name>\S+)/u.exec(text)?.groups?.["name"];
    return name && !this.appName && this.skills.has(name)
      ? `/${CLAUDE_PREFIX}${text.slice(1)}`
      : text;
  }

  private commandName(name: string) {
    const bare = name.startsWith(CLAUDE_PREFIX) ? name.slice(CLAUDE_PREFIX.length) : "";
    return this.skills.has(bare) ? bare : name;
  }

  private offer(commands: SlashCommand[]) {
    for (const { name } of commands) {
      this.skills.delete(name);
    }
    const offered = commands.map((c) => ({
      name: this.commandName(c.name),
      description: c.description,
      hint: c.argumentHint,
    }));
    this.sink({ type: "commands", commands: offered });
  }

  private control(request: Record<string, unknown>) {
    this.requestSeq += 1;
    const id = `p3-${this.requestSeq}`;
    this.proc.write({ type: "control_request", request_id: id, request });
    return id;
  }

  private async request(request: Record<string, unknown>) {
    if (this.exited) {
      throw new Error("claude exited");
    }
    const id = this.control(request);
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.controls.delete(id);
        if (request["subtype"] !== OPTIONAL_CONTROL) {
          this.exited = true;
          this.proc.proc.kill();
        }
        reject(new Error("claude control request timed out"));
      }, CONTROL_TIMEOUT_MS);
      this.controls.set(id, { resolve, reject, timer });
    });
  }

  private settle({ response }: SDKControlResponse) {
    const wait = this.controls.get(response.request_id);
    if (!wait) {
      return;
    }
    clearTimeout(wait.timer);
    this.controls.delete(response.request_id);
    if (response.subtype === "error") {
      wait.reject(new Error(response.error));
    } else {
      wait.resolve(response.response ?? {});
    }
  }

  private onExit(code: number | null, stderr: string) {
    this.exited = true;
    this.activeTurn = false;
    this.cliInTurn = false;
    this.pendingCommands.clear();
    this.deferredError = null;
    this.removeMcpConfig();
    const error = code && !this.closing ? clip(stderr || `claude exited with ${code}`, 400) : null;
    for (const wait of this.controls.values()) {
      clearTimeout(wait.timer);
      wait.reject(new Error(error ?? "claude exited"));
    }
    this.controls.clear();
    this.sink({ type: "exit", error });
  }

  private onLine(line: string) {
    const message = wire<ClaudeOut | null>(parseJson(line));
    if (!message) {
      return undefined;
    }
    if (message.type === "stream_event") {
      return this.onStream(message);
    }
    if (message.type === "assistant") {
      return this.onAssistant(message);
    }
    if (message.type === "user") {
      return this.onUser(message);
    }
    if (message.type === "result") {
      return this.onResult(message);
    }
    return this.onOther(message);
  }

  private onOther(message: ClaudeOut) {
    switch (message.type) {
      case "control_request": {
        return this.onControl(message);
      }
      case "control_cancel_request": {
        return this.cancel(message.request_id);
      }
      case "control_response": {
        return this.settle(message);
      }
      case "rate_limit_event": {
        return this.sink({
          type: "usage",
          usage: rateLimitReport(message.rate_limit_info, this.profileId),
        });
      }
      case "command_lifecycle": {
        return this.onLifecycle(message);
      }
      case "system": {
        return this.onSystem(message);
      }
      default: {
        return undefined;
      }
    }
  }

  private onSystem(message: SystemMessage) {
    if (message.subtype === "init") {
      this.currentModel = message.model;
      const caps = message.capabilities ?? [];
      this.steerable =
        caps.includes("interrupt_cancel_queued_v1") && caps.includes("msg_lifecycle_v1");
      const effort = message.effort ? { effort: message.effort } : {};
      return this.sink({ type: "meta", model: message.model, ...effort });
    }
    if (message.subtype === "commands_changed") {
      return this.offer(message.commands);
    }
    if (message.subtype === "compact_boundary") {
      const { trigger, pre_tokens: preTokens } = message.compact_metadata;
      return this.sink({
        type: "item",
        item: compactNotice({ trigger, preTokens }),
        compacted: true,
      });
    }
    return undefined;
  }

  private onStream(message: Extract<SDKMessage, { type: "stream_event" }>) {
    if (message.parent_tool_use_id) {
      return;
    }
    const { event } = message;
    if (event.type === "message_start") {
      this.messageId = event.message.id;
      this.blockIds = new Map();
    }
    if (event.type === "content_block_start") {
      this.startBlock(event.index, event.content_block.type);
    }
    if (event.type === "content_block_delta") {
      this.blockDelta(event.index, event.delta);
    }
  }

  private startBlock(index: number, type: string) {
    if (type !== "text" && type !== "thinking") {
      return;
    }
    const id = `${this.messageId}:${index}`;
    this.blockIds.set(index, id);
    const queue = this.streamed.get(`${this.messageId}:${type}`) ?? [];
    this.streamed.set(`${this.messageId}:${type}`, [...queue, id]);
    this.sink({
      type: "item",
      item: textItem(type === "text" ? "assistant" : "reasoning", "", id),
    });
  }

  private blockDelta(index: number, delta: { type: string; text?: string; thinking?: string }) {
    const id = this.blockIds.get(index);
    const text = delta.text ?? delta.thinking;
    if (!id || !text) {
      return;
    }
    this.sink({ type: "delta", itemId: id, text });
  }

  private takeStreamed(messageId: string, type: string) {
    const key = `${messageId}:${type}`;
    const queue = this.streamed.get(key);
    const id = queue?.shift();
    if (queue && queue.length === 0) {
      this.streamed.delete(key);
    }
    return id ?? crypto.randomUUID();
  }

  private onAssistant(message: Extract<SDKMessage, { type: "assistant" }>) {
    if (message.parent_tool_use_id) {
      return;
    }
    const msg = message.message;
    this.onReplyUsage(msg.model, msg.usage);
    for (const block of msg.content) {
      this.replyBlock(msg.id, block);
    }
  }

  private replyBlock(messageId: string, block: AssistantBlock) {
    if (block.type === "text") {
      const id = this.takeStreamed(messageId, "text");
      this.sink({ type: "item", item: textItem("assistant", block.text, id) });
    }
    if (block.type === "thinking") {
      const id = this.takeStreamed(messageId, "thinking");
      this.sink({ type: "item", item: textItem("reasoning", block.thinking, id) });
    }
    if (block.type === "tool_use") {
      this.startTool(block.id, block.name, block.input);
    }
  }

  /**
   * Main-thread replies only: a sub-agent's requests fill its own context, not the session's. A `<synthetic>` reply
   * is the CLI's own text and made no request.
   */
  private onReplyUsage(model: string, usage: PromptUsage) {
    if (model.startsWith("<")) {
      return;
    }
    this.replyModel = model;
    const { windowTokens = null, costUsd } = this.context ?? {};
    this.setContext({
      ...promptContext(usage, windowTokens),
      ...(costUsd !== undefined && { costUsd }),
    });
  }

  private setContext(context: ContextUse) {
    this.context = context;
    this.sink({ type: "meta", context });
  }

  private startTool(id: string, name: string, input: unknown) {
    const item = claudeTool(id, name, input);
    this.tools.set(id, item);
    this.sink({ type: "item", item });
  }

  private onUser(message: Extract<SDKMessage, { type: "user" }>) {
    const { content } = message.message;
    if (message.parent_tool_use_id || typeof content === "string") {
      return;
    }
    for (const block of content) {
      this.finishTool(block, content.length === 1 ? message.tool_use_result : undefined);
    }
  }

  private finishTool(block: UserBlock, result: unknown) {
    if (block.type !== "tool_result") {
      return;
    }
    const tool = this.tools.get(block.tool_use_id);
    if (!tool) {
      return;
    }
    this.tools.delete(tool.id);
    const status: ToolStatus = block.is_error ? "failed" : "done";
    const output = sliceDetached(resultText(block.content), 4000);
    const exit = tool.name === "Bash" ? bashExit(result, block.is_error) : {};
    this.sink({ type: "item", item: { ...tool, status, output, ...exit } });
  }

  private onLifecycle({ command_uuid: uuid, state }: CommandLifecycle) {
    if (!this.activeTurn) {
      return;
    }
    if (state === "started") {
      this.pendingCommands.delete(uuid);
      this.cliInTurn = true;
      this.deferredError = null;
      return;
    }
    if (
      (state === "cancelled" || state === "completed") &&
      this.pendingCommands.delete(uuid) &&
      this.pendingCommands.size === 0 &&
      !this.cliInTurn
    ) {
      this.finishTurn(this.deferredError);
    }
  }

  private onResult(message: Extract<SDKMessage, { type: "result" }>) {
    this.streamed.clear();
    this.blockIds.clear();
    this.cliInTurn = false;
    const error = message.subtype === "success" && !message.is_error ? null : resultError(message);
    if (error) {
      this.sink({ type: "item", item: notice(error, "error") });
    }
    if (this.context) {
      this.setContext(this.resultContext(this.context, message));
    }
    if (this.steerable && this.pendingCommands.size > 0) {
      this.deferredError = error;
      return;
    }
    this.finishTurn(error);
  }

  private finishTurn(error: string | null) {
    this.pendingCommands.clear();
    this.deferredError = null;
    this.activeTurn = false;
    this.cliInTurn = false;
    this.turnSeq += 1;
    this.sink({ type: "turn", phase: "ended", error });
    void this.reportEffort();
  }

  /** A result names the reply model's window (0 when unknown) and the session's total cost so far. */
  private resultContext(context: ContextUse, message: Extract<SDKMessage, { type: "result" }>) {
    const windowTokens = message.modelUsage[this.replyModel]?.contextWindow;
    return {
      ...context,
      windowTokens: windowTokens && windowTokens > 0 ? windowTokens : context.windowTokens,
      ...(typeof message.total_cost_usd === "number" && { costUsd: message.total_cost_usd }),
    };
  }

  private onControl(message: SDKControlRequest) {
    const { request } = message;
    if (request.subtype !== "can_use_tool") {
      this.proc.write({
        type: "control_response",
        response: {
          subtype: "error",
          request_id: message.request_id,
          error: `pan does not handle ${request.subtype}`,
        },
      });
      return;
    }
    if (this.appName) {
      const allowed = request.tool_name.startsWith(`mcp__${this.appName}__`);
      this.respond(message.request_id, decide(request, allowed ? "allow" : "deny"));
      return;
    }
    this.ask({ requestId: message.request_id, request, answers: [] });
  }

  private cancel(requestId: string) {
    const promptId = dropRequest(this.waiting, requestId);
    if (promptId) {
      this.sink({ type: "prompt_resolved", promptId });
    }
  }
}

function uncertainBashResult(key: string) {
  return (
    key.startsWith("background") ||
    key === "timedOutAfterMs" ||
    key === "hiddenRunFailure" ||
    key === "returnCodeInterpretation"
  );
}

function bashFailure(result: string) {
  const code = /^Error: Exit code (?<code>[1-9]\d*)(?=\s|$)/u.exec(result)?.groups?.["code"];
  const exitCode = Number(code);
  return Number.isSafeInteger(exitCode) ? { exitCode } : {};
}

function completedBash(result: unknown) {
  return (
    isJson(result) &&
    result["interrupted"] === false &&
    typeof result["stdout"] === "string" &&
    typeof result["stderr"] === "string" &&
    !Object.keys(result).some(uncertainBashResult)
  );
}

function bashExit(result: unknown, isError: boolean | undefined) {
  if (isError === true && typeof result === "string") {
    return bashFailure(result);
  }
  return isError === false && completedBash(result) ? { exitCode: 0 } : {};
}

function resultError(message: Extract<SDKMessage, { type: "result" }>) {
  if ("errors" in message && message.errors.length > 0) {
    return message.errors.join("; ");
  }
  if ("result" in message && message.result) {
    return clip(message.result, 400);
  }
  return message.subtype;
}

function questionsOf(request: PermissionRequest): Question[] {
  const { questions } = request.input;
  if (request.tool_name !== "AskUserQuestion" || !Array.isArray(questions)) {
    return [];
  }
  return wire<AskedQuestion[]>(questions).map((q) => ({
    question: q.question,
    header: q.header ?? "",
    options: (q.options ?? []).map((o) => o.label),
  }));
}

function promptFor({ requestId, request, answers }: Waiting): DriverPrompt {
  const questions = questionsOf(request);
  if (questions.length > 0) {
    return questionPrompt(requestId, questions, answers.length);
  }
  const detail = [summarizeInput(request.input), request.decision_reason ?? ""].filter(Boolean);
  return {
    id: requestId,
    kind: "permission",
    title: request.tool_name,
    detail: detail.join("\n"),
    options: permissionOptions(request),
    at: Date.now(),
  };
}

function permissionOptions(request: PermissionRequest) {
  const options: PromptOption[] = [{ id: "allow", label: "Allow", kind: "allow" }];
  if (request.permission_suggestions?.length) {
    options.push({ id: "always", label: "Always allow", kind: "allow_always" });
  }
  options.push({ id: "deny", label: "Deny", kind: "deny" });
  return options;
}

function decide(request: PermissionRequest, optionId: string, text?: string): PermissionResult {
  requireOption(permissionOptions(request), optionId);
  if (optionId === "deny") {
    return { behavior: "deny", message: text ?? "Denied by the user." };
  }
  const updatedPermissions: PermissionUpdate[] =
    optionId === "always" ? (request.permission_suggestions ?? []) : [];
  return { behavior: "allow", updatedInput: request.input, updatedPermissions };
}
