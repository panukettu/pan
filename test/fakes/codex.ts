/**
 * Just enough of `codex app-server` (JSON-RPC lines) for the driver tests. Turn texts: PERMIT asks to run a
 * command, ASK asks three questions, SETTINGS replies with the model and effort the turns asked for; anything else is echoed. Every reply reports the thread's token usage. Env: FAKE_PID_FILE gets the pid, FAKE_LOG every
 * line received, FAKE_INIT=fail refuses `initialize`.
 */
import { appendFileSync } from "node:fs";

type Json = Record<string, any>;

const env = process.env;
const waiting = new Map<number, (result: Json) => void>();
let seq = 100;
let turn = 0;
const settings = { model: "gpt-fake", effort: "high" };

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

function catalogEntry(model: string) {
  const efforts = ["low", "high"].map((reasoningEffort) => ({ reasoningEffort, description: "" }));
  return { id: model, model, supportedReasoningEfforts: efforts };
}

const RESULTS: Json = {
  initialize: { userAgent: "fake-codex" },
  "model/list": { data: ["gpt-fake", "gpt-other"].map(catalogEntry), nextCursor: null },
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

function onTurn(text: string) {
  turn += 1;
  notify("turn/started", { turn: { id: `turn-${turn}` } });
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
  if (text === "SETTINGS") {
    return say(`${settings.model} ${settings.effort}`);
  }
  return say(`heard: ${text}`);
}

function onRequest(message: Json) {
  if (message["method"] === "initialize" && env["FAKE_INIT"] === "fail") {
    return out({ id: message["id"], error: { message: "initialize refused" } });
  }
  out({ id: message["id"], result: RESULTS[message["method"]] ?? {} });
  if (message["method"] === "turn/start") {
    const { model, effort } = message["params"];
    Object.assign(settings, model ? { model } : {}, effort ? { effort } : {});
    onTurn(message["params"].input[0].text);
  }
  return undefined;
}

if (env["FAKE_PID_FILE"]) {
  await Bun.write(env["FAKE_PID_FILE"], String(process.pid));
}

function onLine(line: string) {
  if (env["FAKE_LOG"]) {
    appendFileSync(env["FAKE_LOG"], `${line}\n`);
  }
  const message: Json = JSON.parse(line);
  if (message["method"] && message["id"] !== undefined) {
    onRequest(message);
  } else if (message["id"] !== undefined) {
    waiting.get(message["id"])?.(message["result"]);
  }
}

for await (const line of console) {
  if (line.trim()) {
    onLine(line);
  }
}
