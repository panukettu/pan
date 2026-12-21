/**
 * Just enough of `claude -p --input-format stream-json --output-format stream-json` for the driver tests.
 * User texts: PERMIT asks to run Bash, ASK asks three questions, ARGS replies with argv, ENV NAME with that env var, COMPACT reports a
 * compaction first, SUBAGENT has a sub-agent reply and a synthetic one after the main one, SETTINGS replies with the model,
 * effort and permission mode the control requests left (bypassPermissions without
 * --allow-dangerously-skip-permissions, as the real CLI does), SKILLS reports one more command, TOOL replies with a Bash
 * call and its usage before asking to run it; anything else is echoed. Every turn reports
 * a rate limit, and every reply its usage.
 */
import { argv as processArgv, env, stdout } from "node:process";

import { draw } from "./studio.ts";

type Json = Record<string, any>;

const argv = processArgv.slice(2);
const replies = new Map<string, (response: Json) => void>();
let seq = 0;
let model = "fake-sonnet";
let effort = "high";
let mode = startMode();
let studio: Json | undefined;

const COMMANDS = [
  {
    name: "compact",
    description: "Clear history but keep a summary",
    argumentHint: "<instructions>",
  },
  { name: "review", description: "Review a pull request", argumentHint: "" },
];

const MODELS = [
  {
    value: "fake-opus",
    resolvedModel: "claude-fake-opus-1",
    displayName: "Fake Opus",
    description: "",
    supportedEffortLevels: ["low", "high", "max"],
  },
  { value: "fake-haiku", displayName: "Fake Haiku", description: "" },
];

function startMode() {
  if (argv.includes("--dangerously-skip-permissions")) {
    return "bypassPermissions";
  }
  const flag = argv[argv.indexOf("--permission-mode") + 1];
  return flag === "manual" ? "default" : (flag ?? "default");
}

const MAIN_USAGE = {
  input_tokens: 3,
  cache_creation_input_tokens: 500,
  cache_read_input_tokens: 20_000,
  output_tokens: 40,
};

/** What the CLI writes itself (an API error text): no request, no usage. */
const SYNTHETIC_REPLY = {
  type: "assistant",
  message: {
    id: "msg-synthetic",
    model: "<synthetic>",
    content: [],
    usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
  },
};

const SUBAGENT_REPLY = {
  type: "assistant",
  parent_tool_use_id: "toolu_task",
  message: {
    id: "msg-sub",
    model: "fake-haiku",
    content: [],
    usage: { ...MAIN_USAGE, cache_read_input_tokens: 90_000 },
  },
};

const MODEL_USAGE = {
  "fake-sonnet": { contextWindow: 200_000 },
  "fake-haiku": { contextWindow: 100_000 },
};

const QUESTIONS = [
  { question: "Which color?", header: "Color", options: [{ label: "red" }, { label: "blue" }] },
  { question: "Which size?", header: "Size", options: [{ label: "S" }, { label: "M" }] },
  { question: "Ship it?", header: "Ship", options: [{ label: "yes" }, { label: "no" }] },
];

function out(message: Json) {
  stdout.write(`${JSON.stringify(message)}\n`);
}

function stream(event: Json) {
  out({ type: "stream_event", parent_tool_use_id: null, event });
}

function say(text: string, sidechain: Json[] = []) {
  seq += 1;
  const id = `msg-${seq}`;
  const half = Math.ceil(text.length / 2);
  stream({ type: "message_start", message: { id } });
  stream({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
  for (const part of [text.slice(0, half), text.slice(half)]) {
    stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: part } });
  }
  out({
    type: "assistant",
    parent_tool_use_id: null,
    message: { id, model: "fake-sonnet", content: [{ type: "text", text }], usage: MAIN_USAGE },
  });
  sidechain.forEach(out);
  out({
    type: "result",
    subtype: "success",
    is_error: false,
    result: text,
    modelUsage: MODEL_USAGE,
    total_cost_usd: 0.14,
  });
}

function ask(request: Json, then: (response: Json) => void) {
  seq += 1;
  const id = `req-${seq}`;
  replies.set(id, then);
  out({
    type: "control_request",
    request_id: id,
    request: { subtype: "can_use_tool", ...request },
  });
}

function useTool() {
  const input = { command: "ls" };
  seq += 1;
  out({
    type: "assistant",
    parent_tool_use_id: null,
    message: {
      id: `msg-${seq}`,
      model: "fake-sonnet",
      content: [{ type: "tool_use", id: `toolu_${seq}`, name: "Bash", input }],
      usage: { ...MAIN_USAGE, cache_read_input_tokens: 30_000 },
    },
  });
  ask({ tool_name: "Bash", input }, (r) => say(r["behavior"]));
}

function onUser(text: string) {
  const window = { utilization: 0.9, resetsAt: 1_900_000_000 };
  out({
    type: "rate_limit_event",
    rate_limit_info: { status: "allowed", unifiedWindows: { five_hour: window } },
  });
  if (text === "DRAW") {
    void drawTurn();
    return;
  }
  if (text === "PERMIT") {
    return ask({ tool_name: "Bash", input: { command: "rm -rf build" } }, (r) =>
      say(r["behavior"]),
    );
  }
  if (text === "TOOL") {
    return useTool();
  }
  if (text === "ASK") {
    const input = { questions: QUESTIONS };
    return ask({ tool_name: "AskUserQuestion", input }, (r) =>
      say(JSON.stringify(r["updatedInput"].answers)),
    );
  }
  if (text === "ARGS") {
    return say(argv.join(" "));
  }
  if (text.startsWith("ENV ")) {
    return say(env[text.slice(4)] ?? "");
  }
  if (text === "SETTINGS") {
    return say(`${model} ${effort} ${mode}`);
  }
  if (text === "SKILLS") {
    const fresh = { name: "fresh-skill", description: "Just added", argumentHint: "" };
    out({ type: "system", subtype: "commands_changed", commands: [...COMMANDS, fresh] });
  }
  if (text === "COMPACT") {
    out({
      type: "system",
      subtype: "compact_boundary",
      compact_metadata: { trigger: "auto", pre_tokens: 96_000 },
    });
  }
  return say(`heard: ${text}`, text === "SUBAGENT" ? [SUBAGENT_REPLY, SYNTHETIC_REPLY] : []);
}

function settle(requestId: string, error: string | null, response: Json = {}) {
  const body = error
    ? { subtype: "error", request_id: requestId, error }
    : { subtype: "success", request_id: requestId, response };
  out({ type: "control_response", response: body });
}

function setMode(requestId: string, next: string) {
  if (next === "bypassPermissions" && !argv.includes("--allow-dangerously-skip-permissions")) {
    return settle(requestId, "session was not launched with --dangerously-skip-permissions");
  }
  mode = next;
  return settle(requestId, null, { mode });
}

async function drawTurn() {
  const flags = [
    "--await-initialize",
    "--strict-mcp-config",
    "--no-session-persistence",
    "--allowedTools",
    "mcp__studio__*",
  ];
  if (
    !studio ||
    mode !== "dontAsk" ||
    flags.some((flag) => !argv.includes(flag)) ||
    argv.includes("--mcp-config") ||
    argv.includes("--allow-dangerously-skip-permissions") ||
    argv[argv.indexOf("--tools") + 1] !== "Read,Grep,Glob"
  ) {
    return say("missing isolated studio configuration");
  }
  const result = await draw({ type: "http", url: studio["url"], headers: studio["headers"] });
  say(`${argv[argv.indexOf("--append-system-prompt") + 1]} ${result}`);
}

function onControl(requestId: string, request: Json) {
  if (request["subtype"] === "mcp_status") {
    const server = { name: "studio", status: "connected", tools: [{ name: "draw" }] };
    return settle(requestId, null, { mcpServers: studio ? [server] : [] });
  }
  if (request["subtype"] === "initialize") {
    out({ type: "system", subtype: "init", model });
    const servers = request["mcpServers"];
    studio = servers?.pan ? undefined : servers?.studio;
    return settle(requestId, null, {
      commands: COMMANDS,
      models: MODELS,
      mcp_servers_applied: !!studio,
    });
  }
  if (request["subtype"] === "get_settings") {
    return settle(requestId, null, { applied: { model, effort } });
  }
  if (request["subtype"] === "set_permission_mode") {
    return setMode(requestId, request["mode"]);
  }
  if (request["subtype"] === "set_model") {
    model = request["model"];
    return settle(requestId, null, { model });
  }
  if (request["subtype"] === "apply_flag_settings") {
    effort = request["settings"].effortLevel;
  }
  return settle(requestId, null);
}

function onMessage(message: Json) {
  if (message["type"] === "control_request") {
    onControl(message["request_id"], message["request"]);
  }
  if (message["type"] === "user") {
    onUser(message["message"].content[0].text);
  }
  if (message["type"] === "control_response") {
    replies.get(message["response"].request_id)?.(message["response"].response);
  }
}

if (argv.includes("/usage")) {
  console.log("Current session: 24% used · 46m of 5h · resets 3pm (Asia/Tokyo)");
  console.log(
    "Current week (all models): 10% used · day 7 of 7 · resets Dec 13 at 5pm (Asia/Tokyo)",
  );
  console.log("Current week (Fable): 8% used · resets Dec 13 at 5pm (Asia/Tokyo)");
  process.exit(0);
}

for await (const line of console) {
  if (line.trim()) {
    onMessage(JSON.parse(line));
  }
}
