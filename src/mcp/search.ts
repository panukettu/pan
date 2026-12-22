import { isProvider } from "../shared/modes.ts";
import { renderAround, renderTail } from "../shared/text.ts";
import { optionalInt } from "../shared/wire.ts";
import type { Item, TranscriptHit } from "../types.ts";
import type { ToolContext, ToolDef } from "./tools.ts";

function hitLines({ sessionId, kind, at, cwd, title, excerpt }: TranscriptHit) {
  const time = at ? new Date(at).toISOString() : "-";
  return `${[sessionId, kind, time, cwd, title].join("\t")}\n  ${excerpt}`;
}

function providerOf(value: unknown) {
  if (value === undefined || value === null) {
    return {};
  }
  if (typeof value !== "string" || !isProvider(value)) {
    throw new Error("provider must be claude, codex or agy");
  }
  return { provider: value };
}

async function search(ctx: ToolContext, args: Record<string, unknown>) {
  const { query, cwd } = args;
  const limit = optionalInt(args["limit"], "limit", 1);
  const hits = await ctx.api.searchTranscripts({
    query: typeof query === "string" ? query : "",
    ...providerOf(args["provider"]),
    ...(typeof cwd === "string" && cwd ? { cwd } : {}),
    ...(limit !== undefined ? { limit } : {}),
  });
  return hits.map(hitLines).join("\n") || "No messages contain that text.";
}

function aroundPattern(value: unknown) {
  if (typeof value !== "string" || /^(?:\s|…|\.{3})*$/u.test(value)) {
    throw new Error("around must contain searchable text");
  }
  const phrase = value.trim().replace(/^…|…$/gu, "").trim();
  return new RegExp(
    phrase
      .split(/\s+/u)
      .map((part) => RegExp.escape(part))
      .join(String.raw`\s+`),
    "iu",
  );
}

/** Match a one-line search excerpt against the original text to keep its actual character offsets. */
export function readTranscript(items: Item[], maxChars: number, around: unknown) {
  if (around === undefined || around === null) {
    return renderTail(items, maxChars);
  }
  const pattern = aroundPattern(around);
  for (const [index, item] of items.entries()) {
    const match =
      item.kind === "user" || item.kind === "assistant" ? pattern.exec(item.text) : null;
    if (match) {
      return renderAround(
        items,
        { index, start: match.index, end: match.index + match[0].length },
        maxChars,
      );
    }
  }
  throw new Error("no message in that session contains the `around` text");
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
