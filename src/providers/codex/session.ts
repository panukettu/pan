import { notice, textItem } from "../../core/items.ts";
import { CLOSE_RPC_TIMEOUT_MS, raceTimeout } from "../../core/proc.ts";
import { isJson } from "../../shared/config.ts";
import { clip } from "../../shared/text.ts";
import type {
  AppMcp,
  DriverPrompt,
  DriverSink,
  Handle,
  Input,
  OpenOptions,
  PermissionMode,
  PromptOption,
  Question,
  SessionCommand,
  SessionModel,
  SessionSettings,
} from "../../types.ts";
import { unoffered } from "../offer.ts";
import { planSteps } from "../plan.ts";
import { answerText, dropRequest, questionPrompt, requireOption } from "../questions.ts";
import type { CodexHost } from "./host.ts";
import { mapItem, proposedPlan } from "./items.ts";
import type { ServerNotification } from "./protocol/ServerNotification.ts";
import type { ServerRequest } from "./protocol/ServerRequest.ts";
import type { AskForApproval } from "./protocol/v2/AskForApproval.ts";
import type { AsyncUserInputQuestion } from "./protocol/v2/AsyncUserInputQuestion.ts";
import type { ConfigReadResponse } from "./protocol/v2/ConfigReadResponse.ts";
import type { ListMcpServerStatusResponse } from "./protocol/v2/ListMcpServerStatusResponse.ts";
import type { McpServerStatus } from "./protocol/v2/McpServerStatus.ts";
import type { Model } from "./protocol/v2/Model.ts";
import type { ModelListResponse } from "./protocol/v2/ModelListResponse.ts";
import type { SandboxMode } from "./protocol/v2/SandboxMode.ts";
import type { SandboxPolicy } from "./protocol/v2/SandboxPolicy.ts";
import type { SkillMetadata } from "./protocol/v2/SkillMetadata.ts";
import type { SkillsListResponse } from "./protocol/v2/SkillsListResponse.ts";
import type { ThreadCompactStartResponse } from "./protocol/v2/ThreadCompactStartResponse.ts";
import type { ThreadItem } from "./protocol/v2/ThreadItem.ts";
import type { ThreadStartResponse } from "./protocol/v2/ThreadStartResponse.ts";
import type { ThreadTokenUsage } from "./protocol/v2/ThreadTokenUsage.ts";
import type { ToolRequestUserInputAnswer } from "./protocol/v2/ToolRequestUserInputAnswer.ts";
import type { ToolRequestUserInputQuestion } from "./protocol/v2/ToolRequestUserInputQuestion.ts";
import type { ToolRequestUserInputResponse } from "./protocol/v2/ToolRequestUserInputResponse.ts";
import type { Turn } from "./protocol/v2/Turn.ts";
import type { TurnStartParams } from "./protocol/v2/TurnStartParams.ts";
import type { TurnStartResponse } from "./protocol/v2/TurnStartResponse.ts";
import type { UserInput } from "./protocol/v2/UserInput.ts";

interface Policy {
  approvalPolicy: AskForApproval;
  sandbox: SandboxMode;
}

const POLICIES: Record<OpenOptions["permissions"], Policy> = {
  ask: { approvalPolicy: "untrusted", sandbox: "workspace-write" },
  auto: { approvalPolicy: "on-request", sandbox: "workspace-write" },
  full: { approvalPolicy: "never", sandbox: "danger-full-access" },
};

/** What `turn/start` carries for each mode, the thread's start policy from then on. */
const TURN_POLICIES: Record<
  PermissionMode,
  Pick<TurnStartParams, "approvalPolicy" | "sandboxPolicy">
> = {
  ask: { approvalPolicy: "untrusted", sandboxPolicy: workspaceWrite() },
  auto: { approvalPolicy: "on-request", sandboxPolicy: workspaceWrite() },
  full: { approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" } },
};

function workspaceWrite(): SandboxPolicy {
  return {
    type: "workspaceWrite",
    writableRoots: [],
    networkAccess: false,
    excludeTmpdirEnvVar: false,
    excludeSlashTmp: false,
  };
}

/** what a turn overrides from then on: codex keeps them as the thread's defaults */
type TurnOverrides = Pick<TurnStartParams, "model" | "effort" | "approvalPolicy" | "sandboxPolicy">;

const COMPACT: SessionCommand = {
  name: "compact",
  description: "Compact the conversation",
  hint: "",
};

const BRIDGE_TIMEOUT_SEC = 3600;

const READ_ONLY: Policy = { approvalPolicy: "never", sandbox: "read-only" };

const APPROVAL_OPTIONS: PromptOption[] = [
  { id: "accept", label: "Allow", kind: "allow" },
  { id: "acceptForSession", label: "Allow for session", kind: "allow_always" },
  { id: "decline", label: "Deny", kind: "deny" },
];

/** Requests to run, change or reach something; codex asks them under the policy its turn started with. */
const APPROVALS = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/permissions/requestApproval",
]);

interface PendingRequest {
  kind: "request";
  requestId: string;
  request: ServerRequest;
  answers: string[];
  respond: (result: unknown) => void;
}

interface PendingAsyncQuestion {
  kind: "async_question";
  requestId: string;
  questions: Question[];
  answers: string[];
}

type Waiting = PendingRequest | PendingAsyncQuestion;

function mcpConfig(opts: OpenOptions): Record<string, unknown> {
  const server = opts.appMcp ?? opts.bridge;
  if (!server) {
    return {};
  }
  const prefix = `mcp_servers.${opts.appMcp?.name ?? "pan"}`;
  const config: Record<string, unknown> = {
    [`${prefix}.url`]: server.url,
    [`${prefix}.http_headers`]: server.headers,
    [`${prefix}.tool_timeout_sec`]: BRIDGE_TIMEOUT_SEC,
  };
  if (opts.appMcp) {
    config[`${prefix}.required`] = true;
    config[`${prefix}.default_tools_approval_mode`] = "approve";
  }
  return config;
}

async function isolateMcp(host: CodexHost, cwd: string, app: AppMcp) {
  const { config } = await host.request<ConfigReadResponse>(
    "config/read",
    { cwd, includeLayers: false },
    15_000,
  );
  const servers = config["mcp_servers"] ?? {};
  if (!isJson(servers) || Object.hasOwn(servers, app.name)) {
    throw new Error("cannot isolate app MCP configuration");
  }
  const overrides: Record<string, boolean> = {
    "features.apps": false,
    "features.plugins": false,
    "features.skill_mcp_dependency_install": false,
  };
  for (const name of Object.keys(servers)) {
    if (!name || name.includes(".")) {
      throw new Error("cannot override inherited MCP server");
    }
    overrides[`mcp_servers.${name}.enabled`] = false;
  }
  return overrides;
}

function connectedApp(server: McpServerStatus | undefined, app: AppMcp) {
  return (
    server?.name === app.name &&
    !server.pluginId &&
    server.httpOrigin === new URL(app.url).origin &&
    server.runtimeStatus === "connected" &&
    !server.toolsError &&
    Object.keys(server.tools).length > 0
  );
}

function exposed(server: McpServerStatus) {
  return server.runtimeStatus !== "disabled" || Object.keys(server.tools).length > 0;
}

function threadParams(opts: OpenOptions) {
  return {
    cwd: opts.cwd,
    model: opts.model ?? opts.profile.model ?? null,
    ...(opts.readOnly ? READ_ONLY : POLICIES[opts.permissions]),
    config: mcpConfig(opts),
    ...(opts.systemPrompt ? { developerInstructions: opts.systemPrompt } : {}),
  };
}

async function listModels(host: CodexHost) {
  const models: Model[] = [];
  let cursor: string | null = null;
  do {
    const page: ModelListResponse = await host.request("model/list", {
      includeHidden: true,
      cursor,
    });
    models.push(...page.data);
    cursor = page.nextCursor;
  } while (cursor);
  return models;
}

function sessionModel(model: Model): SessionModel {
  const efforts = model.supportedReasoningEfforts.map((e) => e.reasoningEffort);
  return { name: model.model, label: model.displayName, id: model.model, efforts };
}

/** The catalog entry for the model, refusing a model or an effort it doesn't list; a refusal names the shown ones. */
function checkedModel(models: Model[], model: string, effort: string | undefined) {
  const found = models.find((m) => m.model === model || m.id === model);
  if (!found) {
    const offered = models.filter((m) => !m.hidden).map((m) => m.model);
    throw unoffered({ owner: "codex", kind: "model", value: model, offered });
  }
  const efforts = found.supportedReasoningEfforts.map((e) => e.reasoningEffort);
  if (effort && !efforts.includes(effort)) {
    throw unoffered({ owner: found.model, kind: "effort", value: effort, offered: efforts });
  }
  return found;
}

export function toUserInput(input: Input): UserInput[] {
  const images = (input.images ?? []).map((path): UserInput => ({ type: "localImage", path }));
  return [{ type: "text", text: input.text, text_elements: [] }, ...images];
}

function pendingTurn() {
  let resolve!: (id: string | null) => void;
  const id = new Promise<string | null>((ready) => {
    resolve = ready;
  });
  return { id, resolve };
}

export class CodexSession implements Handle {
  nativeId = "";
  private readonly host: CodexHost;
  private readonly sink: DriverSink;
  private readonly waiting = new Map<string, Waiting>();
  private readonly userItems = new Set<string>();
  private turnId: string | null = null;
  private pending: ReturnType<typeof pendingTurn> | null = null;
  private model = "";
  private cwd = "";
  /** what `configure` asked for; every `turn/start` carries it */
  private overrides: TurnOverrides = {};
  private appSession = false;
  /** the mode chosen last; null for a read-only session */
  private mode: OpenOptions["permissions"] | null = null;
  private skills: SkillMetadata[] = [];
  private unlisten: (() => void) | null = null;

  constructor(host: CodexHost, sink: DriverSink) {
    this.host = host;
    this.sink = sink;
  }

  async open(opts: OpenOptions) {
    this.appSession = Boolean(opts.appMcp);
    const response = await this.openThread(opts);
    this.model = response.model;
    this.cwd = opts.cwd;
    this.mode = opts.readOnly ? null : opts.permissions;
    this.listen(response);
    void this.loadSkills();
    void this.loadModels();
  }

  private async openThread(opts: OpenOptions) {
    try {
      const response = await this.startThread(opts);
      this.nativeId = response.thread.id;
      if (opts.appMcp) {
        await this.checkApp(opts.appMcp);
      }
      return response;
    } catch (error) {
      if (this.appSession) {
        await this.host.dispose();
      }
      throw error;
    }
  }

  private async startThread(opts: OpenOptions) {
    const params = threadParams(opts);
    if (opts.appMcp) {
      Object.assign(params.config, await isolateMcp(this.host, opts.cwd, opts.appMcp));
    }
    return opts.resume
      ? await this.host.request<ThreadStartResponse>("thread/resume", {
          threadId: opts.resume,
          ...params,
          excludeTurns: true,
        })
      : await this.host.request<ThreadStartResponse>("thread/start", {
          ...params,
          ephemeral: opts.ephemeral,
        });
  }

  private listen(response: ThreadStartResponse) {
    const effort = response.reasoningEffort ? { effort: response.reasoningEffort } : {};
    this.sink({ type: "meta", model: response.model, ...effort });
    this.unlisten = this.host.listen(this.nativeId, {
      notify: (message) => this.onNotification(message),
      request: (message, respond) => {
        this.onRequest({
          kind: "request",
          requestId: String(message.id),
          request: message,
          answers: [],
          respond,
        });
      },
      exit: (error) => this.sink({ type: "exit", error }),
    });
  }

  private async checkApp(app: AppMcp) {
    let cursor: string | null = null;
    const active: McpServerStatus[] = [];
    do {
      const page: ListMcpServerStatusResponse = await this.host.request(
        "mcpServerStatus/list",
        { threadId: this.nativeId, cursor },
        15_000,
      );
      active.push(...page.data.filter(exposed));
      cursor = page.nextCursor;
    } while (cursor);
    if (active.length !== 1 || !connectedApp(active[0], app)) {
      throw new Error("codex app MCP connection failed");
    }
  }

  async steer(input: Input) {
    const expectedTurnId = this.turnId ?? (await this.pending?.id);
    if (!expectedTurnId || expectedTurnId !== this.turnId) {
      throw new Error("the turn ended before steering");
    }
    await this.host.request("turn/steer", {
      threadId: this.nativeId,
      input: toUserInput(input),
      expectedTurnId,
    });
    if (this.turnId === expectedTurnId) {
      this.clearAsyncQuestions();
    }
  }

  async send(input: Input) {
    this.clearAsyncQuestions();
    await this.turn(toUserInput(input));
  }

  /** `compact` compacts the thread; a skill runs as a turn that names it, as the Codex TUI's `$skill` does. */
  async runCommand(name: string, args: string) {
    if (name === COMPACT.name) {
      await this.compact();
      return;
    }
    const skill = this.skills.find((s) => s.name === name);
    if (!skill) {
      throw new Error(`codex has no command ${name}`);
    }
    const text = `$${name} ${args}`.trim();
    const item: UserInput = { type: "skill", name, path: skill.path };
    await this.turn([...toUserInput({ text }), item]);
  }

  async interrupt() {
    const turnId = this.turnId ?? (await this.pending?.id);
    if (turnId && turnId === this.turnId) {
      await this.host.request("turn/interrupt", { threadId: this.nativeId, turnId });
    }
  }

  /** Model and effort are checked against `model/list` now; everything applies from the next `turn/start` on. */
  async configure({ model, effort, permissions }: SessionSettings) {
    if (model || effort) {
      const found = checkedModel(await listModels(this.host), model ?? this.model, effort);
      this.model = found.model;
    }
    const chosen = { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
    this.overrides = { ...this.overrides, ...chosen };
    this.sink({ type: "meta", ...chosen });
    if (permissions) {
      this.switchMode(permissions);
    }
  }

  /** From the next turn on codex runs the mode's policy; until then full mode grants what the running turn asks. */
  private switchMode(permissions: OpenOptions["permissions"]) {
    this.mode = permissions;
    this.overrides = { ...this.overrides, ...TURN_POLICIES[permissions] };
    this.sink({ type: "meta", permissions });
    if (permissions === "full") {
      this.grantWaiting();
    }
  }

  /** A running turn keeps the policy it started with: in full mode pan grants what it still asks. */
  private onRequest(waiting: PendingRequest) {
    if (this.appSession) {
      waiting.respond(reply(waiting.request, "decline"));
      return;
    }
    if (this.mode === "full" && APPROVALS.has(waiting.request.method)) {
      waiting.respond(reply(waiting.request, "accept"));
      return;
    }
    this.ask(waiting);
  }

  private grantWaiting() {
    for (const [promptId, waiting] of this.waiting) {
      if (waiting.kind === "request" && APPROVALS.has(waiting.request.method)) {
        waiting.respond(reply(waiting.request, "accept"));
        this.waiting.delete(promptId);
        this.sink({ type: "prompt_resolved", promptId, outcome: "allowed" });
      }
    }
  }

  async answer(promptId: string, optionId: string, text?: string) {
    const waiting = this.waiting.get(promptId);
    if (!waiting) {
      throw new Error(`no pending request ${promptId}`);
    }
    if (waiting.kind === "async_question") {
      await this.answerAsync(promptId, waiting, optionId, text);
      return;
    }
    this.answerRequest(promptId, waiting, optionId, text);
  }

  private answerRequest(
    promptId: string,
    waiting: PendingRequest,
    optionId: string,
    text?: string,
  ) {
    const questions = questionsOf(waiting.request);
    if (questions.length > 0) {
      const answer = answerText(questions[waiting.answers.length], optionId, text);
      this.answerQuestion(waiting, questions, answer);
    } else {
      requireOption(APPROVAL_OPTIONS, optionId);
      waiting.respond(reply(waiting.request, optionId));
    }
    this.waiting.delete(promptId);
    this.sink({ type: "prompt_resolved", promptId });
  }

  private async answerAsync(
    promptId: string,
    waiting: PendingAsyncQuestion,
    optionId: string,
    text?: string,
  ) {
    const { questions } = waiting;
    const answer = answerText(questions[waiting.answers.length], optionId, text);
    const answers = [...waiting.answers, answer];
    if (answers.length < questions.length) {
      this.ask({ ...waiting, answers });
      this.waiting.delete(promptId);
      this.sink({ type: "prompt_resolved", promptId });
      return;
    }
    this.waiting.delete(promptId);
    this.sink({ type: "prompt_resolved", promptId });
    const replyText = formatAsyncAnswers(questions, answers);
    await this.turn(toUserInput({ text: replyText }));
  }

  private clearAsyncQuestions() {
    for (const [promptId, waiting] of this.waiting) {
      if (waiting.kind === "async_question") {
        this.waiting.delete(promptId);
        this.sink({ type: "prompt_resolved", promptId, outcome: "cancelled" });
      }
    }
  }

  private declineWaiting() {
    for (const waiting of this.waiting.values()) {
      if (waiting.kind === "request") {
        waiting.respond(reply(waiting.request, "decline"));
      }
    }
    this.waiting.clear();
  }

  async close() {
    this.unlisten?.();
    this.pending?.resolve(null);
    this.pending = null;
    this.declineWaiting();
    await this.unsubscribe();
    if (this.appSession) {
      await this.host.dispose();
    }
  }

  private async unsubscribe() {
    if (!this.host.isRunning()) {
      return;
    }
    if (this.turnId) {
      await Promise.allSettled([
        raceTimeout(
          this.host.request(
            "turn/interrupt",
            { threadId: this.nativeId, turnId: this.turnId },
            CLOSE_RPC_TIMEOUT_MS,
          ),
          CLOSE_RPC_TIMEOUT_MS,
        ),
      ]);
    }
    if (this.nativeId) {
      await Promise.allSettled([
        raceTimeout(
          this.host.request(
            "thread/unsubscribe",
            { threadId: this.nativeId },
            CLOSE_RPC_TIMEOUT_MS,
          ),
          CLOSE_RPC_TIMEOUT_MS,
        ),
      ]);
    }
  }

  private async turn(input: UserInput[]) {
    const params = { threadId: this.nativeId, input };
    if (this.turnId) {
      await this.host.request("turn/steer", { ...params, expectedTurnId: this.turnId });
      return;
    }
    await this.starting(async () =>
      this.host.request<TurnStartResponse>("turn/start", { ...params, ...this.overrides }),
    );
  }

  private async compact() {
    this.sink({ type: "item", item: textItem("user", `/${COMPACT.name}`) });
    await this.starting(async () =>
      this.host.request<ThreadCompactStartResponse>("thread/compact/start", {
        threadId: this.nativeId,
      }),
    );
  }

  /** A turn the request starts; a refused request ends it at once. */
  private async starting(request: () => Promise<TurnStartResponse | ThreadCompactStartResponse>) {
    const pending = pendingTurn();
    this.pending = pending;
    this.sink({ type: "turn", phase: "started", error: null });
    try {
      const response = await request();
      if (this.pending === pending && response?.turn) {
        this.setTurn(response.turn.id);
      }
    } catch (error) {
      if (this.pending === pending) {
        this.setTurn(null);
      }
      const message = error instanceof Error ? error.message : String(error);
      this.sink({ type: "turn", phase: "ended", error: message });
      throw error;
    }
  }

  /** A host that fails to list skills leaves compaction alone on offer. */
  private async loadSkills() {
    try {
      const response: SkillsListResponse = await this.host.request("skills/list", {
        cwds: [this.cwd],
      });
      this.skills = response.data.flatMap((entry) => entry.skills).filter((s) => s.enabled);
    } catch {
      this.skills = [];
    }
    const skills = this.skills.map((s) => ({ name: s.name, description: s.description, hint: "" }));
    this.sink({ type: "commands", commands: [COMPACT, ...skills] });
  }

  /** The models `model/list` shows people. */
  private async loadModels() {
    try {
      const models = await listModels(this.host);
      const shown = models.filter((m) => !m.hidden);
      this.sink({ type: "models", models: shown.map((m) => sessionModel(m)) });
    } catch {
      // a host that can't list them offers none
    }
  }

  private onItemNotification(item: ThreadItem, completed: boolean) {
    if (item.type === "userMessage") {
      if (this.userItems.has(item.id)) {
        return;
      }
      this.userItems.add(item.id);
    }
    if (completed && item.type === "plan") {
      this.sink({ type: "plan", steps: proposedPlan(item.text) });
    }
    const mapped = mapItem(item);
    if (mapped) {
      this.sink({ type: "item", item: mapped });
    }
    if (completed) {
      this.onCompletedItem(item);
    }
  }

  private onNotification(message: ServerNotification) {
    switch (message.method) {
      case "turn/plan/updated": {
        this.sink({ type: "plan", steps: planSteps(message.params.plan) });
        break;
      }
      case "item/started":
      case "item/completed": {
        this.onItemNotification(message.params.item, message.method === "item/completed");
        break;
      }
      case "item/agentMessage/delta":
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta": {
        this.sink({ type: "delta", itemId: message.params.itemId, text: message.params.delta });
        break;
      }
      default: {
        this.onLifecycle(message);
      }
    }
  }

  private setTurn(id: string | null) {
    this.turnId = id;
    this.pending?.resolve(id);
    this.pending = null;
  }

  private onLifecycle(message: ServerNotification) {
    if (message.method === "turn/started") {
      this.setTurn(message.params.turn.id);
    }
    if (message.method === "turn/completed") {
      this.onTurnCompleted(message.params.turn);
    }
    if (message.method === "error" && !message.params.willRetry) {
      this.sink({ type: "item", item: notice(message.params.error.message, "error") });
    }
    this.onThreadEvent(message);
  }

  private onThreadEvent(message: ServerNotification) {
    if (message.method === "serverRequest/resolved") {
      this.onResolved(String(message.params.requestId));
    }
    if (message.method === "thread/name/updated") {
      this.onName(message.params.threadName);
    }
    if (message.method === "thread/tokenUsage/updated") {
      this.onTokenUsage(message.params.tokenUsage);
    }
    if (message.method === "thread/compacted") {
      this.sink({ type: "item", item: notice("Conversation compacted"), compacted: true });
    }
    if (message.method === "skills/changed") {
      void this.loadSkills();
    }
  }

  /** `last` is the latest request: its input is what the context holds now; `total` sums every request. */
  private onTokenUsage(usage: ThreadTokenUsage) {
    const { inputTokens, cachedInputTokens } = usage.last;
    const context = {
      usedTokens: inputTokens,
      windowTokens: usage.modelContextWindow,
      inputTokens,
      ...(typeof cachedInputTokens === "number" && { cacheReadTokens: cachedInputTokens }),
    };
    this.sink({ type: "meta", context });
  }

  private onResolved(requestId: string) {
    const promptId = dropRequest(this.waiting, requestId);
    if (promptId) {
      this.sink({ type: "prompt_resolved", promptId });
    }
  }

  private onName(title: string | undefined) {
    if (title) {
      this.sink({ type: "meta", title });
    }
  }

  private onCompletedItem(item: ThreadItem) {
    if (this.appSession || item.type !== "agentMessage" || !item.questions?.length) {
      return;
    }
    const questions = item.questions.map(fromAsyncQuestion);
    this.ask({ kind: "async_question", requestId: item.id, questions, answers: [] });
  }

  private onTurnCompleted(turn: Turn) {
    const interrupted = turn.status === "interrupted";
    const failure = turn.status === "failed" ? "failed" : null;
    const error = interrupted ? null : turn.error?.message || failure;
    this.userItems.clear();
    this.setTurn(null);
    this.clearAsyncQuestions();
    if (error) {
      this.sink({ type: "item", item: notice(error, "error") });
    }
    this.sink({ type: "turn", phase: "ended", error, interrupted });
  }

  /** Shows the request's prompt (its next question for requestUserInput); declines what has none. */
  private ask(waiting: Waiting) {
    const prompt = waitingPrompt(waiting, this.nativeId);
    if (!prompt) {
      if (waiting.kind === "request") {
        waiting.respond(reply(waiting.request, "decline"));
      }
      return;
    }
    this.waiting.set(prompt.id, waiting);
    this.sink({ type: "prompt", prompt });
  }

  /** Asks the next question, or replies with every answer once the last one is in. */
  private answerQuestion(waiting: PendingRequest, questions: Question[], answer: string) {
    const answers = [...waiting.answers, answer];
    if (answers.length < questions.length) {
      this.ask({ ...waiting, answers });
      return;
    }
    waiting.respond(inputReply(waiting.request, answers));
  }
}

type RequestOf<M extends ServerRequest["method"]> = Extract<ServerRequest, { method: M }>;

function fromAsyncQuestion(q: AsyncUserInputQuestion): Question {
  return { question: q.title, header: "", options: q.options ?? [] };
}

function formatAsyncAnswers(questions: Question[], answers: string[]) {
  if (questions.length === 1) {
    return answers[0] ?? "";
  }
  return questions.map((q, i) => `- ${q.question}: ${answers[i] ?? ""}`).join("\n");
}

function waitingPrompt(waiting: Waiting, nativeId: string): DriverPrompt | null {
  if (waiting.kind === "async_question") {
    return questionPrompt(waiting.requestId, waiting.questions, waiting.answers.length);
  }
  return labelled(promptFor(waiting.request, waiting.answers.length), waiting.request, nativeId);
}

function permissionPrompt(
  id: string,
  title: string,
  parts: (string | null | undefined)[],
): DriverPrompt {
  const detail = parts.filter(Boolean).join("\n");
  return { id, at: Date.now(), kind: "permission", title, detail, options: APPROVAL_OPTIONS };
}

function toQuestion(q: ToolRequestUserInputQuestion): Question {
  return { question: q.question, header: q.header, options: (q.options ?? []).map((o) => o.label) };
}

function questionsOf(message: ServerRequest): Question[] {
  return message.method === "item/tool/requestUserInput"
    ? message.params.questions.map(toQuestion)
    : [];
}

function promptFor(message: ServerRequest, index: number): DriverPrompt | null {
  const id = String(message.id);
  switch (message.method) {
    case "item/commandExecution/requestApproval": {
      return permissionPrompt(id, "shell", [message.params.command, message.params.reason]);
    }
    case "item/fileChange/requestApproval": {
      return permissionPrompt(id, "edit files", [message.params.grantRoot, message.params.reason]);
    }
    case "item/permissions/requestApproval": {
      const permissions = clip(JSON.stringify(message.params.permissions), 300);
      return permissionPrompt(id, "permissions", [message.params.reason, permissions]);
    }
    case "item/tool/requestUserInput": {
      return questionPrompt(id, questionsOf(message), index);
    }
    default: {
      return null;
    }
  }
}

/** Requests from a sub-agent (collab) thread reach the parent's session; say whose they are. */
export function labelled(prompt: DriverPrompt | null, message: ServerRequest, nativeId: string) {
  const from = "threadId" in message.params ? message.params.threadId : nativeId;
  if (!prompt || from === nativeId) {
    return prompt;
  }
  return { ...prompt, title: `sub-agent ${from.slice(0, 8)}: ${prompt.title}` };
}

function permissionsReply(
  params: RequestOf<"item/permissions/requestApproval">["params"],
  optionId: string,
) {
  const granted = optionId === "decline" ? {} : params.permissions;
  return { permissions: granted, scope: optionId === "acceptForSession" ? "session" : "turn" };
}

/** Answers keyed by question id; none at all when the request is cancelled. */
function inputReply(message: ServerRequest, answers: string[]): ToolRequestUserInputResponse {
  const questions = message.method === "item/tool/requestUserInput" ? message.params.questions : [];
  const answered = questions.slice(0, answers.length);
  const entries = answered.map((q, i): [string, ToolRequestUserInputAnswer] => [
    q.id,
    { answers: answers.slice(i, i + 1) },
  ]);
  return { answers: Object.fromEntries(entries) };
}

function reply(message: ServerRequest, optionId: string): unknown {
  switch (message.method) {
    case "item/commandExecution/requestApproval":
    case "item/fileChange/requestApproval": {
      return { decision: optionId };
    }
    case "item/permissions/requestApproval": {
      return permissionsReply(message.params, optionId);
    }
    case "item/tool/requestUserInput": {
      return inputReply(message, []);
    }
    case "mcpServer/elicitation/request": {
      return { action: "decline", content: null, _meta: null };
    }
    default: {
      return { decision: "decline" };
    }
  }
}
