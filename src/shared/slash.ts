import type { AgentOutput, HandoffWorkers, SessionModel } from "../types.ts";
import { AGENT_OUTPUTS, agentOutputMode, HANDOFF_WORKERS, isHandoffWorkers } from "./modes.ts";

/** What a slash command takes, and what it does. */
export interface SlashSpec {
  usage: string;
  about: string;
}

/** A value an argument can take, and what it stands for (empty when the value says it). */
export interface Choice {
  value: string;
  about: string;
}

/** The models the selected session offers, and the one it runs. */
export interface ModelOffer {
  models: SessionModel[];
  model: string | null;
}

/** pan's composer commands both the desktop and the TUI run. */
export const SLASH_COMMANDS = {
  new: { usage: "[P1,P2/MODEL@EFFORT [TEXT]]", about: "start sessions in the cwd" },
  chestrator: { usage: "PROMPT", about: "launch a panchestrator in the cwd" },
  handoff: {
    usage: "[--workers MODE] PROFILE [TEXT]",
    about: "continue the selected session's task in another agent",
  },
  consult: { usage: "P1,P2 QUESTION", about: "peer opinions, sent back to the session" },
  ask: { usage: "[P1,P2] QUESTION", about: "ask agents; askProfile unless named" },
  answer: { usage: "TEXT", about: "answer a question in your own words" },
  steer: { usage: "TEXT", about: "steer the active turn where supported, otherwise queue" },
  queue: {
    usage: "[TEXT|steer [N]|edit N TEXT|up N|down N|remove N|resume]",
    about: "queue TEXT for the next turn, or manage the queue",
  },
  "agent-output": { usage: "[default|compact|task-list]", about: "set or cycle agent output mode" },
  timeline: { usage: "", about: "browse steps" },
  search: { usage: "", about: "search transcripts" },
  copy: { usage: "[N]", about: "copy the Nth latest reply as Markdown" },
  model: { usage: "NAME", about: "model from the next turn" },
  effort: { usage: "LEVEL", about: "reasoning effort from the next turn" },
  img: { usage: "PROMPT", about: "generate an image (OpenRouter or agy)" },
  cd: { usage: "DIR", about: "the cwd for new sessions" },
  editor: {
    usage: "",
    about: "open folder in editor",
  },
  arena: { usage: "[P1,P2/MODEL@EFFORT PROMPT | list | ID]", about: "compare blind worktrees" },
  swarm: { usage: "", about: "show the live worker map" },
  files: { usage: "", about: "files and git changes" },
  keybindings: { usage: "", about: "edit local shortcuts" },
  perm: {
    usage: "ask|auto|full",
    about: "permission mode, also for new sessions",
  },
  allow: {
    usage: "[P1,P2|all]",
    about: "show or set allowed worker profiles",
  },
  rename: { usage: "[NAME]", about: "rename session; alone clears the name" },
  curate: {
    usage: "FILTER|all",
    about: "rename and categorize matching sessions with handyman",
  },
  color: { usage: "[COLOR]", about: "category color; alone steps to the next" },
  category: {
    usage: "NAME|--clear",
    about: "categorize marked or selected sessions; --clear removes them",
  },
  filter: {
    usage: "[TEXT|PROFILE|2d|N]…",
    about:
      'filter by text, "phrase", profile, age (2d: under 3 days), N most recent; --set-default …, --clear-default, --clear',
  },
  amphetamine: {
    usage: "[on|off]",
    about: "keep Mac awake; lid closed needs a sudoers pmset rule",
  },
  prune: {
    usage: "",
    about: "remove clean, unused, merged pan worktrees and branches",
  },
  version: { usage: "", about: "this client's version and the host's" },
} as const satisfies Record<string, SlashSpec>;

export function outputCommand(current: AgentOutput, arg: string) {
  const index = (AGENT_OUTPUTS.indexOf(current) + 1) % AGENT_OUTPUTS.length;
  const agentOutput = arg ? agentOutputMode(arg) : AGENT_OUTPUTS[index];
  if (!agentOutput) {
    throw new Error(`usage: /agent-output ${SLASH_COMMANDS["agent-output"].usage}`);
  }
  return { agentOutput, notice: `agent output mode · ${agentOutput}` };
}

/** `/name` (`//name`: the session's own only) while it is typed, before any argument */
export const TYPING = /^\/(?<own>\/?)(?<head>[\w:.-]*)$/u;
/** Commands with argument completion. */
export const ARGUMENT = /^\/(?<name>model|effort|perm|amphetamine|agent-output) +(?<arg>\S*)$/u;

const STATIC_CHOICES: Partial<Record<string, Choice[]>> = {
  "agent-output": AGENT_OUTPUTS.map((value) => ({ value, about: "" })),
  perm: [
    { value: "ask", about: "ask before edits and commands" },
    { value: "auto", about: "allow edits, ask on commands" },
    { value: "full", about: "allow everything without asking" },
  ],
  amphetamine: [
    { value: "on", about: "keep Mac awake" },
    { value: "off", about: "allow normal sleep" },
  ],
};

/** The efforts of the model the session runs; while that is unknown, every model's. */
export function effortsOf(models: SessionModel[], model: string | null) {
  const running = models.find((m) => m.name === model || m.id === model);
  return running ? running.efforts : [...new Set(models.flatMap((m) => m.efforts))];
}

/** Whether the model takes the effort; true while the profile's models are unknown. */
export function takesEffort(models: SessionModel[], model: string | null, effort: string) {
  return models.length === 0 || effortsOf(models, model).includes(effort);
}

/** The values the argument of `/name` can take. */
export function argumentChoices(name: string, { models, model }: ModelOffer): Choice[] {
  const fixed = STATIC_CHOICES[name];
  if (fixed) {
    return fixed;
  }
  if (name === "model") {
    return models.map((m) => ({ value: m.name, about: m.label === m.name ? "" : m.label }));
  }
  return effortsOf(models, model).map((value) => ({ value, about: "" }));
}

export function commonPrefix(values: string[]) {
  const [first = ""] = values;
  let { length } = first;
  while (!values.every((value) => value.startsWith(first.slice(0, length)))) {
    length -= 1;
  }
  return first.slice(0, length);
}

export interface ParsedHandoffArgs {
  profile: string;
  instruction: string;
  workers?: HandoffWorkers;
}

function nextToken(text: string) {
  const trimmed = text.trimStart();
  const space = trimmed.search(/\s/u);
  if (space === -1) {
    return { token: trimmed, rest: "" };
  }
  return { token: trimmed.slice(0, space), rest: trimmed.slice(space).trimStart() };
}

function parseWorkersFlag(text: string): { workers?: HandoffWorkers; rest: string } {
  const { token, rest } = nextToken(text);
  if (token === "--workers") {
    const mode = nextToken(rest);
    if (!isHandoffWorkers(mode.token)) {
      throw new Error(`unknown --workers mode "${mode.token}" (${HANDOFF_WORKERS.join(", ")})`);
    }
    return { workers: mode.token, rest: mode.rest };
  }
  if (token.startsWith("--workers=")) {
    const value = token.slice("--workers=".length);
    if (!isHandoffWorkers(value)) {
      throw new Error(`unknown --workers mode "${value}" (${HANDOFF_WORKERS.join(", ")})`);
    }
    return { workers: value, rest };
  }
  return { rest: text.trimStart() };
}

export function parseHandoffArgs(arg: string): ParsedHandoffArgs {
  const leading = parseWorkersFlag(arg);
  const { token: profile, rest } = nextToken(leading.rest);
  if (leading.workers) {
    return { profile, instruction: rest, workers: leading.workers };
  }
  const trailing = parseWorkersFlag(rest);
  return {
    profile,
    instruction: trailing.rest,
    ...(trailing.workers ? { workers: trailing.workers } : {}),
  };
}
