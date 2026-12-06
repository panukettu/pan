/**
 * Just enough of `agy acp` (an ACP agent on stdio) for the driver tests. Prompt texts: PERMIT asks permission
 * with allow and reject options, PERMIT-NOREJECT with an allow option only, and replies with the outcome;
 * anything else is echoed. New sessions report their model and thought level, every reply the context use. Env: FAKE_PID_FILE gets the pid, FAKE_INIT=fail refuses `initialize`.
 */
import {
  type AgentContext,
  agent,
  ndJsonStream,
  type PermissionOption,
  type SessionConfigOption,
} from "@agentclientprotocol/sdk";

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
    options: [{ value: "gemini-fake", name: "Gemini Fake" }],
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

async function permit(client: AgentContext, sessionId: string, text: string) {
  const response = await client.request("session/request_permission", {
    sessionId,
    toolCall: { toolCallId: "tc-1", title: "rm -rf build", rawInput: { command: "rm -rf build" } },
    options: text === "PERMIT-NOREJECT" ? [ALLOW] : [ALLOW, REJECT],
  });
  const { outcome } = response;
  return outcome.outcome === "selected" ? outcome.optionId : outcome.outcome;
}

async function say(client: AgentContext, sessionId: string, text: string) {
  await client.notify("session/update", {
    sessionId,
    update: { sessionUpdate: "usage_update", used: 42_000, size: 1_000_000 },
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
  .onRequest("initialize", () => {
    if (env["FAKE_INIT"] === "fail") {
      throw new Error("initialize refused");
    }
    return { protocolVersion: 1 };
  })
  .onRequest("session/new", () => ({ sessionId: "s1", configOptions: CONFIG }))
  .onRequest("session/set_mode", () => ({}))
  .onRequest("session/close", () => ({}))
  .onRequest("session/prompt", async ({ client, params }) => {
    const [first] = params.prompt;
    const text = first?.type === "text" ? first.text : "";
    const reply = text.startsWith("PERMIT")
      ? await permit(client, params.sessionId, text)
      : `heard: ${text}`;
    await say(client, params.sessionId, reply);
    return { stopReason: "end_turn" };
  })
  .connect(ndJsonStream(stdout, Bun.stdin.stream()));
