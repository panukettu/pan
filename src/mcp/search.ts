import { isProvider } from "../shared/modes.ts";
import { renderAround, renderTranscript } from "../shared/text.ts";
import { messagesWith } from "../shared/transcript-search.ts";
import type { Item, TranscriptHit } from "../types.ts";
import type { ToolContext, ToolDef } from "./tools.ts";

function hitLines({ sessionId, kind, at, cwd, title, excerpt }: TranscriptHit) {
  const time = at ? new Date(at).toISOString() : "-";
  return `${[sessionId, kind, time, cwd, title].join("\t")}\n  ${excerpt}`;
}

function providerOf(value: unknown) {
  if (value === undefined) {
    return {};
  }
  if (typeof value !== "string" || !isProvider(value)) {
    throw new Error("provider must be claude, codex or agy");
  }
  return { provider: value };
}

async function search(ctx: ToolContext, args: Record<string, unknown>) {
  const { query, cwd, limit } = args;
  const hits = await ctx.api.searchTranscripts({
    query: typeof query === "string" ? query : "",
    ...providerOf(args["provider"]),
    ...(typeof cwd === "string" && cwd ? { cwd } : {}),
    ...(typeof limit === "number" ? { limit } : {}),
  });
  return hits.map(hitLines).join("\n") || "No messages contain that text.";
}

/** The transcript's end, or with `around` the conversation on both sides of the first message holding it. */
export function readTranscript(items: Item[], maxChars: number, around: string) {
  if (!around) {
    return renderTranscript(items, maxChars);
  }
  const [message] = messagesWith(items, around);
  if (!message) {
    throw new Error("no message in that session contains the `around` text");
  }
  return renderAround(items, items.indexOf(message), maxChars);
}

export const SEARCH_TOOL: ToolDef = {
  name: "search_transcripts",
  description:
    "Find a literal phrase (any case) in the user and agent messages of every listed Claude, Codex and Agy session, running or saved. Each hit is a line `session id, speaker, time, folder, title` (tab-separated, newest session first, up to 3 per session) followed by an excerpt. To read the conversation around a hit, call read_session with that session id and the excerpt as `around`.",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", minLength: 2 },
      provider: { type: "string", enum: ["claude", "codex", "agy"] },
      cwd: { type: "string", description: "Only sessions in this folder (absolute path)." },
      limit: { type: "integer", minimum: 1, description: "Most hits returned (default 40)." },
    },
    required: ["query"],
  },
  run: search,
};
