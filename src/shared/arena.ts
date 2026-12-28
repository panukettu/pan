import type { ArenaRequest, ArenaRun, PanApi } from "../types.ts";
import { parseAgent } from "./modes.ts";

export const ARENA_USAGE = "/arena P1,P2/MODEL@EFFORT PROMPT";

type Client = Pick<PanApi, "arena" | "arenas">;

interface ArenaArgs {
  arg: string;
  cwd: string;
  current: string | undefined;
}

interface Command {
  request: ArenaRequest;
  selected: string;
}

function parseArena({ arg, cwd, current }: ArenaArgs): Command {
  if (/^[a-f0-9]{12}$/u.test(arg)) {
    return { request: { action: "read", id: arg }, selected: "A" };
  }
  const [head = ""] = arg.split(/\s/u, 1);
  if (!head.includes(",") && current) {
    return operate(current, arg);
  }
  const prompt = arg.slice(head.length).trim();
  if (!head.includes(",") || !prompt) {
    throw new Error(ARENA_USAGE);
  }
  const agents = head.split(",").map(parseAgent);
  return { request: { action: "start", cwd, prompt, agents }, selected: "A" };
}

function operate(id: string, arg: string): Command {
  if (arg === "stop") {
    return { request: { action: "stop", id }, selected: "A" };
  }
  if (arg.startsWith("pick ")) {
    const choice = arg.slice(5).trim().toUpperCase();
    const winner = choice === "NONE" ? null : choice;
    return { request: { action: "pick", id, winner }, selected: winner ?? "A" };
  }
  return { request: { action: "read", id }, selected: arg.toUpperCase() };
}

async function open(client: Client, arg: string) {
  const runs = await client.arenas();
  const [first] = runs;
  if (!arg && first) {
    const run = await client.arena({ action: "read", id: first.id });
    return { run, runs, selected: "A" };
  }
  return { run: null, runs, selected: "A" };
}

export async function runArenaCommand(client: Client, args: ArenaArgs) {
  if (!args.arg || args.arg === "list") {
    return open(client, args.arg);
  }
  const { request, selected } = parseArena(args);
  const run = await client.arena(request);
  if (!run.entries.some((e) => e.label === selected)) {
    throw new Error("unknown contestant");
  }
  return { run, runs: null, selected };
}

async function refresh(client: Client, previous: ArenaRun) {
  const versions = previous.entries.map((entry) => entry.diffVersion ?? "");
  let run;
  try {
    run = await client.arena({ action: "read", id: previous.id, versions });
  } catch {
    return previous;
  }
  if (
    !run.revealed &&
    run.entries.every(
      (e, i) =>
        e.diff === undefined &&
        e.state === previous.entries[i]?.state &&
        e.reply === previous.entries[i]?.reply,
    )
  ) {
    return previous;
  }
  const entries = run.entries.map((entry, i) => ({
    ...entry,
    diff: entry.diff ?? previous.entries[i]?.diff ?? "",
  }));
  return { ...run, entries };
}

export async function pollArena(
  client: Client,
  initial: ArenaRun,
  active: () => boolean,
  show: (run: ArenaRun) => void,
) {
  let run = initial;
  while (!run.revealed && active()) {
    await new Promise<void>((resolve) => setTimeout(resolve, 1000));
    if (!active()) {
      return;
    }
    const next = await refresh(client, run);
    if (active() && next !== run) {
      run = next;
      show(run);
    }
  }
}
