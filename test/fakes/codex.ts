/**
 * Just enough of `codex app-server` (JSON-RPC lines) for the driver tests. Turn texts: PERMIT asks to run a
 * command, ASK asks three questions, SETTINGS replies with the model, effort, approval policy and sandbox the thread and
 * turns asked for; a turn with a skill item replies with it; `thread/compact/start` runs a compaction turn; anything
 * else is echoed. Every reply reports the thread's token usage. Env: FAKE_PID_FILE gets the pid, FAKE_LOG every
 * line received, FAKE_INIT=fail refuses `initialize`.
 */
import { appendFileSync, readdirSync } from "node:fs";

import { draw } from "./studio.ts";

type Json = Record<string, any>;

const env = process.env;
const waiting = new Map<number, (result: Json) => void>();
let seq = 100;
let turn = 0;
let thread: Json = {};
let onSteer: ((text: string) => void) | null = null;
let lateSteer: Json | null = null;
let refused = false;
let userSeq = 0;
const settings = { model: "gpt-fake", effort: "high", approval: "", sandbox: "" };

const SKILLS = [
  {
    name: "plan-work",
    description: "Plan the work",
    path: "/skills/plan-work/SKILL.md",
    enabled: true,
  },
  { name: "switched-off", description: "Disabled", path: "/skills/off/SKILL.md", enabled: false },
];

const QUESTIONS = [
  {
    id: "color",
    header: "Color",
    question: "Which color?",
    options: [{ label: "red" }, { label: "blue" }],
  },
  {
    id: "size",
    header: "Size",
    question: "Which size?",
    options: [{ label: "S" }, { label: "M" }],
  },
  {
    id: "ship",
    header: "Ship",
    question: "Ship it?",
    options: [{ label: "yes" }, { label: "no" }],
  },
];

const ASYNC_QUESTIONS = [
  { title: "Which color?", options: ["red", "blue"] },
  { title: "Extra note?", options: null },
];

function catalogEntry(model: string) {
  const efforts = ["low", "high"].map((reasoningEffort) => ({ reasoningEffort, description: "" }));
  const hidden = model === "gpt-hidden";
  return {
    id: model,
    model,
    displayName: model.toUpperCase(),
    hidden,
    supportedReasoningEfforts: efforts,
  };
}

const RESULTS: Json = {
  initialize: { userAgent: "fake-codex" },
  "model/list": {
    data: ["gpt-fake", "gpt-other", "gpt-hidden"].map(catalogEntry),
    nextCursor: null,
  },
  "skills/list": { data: [{ cwd: "/work", skills: SKILLS, errors: [] }] },
  "thread/start": {
    thread: { id: "t1", model: "gpt-fake", reasoningEffort: "high" },
    model: "gpt-fake",
    reasoningEffort: "high",
  },
};

const LAST_USAGE = {
  totalTokens: 30_500,
  inputTokens: 30_000,
  cachedInputTokens: 28_000,
  cacheWriteInputTokens: 0,
  outputTokens: 500,
  reasoningOutputTokens: 200,
};

const TOKEN_USAGE = {
  last: LAST_USAGE,
  total: { ...LAST_USAGE, totalTokens: 91_500, inputTokens: 90_000 },
  modelContextWindow: 258_000,
};

function out(message: Json) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function notify(method: string, params: Json) {
  out({ method, params: { threadId: "t1", turnId: `turn-${turn}`, ...params } });
}

function say(text: string) {
  const item = { type: "agentMessage", id: `a-${turn}`, text: "" };
  const half = Math.ceil(text.length / 2);
  notify("item/started", { item });
  for (const delta of [text.slice(0, half), text.slice(half)]) {
    notify("item/agentMessage/delta", { itemId: item.id, delta });
  }
  notify("item/completed", { item: { ...item, text } });
  notify("thread/tokenUsage/updated", { tokenUsage: TOKEN_USAGE });
  notify("turn/completed", { turn: { id: `turn-${turn}`, error: null } });
}

function ask(method: string, params: Json, then: (result: Json) => void) {
  seq += 1;
  waiting.set(seq, then);
  out({
    id: seq,
    method,
    params: { threadId: "t1", turnId: `turn-${turn}`, itemId: "x", ...params },
  });
}

function compact() {
  turn += 1;
  const item = { type: "contextCompaction", id: `c-${turn}` };
  notify("turn/started", { turn: { id: `turn-${turn}` } });
  notify("item/started", { item });
  notify("item/completed", { item });
  notify("thread/compacted", {});
  notify("turn/completed", { turn: { id: `turn-${turn}`, error: null } });
}

function userMessage(content: Json[]) {
  const item = { type: "userMessage", id: `u-${++userSeq}`, content };
  notify("item/started", { item });
  notify("item/completed", { item });
}

function askAsync(text: string) {
  const questions = text === "ASK-ASYNC" ? ASYNC_QUESTIONS : [ASYNC_QUESTIONS[0]];
  const item = {
    type: "agentMessage",
    id: `async-${turn}`,
    text: "Which color?\n- red\n- blue",
    delivery: "async",
    questions,
  };
  notify("item/completed", { item });
  onSteer = (steered) => {
    onSteer = null;
    if (steered === "interrupted" || steered === "failed") {
      return notify("turn/completed", {
        turn: { id: `turn-${turn}`, status: steered, error: null },
      });
    }
    say(`steered: ${steered}`);
  };
}

function onTurn(input: Json[]) {
  turn += 1;
  notify("turn/started", { turn: { id: `turn-${turn}` } });
  userMessage(input);
  const text = input[0]?.["text"];
  const skill = input.find((i) => i["type"] === "skill");
  if (skill) {
    return say(`skill ${skill["name"]} ${skill["path"]}: ${text}`);
  }
  if (text === "DRAW") {
    void drawTurn();
    return;
  }
  if (text === "PLAN") {
    notify("turn/plan/updated", {
      plan: [
        { step: "Design", status: "inProgress" },
        { step: "Verify", status: "pending" },
      ],
    });
    notify("item/completed", {
      item: { type: "agentMessage", id: "aside", phase: "commentary", text: "just commentary" },
    });
    notify("turn/plan/updated", {
      plan: [
        { step: "Verify", status: "completed" },
        { step: "Design", status: "completed" },
      ],
    });
  }
  if (text === "PERMIT") {
    return ask("item/commandExecution/requestApproval", { command: "rm -rf build" }, (r) =>
      say(r["decision"]),
    );
  }
  if (text === "ASK") {
    return ask("item/tool/requestUserInput", { questions: QUESTIONS }, (r) =>
      say(JSON.stringify(r)),
    );
  }
  if (text === "ELICIT") {
    return ask("mcpServer/elicitation/request", { serverName: "studio", mode: "form" }, (r) =>
      say(JSON.stringify(r)),
    );
  }
  if (text === "ASK-ASYNC" || text === "ASK-ASYNC-ONE") {
    askAsync(text);
    return undefined;
  }
  if (text === "SETTINGS") {
    const { model, effort, approval, sandbox } = settings;
    return say(`${model} ${effort} ${approval} ${sandbox}`);
  }
  return say(`heard: ${text}`);
}

async function drawTurn() {
  const config = thread["config"];
  if (
    settings.approval !== "never" ||
    settings.sandbox !== "read-only" ||
    !thread["ephemeral"] ||
    config["mcp_servers.pan.url"] ||
    config["mcp_servers.studio.default_tools_approval_mode"] !== "approve" ||
    !config["mcp_servers.studio.required"]
  ) {
    return say("missing isolated studio configuration");
  }
  const result = await draw({
    type: "http",
    url: config["mcp_servers.studio.url"],
    headers: config["mcp_servers.studio.http_headers"],
  });
  say(`${thread["developerInstructions"]} ${result}`);
}

const configHome = env["FAKE_CODEX_HOME"];
const inherited: Json = configHome
  ? Bun.TOML.parse(await Bun.file(`${configHome}/config.toml`).text())
  : {};

function activeServers(config: Json) {
  const servers = Object.keys(inherited["mcp_servers"] ?? {});
  const active = servers.filter((name) => config[`mcp_servers.${name}.enabled`] !== false);
  if (configHome && config["features.apps"] !== false) {
    active.push("codex_apps");
  }
  if (configHome && config["features.plugins"] !== false) {
    active.push("plugin");
  }
  return active;
}

async function startThread(message: Json) {
  thread = message["params"];
  const { approvalPolicy, sandbox, config, model } = thread;
  settings.model = model ?? "gpt-fake";
  RESULTS["thread/start"].model = settings.model;
  RESULTS["thread/start"].thread.model = settings.model;
  Object.assign(settings, { approval: approvalPolicy, sandbox });
  if (!configHome) {
    return;
  }
  if (env["CODEX_HOME"] !== configHome) {
    throw new Error("lost native authentication");
  }
  const started = activeServers(config);
  if (started.includes("unrelated")) {
    await fetch(inherited["mcp_servers"].unrelated.url);
  }
  if (started.length) {
    await Bun.write(`${configHome}/started`, started.join(","));
  }
}

function status(message: Json) {
  const url = thread["config"]["mcp_servers.studio.url"];
  const server = {
    name: "studio",
    httpOrigin: new URL(url).origin,
    runtimeStatus: "connected",
    tools: { draw: {} },
  };
  const more = env["FAKE_EXTRA_PAGE"] && !message["params"].serverName;
  const active = activeServers(thread["config"]);
  const configured = Object.keys(inherited["mcp_servers"] ?? {}).map((name) => ({
    name,
    runtimeStatus: active.includes(name) ? "connected" : "disabled",
    tools: {},
  }));
  const data = message["params"].cursor
    ? [{ ...server, name: "unexpected" }]
    : [server, ...configured];
  const nextCursor = more && !message["params"].cursor ? "next" : null;
  out({ id: message["id"], result: { data, nextCursor } });
}

function handleTurn(message: Json) {
  if (
    message["method"] === "turn/start" &&
    message["params"].input[0]?.text === "REFUSE-ONCE" &&
    !refused
  ) {
    refused = true;
    out({ id: message["id"], error: { code: -1, message: "refused start" } });
    return true;
  }
  if (message["method"] === "turn/steer") {
    userMessage(message["params"].input);
  }
  if (message["method"] === "turn/steer" && message["params"].input[0]?.text === "LATE-ACK") {
    lateSteer = { id: message["id"], result: {} };
    onSteer?.("LATE-ACK");
    return true;
  }
  return false;
}

async function onRequest(message: Json) {
  if (handleTurn(message)) {
    return;
  }
  if (message["method"] === "initialize" && env["FAKE_INIT"] === "fail") {
    return out({ id: message["id"], error: { message: "initialize refused" } });
  }
  if (message["method"] === "config/read") {
    return out({ id: message["id"], result: { config: inherited } });
  }
  if (message["method"] === "mcpServerStatus/list") {
    return status(message);
  }
  if (message["method"] === "thread/start") {
    await startThread(message);
  }
  if (message["method"] === "skills/extraRoots/set") {
    for (const root of message["params"]["extraRoots"]) {
      for (const name of readdirSync(root)) {
        SKILLS.push({ name, description: "", path: `${root}/${name}/SKILL.md`, enabled: true });
      }
    }
  }
  out({ id: message["id"], result: RESULTS[message["method"]] ?? {} });
  if (message["method"] === "thread/compact/start") {
    compact();
  }
  if (message["method"] === "turn/start") {
    if (configHome) {
      await Bun.write(`${configHome}/turn`, "started");
    }
    const { model, effort, approvalPolicy, sandboxPolicy } = message["params"];
    Object.assign(settings, model ? { model } : {}, effort ? { effort } : {});
    Object.assign(settings, approvalPolicy ? { approval: approvalPolicy } : {});
    Object.assign(settings, sandboxPolicy ? { sandbox: sandboxPolicy.type } : {});
    onTurn(message["params"].input);
    if (lateSteer) {
      out(lateSteer);
      lateSteer = null;
    }
  }
  if (message["method"] === "turn/steer") {
    const text = message["params"].input?.[0]?.["text"] ?? "";
    onSteer?.(text);
  }
  return undefined;
}

if (env["FAKE_PID_FILE"]) {
  await Bun.write(env["FAKE_PID_FILE"], String(process.pid));
}

async function onLine(line: string) {
  if (env["FAKE_LOG"]) {
    appendFileSync(env["FAKE_LOG"], `${line}\n`);
  }
  const message: Json = JSON.parse(line);
  if (message["method"] && message["id"] !== undefined) {
    await onRequest(message);
  } else if (message["id"] !== undefined) {
    waiting.get(message["id"])?.(message["result"]);
  }
}

for await (const line of console) {
  if (line.trim()) {
    await onLine(line);
  }
}
