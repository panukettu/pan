import path from "node:path";

import { agentsOf, callerCwd, requiredString, START_AGENTS_PROP, type ToolDef } from "./tools.ts";

const arenaId = { type: "string", description: "The id returned by start_arena." };

export const ARENA_TOOLS: ToolDef[] = [
  {
    name: "start_arena",
    description:
      "Run the same prompt in separate Git worktrees. Results stay blind until picked or stopped. Use read_arena to compare.",
    inputSchema: {
      type: "object",
      properties: {
        agents: {
          ...START_AGENTS_PROP,
          minItems: 2,
          description: "Two or more contestants. Profiles may repeat.",
        },
        prompt: { type: "string" },
        cwd: { type: "string" },
      },
      required: ["agents", "prompt"],
    },
    run: async (ctx, args) => {
      const base = await callerCwd(ctx);
      const cwd = typeof args["cwd"] === "string" ? path.resolve(base, args["cwd"]) : base;
      return JSON.stringify(
        await ctx.api.arena({
          action: "start",
          cwd,
          agents: await agentsOf(ctx, args),
          prompt: requiredString(args["prompt"], "prompt"),
          parentId: ctx.self,
        }),
      );
    },
  },
  {
    name: "read_arena",
    description:
      "Compare states, final replies and diffs by letter. Omit arena_id to list this session’s open arenas.",
    inputSchema: { type: "object", properties: { arena_id: arenaId } },
    run: async ({ api, self }, args) => {
      if (args["arena_id"] === undefined) {
        return JSON.stringify(await api.arenas(self));
      }
      const id = requiredString(args["arena_id"], "arena_id");
      return JSON.stringify(await api.arena({ action: "read", id, callerId: self }));
    },
  },
  {
    name: "pick_arena",
    description:
      "After all contestants settle, reveal them and keep the chosen session and branch without merging. Pass null for no winner.",
    inputSchema: {
      type: "object",
      properties: {
        arena_id: arenaId,
        winner: { type: ["string", "null"], description: "Contestant letter or null." },
      },
      required: ["arena_id", "winner"],
    },
    run: async ({ api, self }, args) => {
      const id = requiredString(args["arena_id"], "arena_id");
      const winner = args["winner"] === null ? null : requiredString(args["winner"], "winner");
      return JSON.stringify(await api.arena({ action: "pick", id, winner, callerId: self }));
    },
  },
  {
    name: "stop_arena",
    description:
      "Interrupt running contestants and reveal all identities without a winner. Preserve changed work.",
    inputSchema: { type: "object", properties: { arena_id: arenaId }, required: ["arena_id"] },
    run: async ({ api, self }, args) => {
      const id = requiredString(args["arena_id"], "arena_id");
      return JSON.stringify(await api.arena({ action: "stop", id, callerId: self }));
    },
  },
];
