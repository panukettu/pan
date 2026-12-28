/**
 * Just enough of `agy acp` (an ACP agent on stdio) for the driver tests. Prompt texts: PERMIT asks permission
 * with allow and reject options, PERMIT-NOREJECT with an allow option only, and replies with the outcome;
 * SETTINGS replies with the config options' current values and the mode, OPEN_META with the last open's metadata.
 * Anything else is echoed. New sessions report commands, model and thought level. Replies report context use.
 * Env: FAKE_PID_FILE gets the pid, FAKE_INIT=fail refuses `initialize`.
 */
import {
  type AgentContext,
  type AvailableCommand,
  agent,
  ndJsonStream,
  type McpServer,
  type PermissionOption,
  type SessionConfigOption,
} from "@agentclientprotocol/sdk";

import { draw } from "./studio.ts";

let studio: McpServer | undefined;
const env = process.env;
const ALLOW: PermissionOption = { optionId: "allow", name: "Allow", kind: "allow_once" };
const REJECT: PermissionOption = { optionId: "reject", name: "Reject", kind: "reject_once" };
const CONFIG: SessionConfigOption[] = [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "gemini-fake",
    options: [
      { value: "gemini-fake", name: "Gemini Fake" },
      { value: "gemini-other", name: "Gemini Other" },
    ],
  },
  {
    id: "thinking",
    name: "Thinking",
    category: "thought_level",
    type: "select",
    currentValue: "high",
    options: [
      { value: "low", name: "Low" },
      { value: "high", name: "High" },
    ],
  },
];

let mode = "";
let openMeta = "null";
let capabilities = "null";

const COMMANDS: AvailableCommand[] = [
  { name: "goal", description: "Set a goal", input: { hint: "<goal>" } },
  { name: "compact", description: "Compact the conversation" },
];

function current() {
  return [...CONFIG.map((o) => (o.type === "select" ? o.currentValue : "")), mode].join(" ");
}

function setOption(configId: string, value: string) {
  const option = CONFIG.find((o) => o.id === configId);
  if (option?.type !== "select" || !option.options.some((o) => "value" in o && o.value === value)) {
    throw new Error(`no ${configId} ${value}`);
  }
  option.currentValue = value;
  return { configOptions: CONFIG };
}

async function permit(client: AgentContext, sessionId: string, text: string) {
  const response = await client.request("session/request_permission", {
    sessionId,
    toolCall: { toolCallId: "tc-1", title: "rm -rf build", rawInput: { command: "rm -rf build" } },
    options: text === "PERMIT-NOREJECT" ? [ALLOW] : [ALLOW, REJECT],
  });
  const { outcome } = response;
  return outcome.outcome === "selected" ? outcome.optionId : outcome.outcome;
}

async function ask(client: AgentContext, sessionId: string, multiple: boolean) {
  const items = {
    type: "string",
    oneOf: [
      { const: "1", title: "Alpha" },
      { const: "2", title: "Beta" },
    ],
  };
  const q1 = multiple
    ? { type: "array", title: "Pick several", items }
    : { ...items, title: "Pick one" };
  const response = await client.request("elicitation/create", {
    sessionId,
    toolCallId: "call_1",
    mode: "form",
    message: "The agent has a question.",
    requestedSchema: {
      type: "object",
      properties: {
        q1,
        q1_other: {
          type: "string",
          title: "Other",
          description: "Optional free-form answer to: Pick one",
        },
      },
    },
  });
  return JSON.stringify(response);
}

async function drawTurn(client: AgentContext, sessionId: string) {
  if (
    !studio ||
    !("type" in studio) ||
    studio.type !== "http" ||
    studio.name !== "studio" ||
    mode !== "plan"
  ) {
    return "missing isolated studio configuration";
  }
  const { outcome } = await client.request("session/request_permission", {
    sessionId,
    toolCall: {
      toolCallId: "draw1",
      name: "call_mcp_tool",
      title: "MCP Tool call",
      rawInput: { ServerName: "studio", ToolName: "draw", Arguments: {} },
    },
    options: [ALLOW, REJECT],
  });
  if (outcome.outcome !== "selected" || outcome.optionId !== "allow") {
    return "draw denied";
  }
  const headers = Object.fromEntries(studio.headers.map(({ name, value }) => [name, value]));
  const result = await draw({ type: "http", url: studio.url, headers });
  return `${JSON.parse(openMeta).antigravity.systemPrompt.append} ${result}`;
}

async function reply(client: AgentContext, sessionId: string, text: string) {
  if (text === "DRAW") {
    return drawTurn(client, sessionId);
  }
  if (text === "PLAN") {
    await client.notify("session/update", {
      sessionId,
      update: {
        sessionUpdate: "plan",
        entries: ["Design", "Verify"].map((content) => ({
          content,
          priority: "high" as const,
          status: "completed" as const,
        })),
      },
    });
  }
  if (text === "CAPABILITIES") {
    return capabilities;
  }
  if (text === "ASK" || text === "ASK-MANY") {
    return ask(client, sessionId, text === "ASK-MANY");
  }
  if (text === "OPEN_META") {
    return openMeta;
  }
  if (text.startsWith("PERMIT")) {
    return permit(client, sessionId, text);
  }
  return text === "SETTINGS" ? current() : `heard: ${text}`;
}

async function say(client: AgentContext, sessionId: string, text: string) {
  await client.notify("session/update", {
    sessionId,
    update: {
      sessionUpdate: "usage_update",
      used: 42_000,
      size: 1_000_000,
      cost: { currency: "USD", amount: 0.23 },
    },
  });
  const half = Math.ceil(text.length / 2);
  for (const part of [text.slice(0, half), text.slice(half)]) {
    await client.notify("session/update", {
      sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: part } },
    });
  }
}

if (env["FAKE_PID_FILE"]) {
  await Bun.write(env["FAKE_PID_FILE"], String(process.pid));
}

const stdout = new WritableStream<Uint8Array>({
  write: (chunk) => {
    process.stdout.write(chunk);
  },
});

agent({ name: "fake-agy" })
  .onRequest("initialize", ({ params }) => {
    capabilities = JSON.stringify(params.clientCapabilities);
    if (env["FAKE_INIT"] === "fail") {
      throw new Error("initialize refused");
    }
    const _meta = { antigravity: { systemPrompt: { append: true } } };
    return {
      protocolVersion: 1,
      agentCapabilities: {
        _meta,
        mcpCapabilities: { http: process.argv.includes("--process-per-session") },
      },
    };
  })
  .onRequest("session/new", async ({ client, params }) => {
    if (env["FAKE_AGY_HOME"]) {
      const index = process.argv.indexOf("--gemini-dir");
      const dir = process.argv[index + 1];
      if (index < 0 || !dir) {
        throw new Error("Missing isolated agy directory");
      }
      await Bun.write(`${dir}/conversation`, JSON.stringify(params.mcpServers));
      await Bun.write(env["FAKE_AGY_HOME"], dir);
      if (env["FAKE_AGY_OPEN"] === "stall") {
        await Bun.sleep(2000);
      }
      if (env["FAKE_AGY_OPEN"] === "unauthenticated") {
        throw new Error(`Authentication required ${JSON.stringify(params.mcpServers)}`);
      }
    }
    studio = params.mcpServers.length === 1 ? params.mcpServers[0] : undefined;
    openMeta = JSON.stringify(params._meta ?? null);
    setTimeout(() => {
      const update = { sessionUpdate: "available_commands_update", availableCommands: COMMANDS };
      void client.notify("session/update", { sessionId: "s1", update });
    }, 10);
    return { sessionId: "s1", configOptions: CONFIG };
  })
  .onRequest("session/resume", ({ params }) => {
    openMeta = JSON.stringify(params._meta ?? null);
    return { configOptions: CONFIG };
  })
  .onRequest("session/set_mode", ({ params }) => {
    mode = params.modeId;
    return {};
  })
  .onRequest("session/set_config_option", ({ params }) =>
    setOption(params.configId, String(params.value)),
  )
  .onRequest("session/close", () => ({}))
  .onRequest("session/prompt", async ({ client, params }) => {
    const [first] = params.prompt;
    const text = first?.type === "text" ? first.text : "";
    await say(client, params.sessionId, await reply(client, params.sessionId, text));
    return { stopReason: "end_turn" };
  })
  .connect(ndJsonStream(stdout, Bun.stdin.stream()));
