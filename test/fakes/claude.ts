/**
 * Just enough of `claude -p --input-format stream-json --output-format stream-json` for the driver tests.
 * User texts: PERMIT asks to run Bash, ASK asks three questions, ARGS replies with argv, COMPACT reports a
 * compaction first, SUBAGENT has a sub-agent reply and a synthetic one after the main one, SETTINGS replies with the model and
 * effort that `set_model` / `apply_flag_settings` left (model "unknown" is refused); anything else is echoed. Every turn reports
 * a rate limit, and every reply its usage.
 */
import { argv as processArgv, stdout } from "node:process";

type Json = Record<string, any>;

const argv = processArgv.slice(2);
const replies = new Map<string, (response: Json) => void>();
let seq = 0;
let model = "fake-sonnet";
let effort = "high";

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

function onUser(text: string) {
  const window = { utilization: 0.9, resetsAt: 1_900_000_000 };
  out({
    type: "rate_limit_event",
    rate_limit_info: { status: "allowed", unifiedWindows: { five_hour: window } },
  });
  if (text === "PERMIT") {
    return ask({ tool_name: "Bash", input: { command: "rm -rf build" } }, (r) =>
      say(r["behavior"]),
    );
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
  if (text === "SETTINGS") {
    return say(`${model} ${effort}`);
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

function onControl(requestId: string, request: Json) {
  if (request["subtype"] === "initialize") {
    out({ type: "system", subtype: "init", model, effort });
  }
  if (request["subtype"] === "set_model") {
    if (request["model"] === "unknown") {
      return settle(requestId, "unknown model");
    }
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
  console.log("Current session: 24% used · resets 3pm (Asia/Tokyo)");
  process.exit(0);
}

for await (const line of console) {
  if (line.trim()) {
    onMessage(JSON.parse(line));
  }
}
