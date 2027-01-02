import path from "node:path";

import { isJson } from "../shared/config.ts";
import {
  expandAll,
  HANDOFF_WORKERS,
  isHandoffWorkers,
  isWebProvider,
  WEB_PROVIDERS,
} from "../shared/modes.ts";
import { questionsOf } from "../shared/questions.ts";
import { optionalInt, wire } from "../shared/wire.ts";
import type {
  AskResult,
  ClientToolBridge,
  PanApi,
  PeerApi,
  Peers,
  ReviewNote,
  ReviewSource,
  ShowReviewResult,
  SessionInfo,
  SessionSettings,
  StartAgent,
  WaitEntry,
  WaitMode,
  WebLocation,
  WebProvider,
  WebRecency,
  WebReturnFormat,
  WorktreeMode,
} from "../types.ts";
import { hostOf, panAt, resolveSession, resolveSessions } from "./peers.ts";
import { SEARCH_TOOL, readTranscript } from "./search.ts";

export interface ToolContext {
  api: PanApi;
  sessionToken: string;
  clientTools?: ClientToolBridge;
  peers?: Peers;
  session?: (token: string) => SessionInfo | null;
  /** `bridge:<token>`: the session that called the tool */
  self: string;
  /** aborted when the MCP stream disconnects */
  signal?: AbortSignal;
}

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: { properties: Record<string, unknown>; [key: string]: unknown };
  /** said only when `remoteHosts` names hosts: what follows the description, and its `host` argument */
  remote?: { note?: string; host?: string };
  run: (ctx: ToolContext, args: Record<string, unknown>) => Promise<string>;
}

const AGENTS_PROP = {
  type: "array",
  items: { type: "string" },
  description: "Agent profiles, e.g. claude, codex, agy (zai, openrouter when configured).",
};

export const START_AGENTS_PROP = {
  type: "array",
  items: {
    type: "object",
    properties: {
      profile: {
        type: "string",
        description: `${AGENTS_PROP.description} "self" is your own profile.`,
      },
      model: { type: "string", description: "Its first prompt runs on this model." },
      effort: { type: "string", description: "e.g. low, medium, high, xhigh, max" },
    },
    required: ["profile"],
  },
  description:
    "The agents to start, each on its profile's default model and effort unless given. An agent asked for a model or effort its profile doesn't offer fails, naming the ones it offers.",
};

function str(value: unknown) {
  return typeof value === "string" ? value : "";
}

const IMAGES_PROP = {
  type: "array",
  items: { type: "string" },
  description:
    "Image files (png, jpg, gif, webp) sent with the message; relative to your working folder.",
};

function strings(value: unknown) {
  return Array.isArray(value) ? value.map(String) : [];
}

const STEP_STATUSES = ["pending", "in_progress", "done", "skipped", "failed"] as const;
const MAX_STEPS = 12;

function validateStep(entry: unknown, index: number) {
  if (!isJson(entry)) {
    throw new Error(`steps[${index}] must be an object`);
  }
  if (!requiredString(entry["title"], `steps[${index}].title`).trim()) {
    throw new Error(`steps[${index}].title must not be empty`);
  }
  const status = enumOf(entry["status"], STEP_STATUSES, `steps[${index}].status`);
  if (!status) {
    throw new Error(`steps[${index}].status is required (${STEP_STATUSES.join(", ")})`);
  }
}

async function updateSteps(_ctx: ToolContext, args: Record<string, unknown>) {
  const raw = args["steps"];
  if (!Array.isArray(raw)) {
    throw new Error("steps must be an array");
  }
  if (raw.length === 0 || raw.length > MAX_STEPS) {
    throw new Error(`steps must contain 1 to ${MAX_STEPS} items`);
  }
  for (const [index, entry] of raw.entries()) {
    validateStep(entry, index);
  }
  return Promise.resolve("OK");
}

function formatAnswers(results: AskResult[]) {
  return results.map((r) => `## ${r.profile}${r.ok ? "" : " (failed)"}\n\n${r.text}`).join("\n\n");
}

async function ask(ctx: ToolContext, args: Record<string, unknown>) {
  const results = await ctx.api.consult({
    id: ctx.self,
    profiles: expandAll(strings(args["agents"])),
    question: str(args["question"]),
    context: args["include_context"] !== false,
    deliver: false,
    withTurn: true,
  });
  return formatAnswers(results);
}

function handoffWorkersOf(value: unknown) {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string" || !isHandoffWorkers(value)) {
    const shown = typeof value === "string" ? value : JSON.stringify(value);
    throw new Error(`unknown workers mode "${shown}" (${HANDOFF_WORKERS.join(", ")})`);
  }
  return value;
}

function optionalString(value: unknown, name: string) {
  if (value === undefined) {
    return "";
  }
  if (typeof value !== "string") {
    throw new Error(`${name} must be a string`);
  }
  return value;
}

export function requiredString(value: unknown, name: string) {
  if (typeof value !== "string") {
    throw new Error(`${name} must be a string`);
  }
  return value;
}

function hostArg(args: Record<string, unknown>) {
  return optionalString(args["host"], "host").trim() || null;
}

async function handoff(ctx: ToolContext, args: Record<string, unknown>) {
  const rawTarget = optionalString(args["session_id"], "session_id").trim();
  if (hostOf(rawTarget) !== null) {
    throw new Error("handoff only takes sessions on this machine");
  }
  const target = rawTarget ? await resolveSession(ctx, rawTarget) : null;
  const workers = handoffWorkersOf(args["workers"]);
  const session = await ctx.api.handoff({
    from: target?.id ?? ctx.self,
    to: requiredString(args["agent"], "agent"),
    instruction: requiredString(args["instruction"], "instruction"),
    ...(workers ? { workers } : {}),
  });
  const whose = target ? `${target.id}'s` : "your";
  return `Started ${session.profile} session ${session.id} in ${session.cwd}. It has ${whose} conversation as context.`;
}

async function sessions(ctx: ToolContext, args: Record<string, unknown>) {
  const search = typeof args["search"] === "string" ? args["search"] : undefined;
  const limit = optionalInt(args["limit"], "limit", 1) ?? 20;
  const api = await panAt(ctx, hostArg(args));
  const list = await api.sessions({ limit, archived: false, ...(search ? { search } : {}) });
  return list
    .map((s) => `${s.id}\t${s.state}${s.attached ? "*" : ""}\t${s.cwd}\t${s.name || s.title}`)
    .join("\n");
}

async function read(ctx: ToolContext, args: Record<string, unknown>) {
  const maxChars = optionalInt(args["max_chars"], "max_chars", 1) ?? 20_000;
  const { api, id } = await resolveSession(ctx, str(args["session_id"]));
  const detail = await api.detail(id);
  return readTranscript(detail.items, maxChars, args["around"]);
}

export async function callerCwd(ctx: ToolContext) {
  const { session } = await ctx.api.detail(ctx.self);
  return session.cwd;
}

async function send(ctx: ToolContext, args: Record<string, unknown>) {
  const refs = strings(args["session_ids"]);
  const isRemote = refs.some((ref) => hostOf(ref) !== null);
  const images = isRemote ? noImages(args) : await imagesOf(ctx, args);
  const { api, ids } = await resolveSessions(ctx, refs);
  await api.send({ ids, text: str(args["text"]), images, callerId: ctx.self });
  return `Sent to ${ids.join(", ")}.`;
}

/** The non-empty string fields of the args named like a `SessionSettings` field. */
function settingsOf(args: Record<string, unknown>): SessionSettings {
  const model = str(args["model"]);
  const effort = str(args["effort"]);
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

async function configure(ctx: ToolContext, args: Record<string, unknown>) {
  const settings = settingsOf(args);
  const rawTarget = optionalString(args["session_id"], "session_id").trim();
  const { api, id } = rawTarget
    ? await resolveSession(ctx, rawTarget)
    : { api: ctx.api, id: ctx.self };
  await api.configure({ id, ...settings });
  const set = Object.entries(settings).map(([name, value]) => `${name} ${value}`);
  return `Set ${set.join(", ")} from the next turn.`;
}

/** The `images` arg's paths, resolved from the calling session's folder. */
async function imagesOf(ctx: ToolContext, args: Record<string, unknown>, cwd?: string) {
  const images = strings(args["images"]);
  if (!images.length) {
    return [];
  }
  const base = cwd ?? (await callerCwd(ctx));
  return images.map((p) => path.resolve(base, p));
}

function noImages(args: Record<string, unknown>): string[] {
  if (strings(args["images"]).length > 0) {
    throw new Error("images can't be sent to another machine");
  }
  return [];
}

function worktreeModeOf(value: unknown): WorktreeMode | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (value === "none" || value === "worktree") {
    return value;
  }
  const shown = typeof value === "string" ? value : JSON.stringify(value);
  throw new Error(`unknown worktree mode "${shown}" (none, worktree)`);
}

const BAD_AGENT = "each agent must be an object {profile, model?, effort?}";

function parseStartAgent(value: unknown): StartAgent {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(BAD_AGENT);
  }
  const entry = wire<Record<string, unknown>>(value);
  const profile = str(entry["profile"]);
  if (!profile) {
    throw new Error(BAD_AGENT);
  }
  return { profile, ...settingsOf(entry) };
}

/** The agents to start, with "self" as the caller's own profile. */
export async function agentsOf(
  ctx: ToolContext,
  args: Record<string, unknown>,
): Promise<StartAgent[]> {
  const agents = (Array.isArray(args["agents"]) ? args["agents"] : []).map(parseStartAgent);
  if (!agents.some(({ profile }) => profile === "self")) {
    return agents;
  }
  const { session } = await ctx.api.detail(ctx.self);
  return agents.map((agent) =>
    agent.profile === "self" ? { ...agent, profile: session.profile } : agent,
  );
}

interface StartPlace {
  api: PeerApi;
  cwd: string;
  images: string[];
}

async function startPlace(ctx: ToolContext, args: Record<string, unknown>): Promise<StartPlace> {
  const host = hostArg(args);
  if (host === null) {
    const base = await callerCwd(ctx);
    const cwd = typeof args["cwd"] === "string" ? path.resolve(base, args["cwd"]) : base;
    return { api: ctx.api, cwd, images: await imagesOf(ctx, args, base) };
  }
  const folder = str(args["cwd"]).trim();
  if (!folder) {
    throw new Error("cwd is required with host: a folder on that machine, e.g. ~/projects/app");
  }
  const images = noImages(args);
  const api = await panAt(ctx, host);
  return { api, cwd: await api.resolveDir({ path: folder }), images };
}

async function start(ctx: ToolContext, args: Record<string, unknown>) {
  const agents = await agentsOf(ctx, args);
  const worktree = worktreeModeOf(args["worktree"]);
  const readOnly = args["read_only"] === true;
  const { api, cwd, images } = await startPlace(ctx, args);
  const result = await api.start({
    agents,
    cwd,
    text: str(args["prompt"]),
    images,
    parentId: ctx.self,
    ...(worktree ? { worktree } : {}),
    ...(readOnly ? { readOnly } : {}),
  });
  const started = result.sessions.map((s) => `${s.profile}: ${s.id} (${s.cwd})`);
  return [...started, ...result.errors.map((e) => `failed ${e}`)].join("\n");
}

function formatWaitEntry(entry: WaitEntry) {
  const head = `## ${entry.id} (${entry.profile}, ${entry.state})`;
  if (entry.prompt) {
    return `${head}\nwaiting on user prompt: ${entry.prompt}`;
  }
  if (entry.error) {
    return `${head}\nerror: ${entry.error}${entry.reply ? `\n\n${entry.reply}` : ""}`;
  }
  return `${head}\n${entry.reply || "(no reply)"}`;
}

function waitModeOf(value: unknown): WaitMode {
  if (value === undefined || value === null || value === "all") {
    return "all";
  }
  if (value === "any") {
    return "any";
  }
  const shown = typeof value === "string" ? value : JSON.stringify(value);
  throw new Error(`unknown wait mode "${shown}" (any, all)`);
}

async function waitSessions(ctx: ToolContext, args: Record<string, unknown>) {
  const { api, ids } = await resolveSessions(ctx, strings(args["session_ids"]));
  const mode = waitModeOf(args["mode"]);
  const rawTimeout = args["timeout_sec"];
  const timeoutSec =
    rawTimeout === undefined || rawTimeout === null ? undefined : Number(rawTimeout);
  const result = await api.wait(
    {
      ids,
      mode,
      callerId: ctx.self,
      ...(timeoutSec === undefined ? {} : { timeoutSec }),
    },
    ctx.signal,
  );
  const body = result.entries.map(formatWaitEntry).join("\n\n");
  if (result.interrupted) {
    return `${body}\n\n[interrupted by incoming message]`;
  }
  return result.timedOut ? `${body}\n\n[timed out]` : body;
}

async function forbidSelf(ctx: ToolContext, target: string, action: string) {
  const { session } = await ctx.api.detail(ctx.self);
  if (target === ctx.self || target === session.id) {
    throw new Error(`cannot ${action} your own session (${session.id})`);
  }
}

async function resolveTarget(ctx: ToolContext, raw: string, action: string) {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`session_id is required for ${action}`);
  }
  const target = await resolveSession(ctx, trimmed);
  if (target.host === null) {
    await forbidSelf(ctx, target.id, action);
  }
  return target;
}

async function interruptSession(ctx: ToolContext, args: Record<string, unknown>) {
  const { api, id } = await resolveTarget(ctx, str(args["session_id"]), "interrupt");
  await api.interrupt(id, args["cascade"] === true ? { cascade: true } : undefined);
  return `Interrupted ${id}.`;
}

async function releaseSession(ctx: ToolContext, args: Record<string, unknown>) {
  const { api, id } = await resolveTarget(ctx, str(args["session_id"]), "release");
  await api.release(id);
  return `Released ${id}.`;
}

async function classify(ctx: ToolContext, args: Record<string, unknown>) {
  const model = str(args["model"]);
  const result = await ctx.api.classify({
    state: args["state"],
    questions: questionsOf(args["questions"]),
    ...(model ? { model } : {}),
  });
  return JSON.stringify(result);
}

const WEB_RECENCIES: readonly WebRecency[] = [
  "oneDay",
  "oneWeek",
  "oneMonth",
  "oneYear",
  "noLimit",
];
const WEB_LOCATIONS: readonly WebLocation[] = ["us", "cn"];
const WEB_FORMATS: readonly WebReturnFormat[] = ["markdown", "text"];

function enumOf<T extends string>(
  value: unknown,
  choices: readonly T[],
  label: string,
): T | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  const found = typeof value === "string" ? choices.find((choice) => choice === value) : undefined;
  if (!found) {
    throw new Error(`unknown ${label} ${JSON.stringify(value)} (${choices.join(", ")})`);
  }
  return found;
}

function webProviderOf(value: unknown): WebProvider | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value === "string" && isWebProvider(value)) {
    return value;
  }
  throw new Error(`unknown provider ${JSON.stringify(value)} (${WEB_PROVIDERS.join(", ")})`);
}

async function webSearch(ctx: ToolContext, args: Record<string, unknown>) {
  const objective = str(args["objective"]);
  const domain = str(args["domain"]);
  const numResults = optionalInt(args["num_results"], "num_results", 1);
  const recency = enumOf(args["recency"], WEB_RECENCIES, "recency");
  const location = enumOf(args["location"], WEB_LOCATIONS, "location");
  const provider = webProviderOf(args["provider"]);
  const result = await ctx.api.webSearch(
    {
      query: str(args["query"]),
      ...(objective ? { objective } : {}),
      ...(numResults === undefined ? {} : { numResults }),
      ...(domain ? { domain } : {}),
      ...(recency ? { recency } : {}),
      ...(location ? { location } : {}),
      ...(provider ? { provider } : {}),
    },
    ctx.signal,
  );
  return result.text;
}

function urlListOf(value: unknown) {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) {
    throw new Error("urls must be an array of non-empty strings");
  }
  return value.filter((item): item is string => typeof item === "string");
}

function readerUrls(args: Record<string, unknown>) {
  const raw = args["url"];
  if (raw !== undefined && raw !== null && (typeof raw !== "string" || !raw.trim())) {
    throw new Error("url must be a non-empty string");
  }
  const list = urlListOf(args["urls"]);
  return typeof raw === "string" ? [raw, ...list] : list;
}

async function webReader(ctx: ToolContext, args: Record<string, unknown>) {
  const maxCharacters = optionalInt(args["max_characters"], "max_characters", 1);
  const offset = optionalInt(args["offset"], "offset", 0);
  const returnFormat = enumOf(args["return_format"], WEB_FORMATS, "return_format");
  const provider = webProviderOf(args["provider"]);
  const result = await ctx.api.webReader(
    {
      urls: readerUrls(args),
      ...(maxCharacters === undefined ? {} : { maxCharacters }),
      ...(offset === undefined ? {} : { offset }),
      ...(returnFormat ? { returnFormat } : {}),
      ...(provider ? { provider } : {}),
    },
    ctx.signal,
  );
  return result.text;
}

const REVIEW_KINDS = ["uncommitted", "branch", "commit", "turn", "pr"] as const;
const SIDES = ["old", "new"] as const;

interface ReviewArgs {
  base: string;
  commit: string;
  /** a pull request's address */
  pr: string;
  kind: (typeof REVIEW_KINDS)[number] | undefined;
}

function textArg(args: Record<string, unknown>, name: string) {
  return optionalString(args[name] ?? undefined, name).trim();
}

function reviewArgs(args: Record<string, unknown>): ReviewArgs {
  const [base, commit, pr] = [textArg(args, "base"), textArg(args, "commit"), textArg(args, "pr")];
  const named = [pr && "pr", commit && "commit", base && "branch"].find(Boolean);
  const kind = enumOf(args["source"] ?? named, REVIEW_KINDS, "source");
  if ((kind === "pr") !== Boolean(pr)) {
    throw new Error("source pr and the pull request's address in pr go together");
  }
  return { base, commit, pr, kind };
}

const PULL_REQUEST =
  /^https:\/\/github\.com\/(?<owner>[^/]+)\/(?<repo>[^/]+)\/pull\/(?<number>\d+)(?:[/?#].*)?$/u;

/** As the account that is active on the host, which the user sees in the desktop app. */
async function pullRequestSource({ api }: ToolContext, { pr, commit }: ReviewArgs) {
  const { owner, repo, number } = PULL_REQUEST.exec(pr)?.groups ?? {};
  if (!owner || !repo) {
    throw new Error("pr must be an address like https://github.com/owner/repo/pull/1");
  }
  const { accounts } = await api.githubAccounts();
  const login = accounts.find(({ active }) => active)?.login;
  if (!login) {
    throw new Error("the host has no GitHub account: run gh auth login there");
  }
  const ref = { login, owner, repo, number: Number(number) };
  return { kind: "pr" as const, pr: ref, ...(commit && { commit }) };
}

async function reviewSourceOf(
  ctx: ToolContext,
  { id, cwd }: SessionInfo,
  args: ReviewArgs,
): Promise<ReviewSource | undefined> {
  const { base, commit, kind } = args;
  switch (kind) {
    case "commit": {
      if (!commit) {
        throw new Error("commit is required with source commit");
      }
      return { kind, cwd, commit };
    }
    case "branch": {
      return { kind, cwd, ...(base ? { base } : {}) };
    }
    case "turn": {
      return { kind, sessionId: id };
    }
    case "pr": {
      return pullRequestSource(ctx, args);
    }
    default: {
      return kind && { kind, cwd };
    }
  }
}

function optionalList(value: unknown, name: string): unknown[] {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error(`${name} must be an array`);
  }
  return value;
}

function reviewNote(value: unknown): ReviewNote {
  if (typeof value !== "object" || value === null) {
    throw new Error("each note must be an object {path, side, line, text}");
  }
  const note = wire<Record<string, unknown>>(value);
  const side = enumOf(note["side"], SIDES, "side");
  const line = optionalInt(note["line"], "line", 1);
  if (!side || line === undefined) {
    throw new Error("each note needs a side and a line");
  }
  const path = requiredString(note["path"], "path");
  return { path, side, startLine: line, line, text: requiredString(note["text"], "text") };
}

function filesText(count: number) {
  return `${count} file${count === 1 ? "" : "s"}`;
}

async function emptyTurnText(ctx: ToolContext, cwd: string) {
  const { files } = await ctx.api.review({ kind: "uncommitted", cwd });
  const others = `There are uncommitted changes in ${filesText(files.length)}: leave out \`source\` to show them.`;
  return `This turn changed nothing.${files.length > 0 ? ` ${others}` : ""}`;
}

function shownText({ files, unreadable, shown }: ShowReviewResult) {
  const missing = unreadable.join(", ");
  if (files === 0) {
    return missing
      ? `Nothing to show: changes could not be read: ${missing}.`
      : "No changes to show.";
  }
  const count = filesText(files);
  const reply = shown
    ? `Opened ${count}.`
    : `Not opened: no Pan desktop client is connected (${count} to show).`;
  return missing ? `${reply} Not included, could not be read: ${missing}.` : reply;
}

async function showReview(ctx: ToolContext, args: Record<string, unknown>) {
  const { session } = await ctx.api.detail(ctx.self);
  const source = await reviewSourceOf(ctx, session, reviewArgs(args));
  const files = optionalList(args["files"], "files").map((file) => requiredString(file, "files"));
  const notes = optionalList(args["notes"], "notes").map(reviewNote);
  const result = await ctx.api.showReview({
    sessionId: session.id,
    files,
    notes,
    ...(source ? { source } : {}),
  });
  const nothing = result.files === 0 && result.unreadable.length === 0;
  return nothing && source?.kind === "turn" ? emptyTurnText(ctx, session.cwd) : shownText(result);
}

/** TypeSafe's text: a string, or structured parts. */
const TEXT_ANY = [{ type: "string" }, { type: "object" }, { type: "array", items: {} }];
const TEXT_PROP = { anyOf: [...TEXT_ANY, { type: "null" }] };

const QUESTION_PROP = {
  type: "object",
  properties: {
    type: { type: "string", enum: ["choice", "score", "noul"] },
    instructions: { ...TEXT_PROP, description: "The one judgment this question makes." },
    criteria: {
      anyOf: [
        { type: "object", additionalProperties: TEXT_PROP },
        { type: "array", items: TEXT_PROP },
        { type: "null" },
      ],
      description:
        'choice: {"option": "what it covers" or null}, 1-255 options; score: ["level 0", "level 1", …], 1-10 levels; noul: optional {"true": "…", "false": "…"}.',
    },
  },
  required: ["type"],
};

export const TOOLS: ToolDef[] = [
  {
    name: "ask_agents",
    description:
      "Ask other coding agents (Claude Code, Codex, Antigravity…) for their opinion. They run in your working folder with full permissions. By default they see your conversation and receive instructions to avoid changes except for temporary files under /tmp (`instructions.ask`). Returns each agent's answer. Use this tool or start_sessions for reviews so pan can track the sessions as yours. Never run the claude, codex or agy CLIs yourself.",
    inputSchema: {
      type: "object",
      properties: {
        agents: AGENTS_PROP,
        question: { type: "string" },
        include_context: {
          type: "boolean",
          description: "Share your conversation with them (default true).",
        },
      },
      required: ["agents", "question"],
    },
    run: ask,
  },
  {
    name: "handoff",
    description:
      "Hand a session's task to another agent: starts a new session for it with that conversation as context. Defaults to your own session; pass session_id to transfer a worker, or workers on an orchestrator to migrate live workers too.",
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string" },
        instruction: { type: "string" },
        session_id: {
          type: "string",
          description:
            "Session to hand off (full id or unique short prefix); defaults to your own session.",
        },
        workers: {
          type: "string",
          enum: [...HANDOFF_WORKERS],
          description:
            'For orchestrator handoffs: migrate live workers too ("same-profile", "all", or "none").',
        },
      },
      required: ["agent", "instruction"],
    },
    remote: { note: "Takes no sessions on other machines (HOST/ID)." },
    run: handoff,
  },
  {
    name: "start_sessions",
    description:
      'Start new agent sessions with a prompt, without your context. Defaults to your working folder. They are listed under your session and you can read, message and release them. Release each one once you no longer need it. When one finishes, needs an answer or fails, pan sends you a `[pan] worker update:` message with its final reply: once you have nothing else to do, end your turn instead of polling or waiting. For a code review, start the reviewers here with worktree: "none" (a new worktree lacks your uncommitted changes), name what to review (e.g. `git diff`, `git diff main...HEAD`) and tell them not to edit; never run `codex review` or another agent CLI from your shell.',
    inputSchema: {
      type: "object",
      properties: {
        agents: START_AGENTS_PROP,
        prompt: { type: "string" },
        cwd: { type: "string" },
        images: IMAGES_PROP,
        worktree: {
          type: "string",
          enum: ["none", "worktree"],
          description:
            'Override worktree mode; "none" runs in cwd directly without a git worktree.',
        },
        read_only: {
          type: "boolean",
          description:
            'Run workers read-only (no edits); defaults worktree to "none" unless explicitly set. Read-only claude workers have no shell, so they cannot run git diff; leave it off for reviews.',
        },
      },
      required: ["agents", "prompt"],
    },
    remote: {
      host: "Start them on another machine's pan, when the work belongs there. Needs `cwd`, a folder on that machine (~ works). Their ids look like HOST/claude:0b23…, which the other session tools take, one machine per call. You get an update for every turn they finish, whoever asked for it, but they aren't listed under your session.",
    },
    run: start,
  },
  {
    name: "list_sessions",
    description:
      "List recent agent sessions (id, state, folder, title), newest first, without archived ones. * marks sessions pan is running.",
    inputSchema: {
      type: "object",
      properties: { limit: { type: "integer", minimum: 1 }, search: { type: "string" } },
    },
    remote: { host: "List that machine's sessions instead." },
    run: sessions,
  },
  {
    name: "read_session",
    description:
      "Read the transcript of another session by id (full id or unique short prefix, e.g. 0b23e5): its end, or with `around` the conversation on both sides of the first message containing that text.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "Full session id or unique short prefix." },
        max_chars: { type: "integer", minimum: 1 },
        around: { type: "string", description: "e.g. an excerpt from search_transcripts" },
      },
      required: ["session_id"],
    },
    run: read,
  },
  SEARCH_TOOL,
  {
    name: "send_to_sessions",
    description:
      "Send a message to other sessions by id (full id or unique short prefix); they continue with it as a new user turn. Automatically resumes detached or released sessions (restoring removed worktrees on their original branch). Sessions you started send their result back as a `[pan] worker update:` message.",
    inputSchema: {
      type: "object",
      properties: {
        session_ids: { type: "array", items: { type: "string" } },
        text: { type: "string" },
        images: IMAGES_PROP,
      },
      required: ["session_ids", "text"],
    },
    remote: {
      note: "Sessions on other machines (HOST/ID) take no images. Once you message one, you get an update for every turn it finishes, whoever asked for it, until it is released. `automatic turn N` in an update counts the turns in a row that only updates set off; what you do on one that says 3 isn't reported to other machines, so send it yourself.",
    },
    run: send,
  },
  {
    name: "configure_session",
    description:
      "Switch a session's model and/or reasoning effort from its next turn; yours when session_id is left out (accepts full id or unique short prefix). The agent's CLI refuses names it doesn't offer.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "Full session id or unique short prefix." },
        model: { type: "string" },
        effort: { type: "string", description: "e.g. low, medium, high, xhigh, max" },
      },
    },
    run: configure,
  },
  {
    name: "wait_sessions",
    description:
      "Wait for one or more sessions (full id or unique short prefix) to finish their current turn (or stop for a user prompt / exit). A message sent or queued for you ends the wait early. Pan sends you the results of sessions you started once your turn ends, so wait here only when you need a result within this turn.",
    inputSchema: {
      type: "object",
      properties: {
        session_ids: { type: "array", items: { type: "string" } },
        mode: {
          type: "string",
          enum: ["any", "all"],
          description: "all (default): wait until every session settles; any: return on the first.",
        },
        timeout_sec: {
          type: "number",
          description: "Maximum seconds to wait (default 300, max 600).",
        },
      },
      required: ["session_ids"],
    },
    run: waitSessions,
  },
  {
    name: "interrupt_session",
    description:
      "Interrupt the current turn or cancel startup before the first prompt. On an orchestrator, cascade also interrupts attached descendants that are starting, running or waiting.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "Full session id or unique short prefix." },
        cascade: {
          type: "boolean",
          description:
            "Include attached descendants that are starting, running or waiting (orchestrators only, default false).",
        },
      },
      required: ["session_id"],
    },
    run: interruptSession,
  },
  {
    name: "release_session",
    description:
      "Stop pan's process for a session to free memory and an orchestrator maxAgents slot (removes a clean worktree for orchestrator workers or when worktreeCleanup.release is on). The session is archived, so list_sessions leaves it out; send_to_sessions with its id resumes and unarchives it.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "Full session id or unique short prefix." },
      },
      required: ["session_id"],
    },
    run: releaseSession,
  },
  {
    name: "show_review",
    description:
      "Show the user code changes in Pan desktop's review view, as a diff they can read and comment on: local ones, or a pull request on GitHub. Use it when the user asks to see, open or review changes there, e.g. \"show me changes in the review view\". It only displays: nothing is posted to GitHub, and the user decides what becomes of your notes. Defaults to the uncommitted changes in your working folder's repository, or your branch when everything is committed.",
    inputSchema: {
      type: "object",
      properties: {
        source: {
          type: "string",
          enum: [...REVIEW_KINDS],
          description:
            "Leave out unless the user asks about this turn or names a source. uncommitted: staged, unstaged and untracked changes; branch: your branch's commits since it left `base`; commit: the one in `commit`; turn: what changed since the message you are answering; pr: the pull request in `pr`.",
        },
        base: {
          type: "string",
          description:
            "For branch: the ref to compare with. Defaults to your Pan worktree's starting commit, else the repository's default branch.",
        },
        commit: {
          type: "string",
          description:
            "For commit: its id or another ref. For pr: the full id of one of its commits, to show only that.",
        },
        pr: {
          type: "string",
          description: "For pr: its address, https://github.com/owner/repo/pull/1.",
        },
        files: {
          type: "array",
          items: { type: "string" },
          description:
            "Show only these changed files, by path from the repository's top folder (default all).",
        },
        notes: {
          type: "array",
          items: {
            type: "object",
            properties: {
              path: { type: "string", description: "Path from the repository's top folder." },
              side: {
                type: "string",
                enum: [...SIDES],
                description: "old: `line` counts in the file before the change; new: after it.",
              },
              line: {
                type: "integer",
                minimum: 1,
                description: "A line the diff shows on that side, by its number in the file.",
              },
              text: { type: "string" },
            },
            required: ["path", "side", "line", "text"],
          },
          description: "Comments to show the user at lines of the diff, in the files shown.",
        },
      },
    },
    run: showReview,
  },
  {
    name: "classify",
    description:
      "Classify with TypeSafe's Jev: typed answers with probabilities about a state, no generated text. `questions` maps a name you choose to a question: choice picks one of its criteria, score rates on its ordered levels (0 first; the answer is the probability-weighted level), noul gives the probability of yes. Ask one judgment per question; put the content in `state`, e.g. {messages: [{from, text}]}. Returns {model, answers, usage}: a choice answer has its choice, confidence and probabilities; a score its weighted score, confidence, legend and probabilities; a noul its probability of yes.",
    inputSchema: {
      type: "object",
      properties: {
        state: {
          anyOf: TEXT_ANY,
          description:
            "What the questions are about: text, or its parts named, e.g. {messages: [{from, text}]}.",
        },
        questions: { type: "object", minProperties: 1, additionalProperties: QUESTION_PROP },
        model: { type: "string", description: "Defaults to the config's classifierModel." },
      },
      required: ["state", "questions"],
    },
    run: classify,
  },
  {
    name: "web_search",
    description:
      "Search the web using pan's configured primary provider (Exa or Z.AI, set in `web.provider`, falling back to the other when configured).",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", minLength: 1, description: "Search query." },
        objective: {
          type: "string",
          description: "Goal for this search turn (Exa; defaults to query).",
        },
        num_results: { type: "integer", minimum: 1, description: "Number of results (Exa)." },
        domain: { type: "string", description: "Limit results to a domain (Z.AI)." },
        recency: {
          type: "string",
          enum: [...WEB_RECENCIES],
          description: "Time range filter (Z.AI).",
        },
        location: {
          type: "string",
          enum: [...WEB_LOCATIONS],
          description: "Search region (Z.AI, default us).",
        },
        provider: {
          type: "string",
          enum: [...WEB_PROVIDERS],
          description: "Override the configured primary provider without fallback.",
        },
      },
      required: ["query"],
    },
    run: webSearch,
  },
  {
    name: "web_reader",
    description:
      "Fetch and extract clean webpage content from one or more URLs using pan's configured primary provider (Exa or Z.AI, set in `web.provider`, falling back to the other when configured).",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", minLength: 1, description: "Single URL to read." },
        urls: {
          type: "array",
          minItems: 1,
          items: { type: "string", minLength: 1 },
          description: "One or more URLs to read.",
        },
        max_characters: {
          type: "integer",
          minimum: 1,
          description: "Maximum characters per page (Exa).",
        },
        offset: {
          type: "integer",
          minimum: 0,
          description: "Character offset to continue reading from (Exa).",
        },
        return_format: {
          type: "string",
          enum: [...WEB_FORMATS],
          description: "Output format (Z.AI, default markdown).",
        },
        provider: {
          type: "string",
          enum: [...WEB_PROVIDERS],
          description: "Override the configured primary provider without fallback.",
        },
      },
      anyOf: [{ required: ["url"] }, { required: ["urls"] }],
    },
    run: webReader,
  },
  {
    name: "update_steps",
    description:
      "Update the live task checklist shown to the user. Use once you commit to 3-12 distinct steps for a request; skip for 1-2 step tasks or pure questions. Send the full list of steps on each call (existing step titles keep their row positions while statuses update and added/removed steps sync). Mark active work 'in_progress', finished steps 'done', and the rest 'pending', 'skipped', or 'failed'. Call alongside other tool calls to avoid extra turns, and leave every step in a terminal status ('done', 'skipped', or 'failed') before your final reply.",
    inputSchema: {
      type: "object",
      properties: {
        steps: {
          type: "array",
          minItems: 1,
          maxItems: MAX_STEPS,
          description: "Full list of steps (replaces statuses and syncs added/removed steps).",
          items: {
            type: "object",
            properties: {
              title: {
                type: "string",
                minLength: 1,
                description: "Short imperative step title (2-6 words).",
              },
              status: {
                type: "string",
                enum: [...STEP_STATUSES],
                description: "Current status of the step.",
              },
            },
            required: ["title", "status"],
          },
        },
      },
      required: ["steps"],
    },
    run: updateSteps,
  },
];
