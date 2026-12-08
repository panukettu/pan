import path from "node:path";

import { expandAll } from "../shared/modes.ts";
import { renderTranscript } from "../shared/text.ts";
import type { AskResult, PanApi, SessionSettings } from "../types.ts";

export interface ToolContext {
  api: PanApi;
  /** `bridge:<token>`: the session that called the tool */
  self: string;
}

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run: (ctx: ToolContext, args: Record<string, unknown>) => Promise<string>;
}

const AGENTS_PROP = {
  type: "array",
  items: { type: "string" },
  description: "Agent profiles, e.g. claude, codex, agy (zai, openrouter when configured).",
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

async function handoff(ctx: ToolContext, args: Record<string, unknown>) {
  const session = await ctx.api.handoff({
    from: ctx.self,
    to: str(args["agent"]),
    instruction: str(args["instruction"]),
  });
  return `Started ${session.profile} session ${session.id} in ${session.cwd}. It has your conversation as context.`;
}

async function sessions(ctx: ToolContext, args: Record<string, unknown>) {
  const search = typeof args["search"] === "string" ? args["search"] : undefined;
  const list = await ctx.api.sessions({
    limit: Number(args["limit"] ?? 20),
    ...(search ? { search } : {}),
  });
  return list
    .map((s) => `${s.id}\t${s.state}${s.attached ? "*" : ""}\t${s.cwd}\t${s.title}`)
    .join("\n");
}

async function read(ctx: ToolContext, args: Record<string, unknown>) {
  const detail = await ctx.api.detail(str(args["session_id"]));
  return renderTranscript(detail.items, Number(args["max_chars"] ?? 20_000));
}

async function send(ctx: ToolContext, args: Record<string, unknown>) {
  const ids = strings(args["session_ids"]);
  await ctx.api.send({ ids, text: str(args["text"]), images: await imagesOf(ctx, args) });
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
  await ctx.api.configure({ id: str(args["session_id"]) || ctx.self, ...settings });
  const set = Object.entries(settings).map(([name, value]) => `${name} ${value}`);
  return `Set ${set.join(", ")} from the next turn.`;
}

/** The `images` arg's paths, resolved from the calling session's folder. */
async function imagesOf(ctx: ToolContext, args: Record<string, unknown>) {
  const { session } = await ctx.api.detail(ctx.self);
  return strings(args["images"]).map((p) => path.resolve(session.cwd, p));
}

async function start(ctx: ToolContext, args: Record<string, unknown>) {
  const { session } = await ctx.api.detail(ctx.self);
  const cwd =
    typeof args["cwd"] === "string" ? path.resolve(session.cwd, args["cwd"]) : session.cwd;
  const result = await ctx.api.start({
    profiles: strings(args["agents"]),
    cwd,
    text: str(args["prompt"]),
    images: await imagesOf(ctx, args),
    parentId: ctx.self,
  });
  const started = result.sessions.map((s) => `${s.profile}: ${s.id}`);
  return [...started, ...result.errors.map((e) => `failed ${e}`)].join("\n");
}

export const TOOLS: ToolDef[] = [
  {
    name: "ask_agents",
    description:
      "Ask other coding agents (Claude Code, Codex, Antigravity…) for their opinion. They run read-only in your working folder and, by default, see your conversation so far. Returns each agent's answer.",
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
      "Hand the current task to another agent: starts a new session for it with your conversation as context.",
    inputSchema: {
      type: "object",
      properties: { agent: { type: "string" }, instruction: { type: "string" } },
      required: ["agent", "instruction"],
    },
    run: handoff,
  },
  {
    name: "start_sessions",
    description:
      "Start new agent sessions with a prompt, without your context. Defaults to your working folder.",
    inputSchema: {
      type: "object",
      properties: {
        agents: AGENTS_PROP,
        prompt: { type: "string" },
        cwd: { type: "string" },
        images: IMAGES_PROP,
      },
      required: ["agents", "prompt"],
    },
    run: start,
  },
  {
    name: "list_sessions",
    description:
      "List recent agent sessions (id, state, folder, title), newest first. * marks sessions pan is running.",
    inputSchema: {
      type: "object",
      properties: { limit: { type: "number" }, search: { type: "string" } },
    },
    run: sessions,
  },
  {
    name: "read_session",
    description: "Read the transcript of another session by id.",
    inputSchema: {
      type: "object",
      properties: { session_id: { type: "string" }, max_chars: { type: "number" } },
      required: ["session_id"],
    },
    run: read,
  },
  {
    name: "send_to_sessions",
    description:
      "Send a message to other sessions by id; they continue with it as a new user turn.",
    inputSchema: {
      type: "object",
      properties: {
        session_ids: { type: "array", items: { type: "string" } },
        text: { type: "string" },
        images: IMAGES_PROP,
      },
      required: ["session_ids", "text"],
    },
    run: send,
  },
  {
    name: "configure_session",
    description:
      "Switch a session's model and/or reasoning effort from its next turn; yours when session_id is left out. The agent's CLI refuses names it doesn't offer.",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string" },
        model: { type: "string" },
        effort: { type: "string", description: "e.g. low, medium, high, xhigh, max" },
      },
    },
    run: configure,
  },
];
