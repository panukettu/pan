/**
 * Just enough of `claude -p --input-format stream-json --output-format stream-json` for the driver tests.
 * User texts: PERMIT asks to run Bash, ASK asks three questions, ARGS replies with argv, ENV NAME with that env var, COMPACT reports a
 * compaction first, SUBAGENT has a sub-agent reply and a synthetic one after the main one, SETTINGS replies with the model,
 * effort and permission mode the control requests left (bypassPermissions without
 * --allow-dangerously-skip-permissions, as the real CLI does), SKILLS reports one more command, TOOL replies with a Bash
 * call and its usage before asking to run it, LINGER keeps the process running after stdin ends; anything else is echoed. Every turn reports
 * a rate limit, and every reply its usage.
 */
import { readdirSync } from "node:fs";
import { argv as processArgv, env, stdout } from "node:process";

import { draw } from "./studio.ts";

type Json = Record<string, any>;

const CAPABILITIES = ["interrupt_receipt_v1", "interrupt_cancel_queued_v1", "msg_lifecycle_v1"];
const LEGACY = env["FAKE_CLAUDE_LEGACY"] === "1";
const DEFER_INIT = env["FAKE_CLAUDE_DEFER_INIT"] === "1";
const MUTE_SETTINGS = env["FAKE_CLAUDE_MUTE_SETTINGS"] === "1";

interface QueuedSteer {
  text: string;
  uuid: string | undefined;
}

interface SayOptions {
  sidechain?: Json[];
  uuids?: string[] | undefined;
  subtype?: string;
  isError?: boolean;
}

interface HeldTurn {
  uuid: string | undefined;
  mode: "hold" | "permit" | "queued-send";
  steers: QueuedSteer[];
}

const argv = processArgv.slice(2);
const replies = new Map<string, (response: Json) => void>();
let seq = 0;
let model = argv.includes("--model") ? argv[argv.indexOf("--model") + 1]! : "fake-sonnet";
let effort = "high";
let mode = startMode();
let studio: Json | undefined;
let initSent = false;
let held: HeldTurn | null = null;

const pluginDir = argv.includes("--plugin-dir") ? argv[argv.indexOf("--plugin-dir") + 1]! : null;
const PLUGIN_COMMANDS = pluginDir
  ? readdirSync(`${pluginDir}/skills`).map((name) => ({
      name: `pan:${name}`,
      description: "",
      argumentHint: "",
    }))
  : [];

const COMMANDS = [
  ...PLUGIN_COMMANDS,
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

function emitInit() {
  initSent = true;
  out({
    type: "system",
    subtype: "init",
    model,
    ...(LEGACY ? {} : { capabilities: CAPABILITIES }),
  });
}

function lifecycle(commandUuid: string | undefined, state: string) {
  if (LEGACY || !commandUuid) {
    return;
  }
  out({
    type: "command_lifecycle",
    command_uuid: commandUuid,
    state,
    uuid: `lc-${++seq}`,
  });
}

function sayResult(text: string, options: SayOptions = {}) {
  const { sidechain = [], uuids, subtype = "success", isError = false } = options;
  seq += 1;
  const id = `msg-${seq}`;
  if (!isError) {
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
  }
  sidechain.forEach(out);
  out({
    type: "result",
    subtype,
    is_error: isError,
    result: text,
    ...(isError ? { errors: [text] } : {}),
    modelUsage: MODEL_USAGE,
    total_cost_usd: 0.14,
    ...(uuids ? { user_message_uuids: uuids } : {}),
  });
}

function say(text: string, sidechain: Json[] = [], uuids?: string[]) {
  sayResult(text, { sidechain, uuids });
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

function bashCall(command: string) {
  const input = { command };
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
  return `toolu_${seq}`;
}

function useTool() {
  bashCall("ls");
  ask({ tool_name: "Bash", input: { command: "ls" } }, (r) => say(r["behavior"]));
}

function bashResult(command: string, result: Json | string, isError?: boolean) {
  const id = bashCall(command);
  const content = typeof result === "string" ? result : result["stdout"];
  out({
    type: "user",
    parent_tool_use_id: null,
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }],
    },
    tool_use_result: result,
  });
}

function bashResults() {
  const completed = {
    stdout: "passed",
    stderr: "",
    interrupted: false,
    isImage: false,
    noOutputExpected: false,
  };
  bashResult("cd /work && bun test test/x.test.ts 2>&1", completed, false);
  bashResult("bun run build", "Error: Exit code 17\nCompilation failed", true);
  for (const flags of [
    { interrupted: true },
    { backgroundTaskId: "task-1", backgroundOutputPath: "/tmp/output" },
    { backgroundedByUser: true },
    { timedOutAfterMs: 2000 },
    { hiddenRunFailure: false },
    { returnCodeInterpretation: "no matches" },
  ]) {
    bashResult("bun test", { ...completed, ...flags }, false);
  }
  bashResult("bun test", completed);
  bashResult("bun test", { exitCode: 0 }, false);
  bashResult("bun run build", "Error: Permission denied", true);
  bashResult("bun run build", "Error: Exit code 2oops", true);
  say("finished");
}

function finishSplit(firstUuid: string | undefined, steer: QueuedSteer, errorMaxTurns: boolean) {
  if (errorMaxTurns) {
    sayResult("max turns reached", {
      uuids: firstUuid ? [firstUuid] : undefined,
      subtype: "error_max_turns",
      isError: true,
    });
  } else {
    say("first-half", [], firstUuid ? [firstUuid] : undefined);
  }
  lifecycle(firstUuid, "completed");
  setTimeout(() => {
    lifecycle(steer.uuid, "started");
    say(`steered-next: ${steer.text}`, [], steer.uuid ? [steer.uuid] : undefined);
    lifecycle(steer.uuid, "completed");
  }, 15);
}

function finishPair(firstUuid: string | undefined, steers: QueuedSteer[]) {
  say("first-half", [], firstUuid ? [firstUuid] : undefined);
  lifecycle(firstUuid, "completed");
  setTimeout(() => {
    for (const s of steers) {
      lifecycle(s.uuid, "started");
    }
    say(
      `steered-pair: ${steers.map((s) => s.text).join("+")}`,
      [],
      steers.flatMap((s) => (s.uuid ? [s.uuid] : [])),
    );
    for (const s of steers) {
      lifecycle(s.uuid, "completed");
    }
  }, 15);
}

function finishSteer(firstUuid: string | undefined, text: string, uuid: string | undefined) {
  if (text === "SPLIT" || text === "MAX-TURNS") {
    finishSplit(firstUuid, { text, uuid }, text === "MAX-TURNS");
    return;
  }
  lifecycle(uuid, "started");
  lifecycle(uuid, "completed");
  const blockedUuids = firstUuid ? [firstUuid] : undefined;
  const foldedUuids = [firstUuid, uuid].filter((u): u is string => Boolean(u));
  const uuids = text === "HOOK-BLOCK" ? blockedUuids : foldedUuids;
  say(text === "HOOK-BLOCK" ? "only-first" : `steered: ${text}`, [], uuids);
  lifecycle(firstUuid, "completed");
}

function onSteer(text: string, uuid: string | undefined) {
  const active = held;
  if (!active) {
    return;
  }
  lifecycle(uuid, "queued");
  if (
    active.mode === "permit" ||
    text === "WAIT-INTERRUPT" ||
    text === "RACED-INT" ||
    text === "PAIR-1"
  ) {
    active.steers.push({ text, uuid });
    if (text === "RACED-INT") {
      sayResult("first-done", { uuids: active.uuid ? [active.uuid] : undefined });
      lifecycle(active.uuid, "completed");
    }
    return;
  }
  held = null;
  if (text === "PAIR-2") {
    finishPair(active.uuid, [...active.steers, { text, uuid }]);
    return;
  }
  finishSteer(active.uuid, text, uuid);
}

function permitHold(uuid: string | undefined) {
  held = { uuid, mode: "permit", steers: [] };
  ask({ tool_name: "Bash", input: { command: "rm -rf build" } }, (r) => {
    const active = held;
    held = null;
    const steers = active?.steers ?? [];
    for (const s of steers) {
      lifecycle(s.uuid, "started");
      lifecycle(s.uuid, "completed");
    }
    const suffix = steers.length ? `+${steers.map((s) => s.text).join("+")}` : "";
    say(`${r["behavior"]}${suffix}`);
    lifecycle(uuid, "completed");
  });
}

function dispatchSpecial(text: string, uuid: string | undefined): boolean {
  if (text === "LINGER") {
    setInterval(() => {}, 1000);
  }
  if (text === "HOLD") {
    held = { uuid, mode: "hold", steers: [] };
    return true;
  }
  if (text === "PERMIT-HOLD") {
    permitHold(uuid);
    return true;
  }
  if (text === "DRAW") {
    void drawTurn();
    return true;
  }
  if (text === "PERMIT") {
    ask({ tool_name: "Bash", input: { command: "rm -rf build" } }, (r) => say(r["behavior"]));
    return true;
  }
  if (text === "TOOL") {
    useTool();
    return true;
  }
  if (text === "ASK") {
    ask({ tool_name: "AskUserQuestion", input: { questions: QUESTIONS } }, (r) =>
      say(JSON.stringify(r["updatedInput"].answers)),
    );
    return true;
  }
  return false;
}

function onUser(message: Json) {
  const text: string = message["message"].content[0].text;
  const uuid = typeof message["uuid"] === "string" ? message["uuid"] : undefined;
  if (held && message["priority"] === "next") {
    return onSteer(text, uuid);
  }
  lifecycle(uuid, "queued");
  if (text === "CANCEL-QUEUED-SEND") {
    held = { uuid, mode: "queued-send", steers: [] };
    return;
  }
  lifecycle(uuid, "started");
  if (!initSent) {
    emitInit();
  }
  const window = { utilization: 0.9, resetsAt: 1_900_000_000 };
  out({
    type: "rate_limit_event",
    rate_limit_info: { status: "allowed", unifiedWindows: { five_hour: window } },
  });
  if (dispatchSpecial(text, uuid)) {
    return;
  }
  if (text === "BASH-RESULTS") {
    return bashResults();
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

function onInterrupt(requestId: string, request: Json) {
  const active = held;
  held = null;
  if (!active) {
    return settle(requestId, null, { still_queued: [] });
  }
  if (active.mode === "queued-send") {
    const cancelled = active.uuid ? [active.uuid] : [];
    lifecycle(active.uuid, "cancelled");
    return settle(requestId, null, { still_queued: [], cancelled });
  }
  const raced = active.steers.some((s) => s.text === "RACED-INT");
  const cancelQueued = request["cancel_queued"] === true && !LEGACY;
  const steerUuids = active.steers.flatMap((s) => (s.uuid ? [s.uuid] : []));
  if (cancelQueued) {
    for (const s of active.steers) {
      lifecycle(s.uuid, "cancelled");
    }
    settle(requestId, null, { still_queued: [], cancelled: steerUuids });
  } else {
    settle(requestId, null, { still_queued: steerUuids });
    for (const s of active.steers) {
      setTimeout(() => {
        lifecycle(s.uuid, "started");
        say(`zombie: ${s.text}`);
        lifecycle(s.uuid, "completed");
      }, 15);
    }
  }
  if (!raced) {
    sayResult("interrupted", { subtype: "error_during_execution", isError: true });
    lifecycle(active.uuid, "cancelled");
  }
}

function onControl(requestId: string, request: Json) {
  if (request["subtype"] === "mcp_status") {
    const server = { name: "studio", status: "connected", tools: [{ name: "draw" }] };
    return settle(requestId, null, { mcpServers: studio ? [server] : [] });
  }
  if (request["subtype"] === "initialize") {
    if (!DEFER_INIT) {
      emitInit();
    }
    const servers = request["mcpServers"];
    studio = servers?.pan ? undefined : servers?.studio;
    return settle(requestId, null, {
      commands: COMMANDS,
      models: MODELS,
      mcp_servers_applied: !!studio,
    });
  }
  if (request["subtype"] === "interrupt") {
    return onInterrupt(requestId, request);
  }
  if (request["subtype"] === "get_settings") {
    if (MUTE_SETTINGS) {
      return undefined;
    }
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
    onUser(message);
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
