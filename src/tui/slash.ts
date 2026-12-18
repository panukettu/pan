import type { SessionCommand, SessionModel } from "../types.ts";

/** Composer slash commands: what each takes and does. */
export const COMMANDS = {
  new: { usage: "P1,P2/MODEL@EFFORT TEXT", about: "start sessions in the cwd with one prompt" },
  chestrator: { usage: "PROMPT", about: "launch a panchestrator session in the cwd" },
  handoff: {
    usage: "PROFILE TEXT",
    about: "continue the selected session's task in another agent",
  },
  consult: { usage: "P1,P2 QUESTION", about: "peer opinions, sent back to the session" },
  ask: {
    usage: "[P1,P2] QUESTION",
    about: "answers above the composer; askProfile unless named",
  },
  answer: { usage: "TEXT", about: "answer the selected session's question in your own words" },
  timeline: { usage: "", about: "browse the selected session one step per row" },
  copy: { usage: "[N]", about: "copy a reply as Markdown, counting from the latest (1)" },
  model: { usage: "NAME", about: "the selected session's model from its next turn" },
  effort: { usage: "LEVEL", about: "the selected session's reasoning effort from its next turn" },
  img: { usage: "PROMPT", about: "generate an image (OpenRouter or agy)" },
  cd: { usage: "DIR", about: "the cwd for new sessions" },
  editor: {
    usage: "",
    about: "open the selected session's folder or the current folder in your editor",
  },
  perm: {
    usage: "ask|auto|full",
    about: "the selected session's permission mode, and new sessions'",
  },
  rename: {
    usage: "[NAME]",
    about: "the selected session's name in the list (alone clears it), or the selected category's",
  },
  curate: {
    usage: "FILTER|all",
    about: "rename matching sessions using the handyman model and place them in categories",
  },
  color: {
    usage: "[COLOR]",
    about:
      "the selected category's row tint (default, slate, none, purple, blue, cyan, green, yellow, orange, red); alone steps to the next",
  },
  category: {
    usage: "NAME|--clear",
    about: "put the marked sessions, or the selection, in a category; --clear takes them out",
  },
  filter: {
    usage: "[TEXT|PROFILE|2d|N]…",
    about:
      'filter by text, "phrase", profile, age (2d: under 3 days), N most recent; --set-default …, --clear-default, --clear',
  },
  amphetamine: {
    usage: "[on|off]",
    about: "keep Mac awake (toggle; lid-closed too with sudoers pmset rule)",
  },
  settings: {
    usage: "",
    about: "inspect and change composerStyle, panLocation, worktree and worktreeCleanup",
  },
  prune: {
    usage: "",
    about: "remove clean, unused pan worktrees and branches already merged into their base",
  },
  version: { usage: "", about: "this TUI's version and the host's" },
  help: { usage: "", about: "all keys and commands" },
} as const;

export type CommandName = keyof typeof COMMANDS;

/** A hint row: one of pan's commands, or (`session`) one the selected session offers. */
export interface SlashMatch {
  name: string;
  usage: string;
  about: string;
  session: boolean;
}

/** What the selected session offers the composer: its commands, its models, the model it runs. */
export interface Offer {
  commands: SessionCommand[];
  models: SessionModel[];
  model: string | null;
}

/** A value an argument can take, and what it stands for (empty when the value says it). */
export interface Choice {
  value: string;
  about: string;
}

export function isCommand(name: string): name is CommandName {
  return Object.hasOwn(COMMANDS, name);
}

const NAMES = Object.keys(COMMANDS).filter(isCommand);
/** `/name` (`//name`: the session's own only) while it is typed, before any argument */
const TYPING = /^\/(?<own>\/?)(?<head>[\w:.-]*)$/u;
const TYPED = /^\/(?<own>\/?)(?<head>[\w:.-]+)\s/u;
/** `/model`, `/effort`, `/perm`, or `/amphetamine` while the argument is typed */
const ARGUMENT = /^\/(?<name>model|effort|perm|amphetamine) +(?<arg>\S*)$/u;

const STATIC_CHOICES: Partial<Record<string, Choice[]>> = {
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

/** cells of a help row's keys, indent included: the help view colors a row up to here as keys */
export const HELP_KEYS = 29;

/** One help row: the keys in their column, then what they do. */
export function helpRow(keys: string, about: string) {
  return `${`  ${keys}`.padEnd(HELP_KEYS)}${about}`;
}

/** `/name USAGE` */
function syntax(name: CommandName) {
  return `/${name} ${COMMANDS[name].usage}`.trimEnd();
}

export function usage(name: CommandName) {
  return `usage: ${syntax(name)}`;
}

/** One help line per command: how to type it, then what it does. */
export function commandHelp() {
  return NAMES.map((name) => helpRow(syntax(name), COMMANDS[name].about)).join("\n");
}

/**
 * Hints for the composer text: pan's commands starting with the name being typed (or the one typed), then the
 * session's own that pan's don't shadow; after `//` only the session's.
 */
export function slashMatches(draft: string, { commands: offered }: Offer): SlashMatch[] {
  const typing = TYPING.exec(draft)?.groups;
  const parts = typing ?? TYPED.exec(draft)?.groups;
  if (!parts) {
    return [];
  }
  const head = parts["head"] ?? "";
  const fits = (name: string) => (typing ? name.startsWith(head) : name === head);
  const sessionOnly = parts["own"] === "/";
  const own = sessionOnly ? [] : NAMES.filter(fits).map((name) => ownMatch(name));
  const theirs = offered
    .filter((c) => fits(c.name) && (sessionOnly || !isCommand(c.name)))
    .map((c) => ({ name: c.name, usage: c.hint, about: c.description, session: true }));
  return [...own, ...theirs];
}

function ownMatch(name: CommandName): SlashMatch {
  return { name, ...COMMANDS[name], session: false };
}

function commonPrefix(names: string[]) {
  const [first = ""] = names;
  let { length } = first;
  while (!names.every((name) => name.startsWith(first.slice(0, length)))) {
    length -= 1;
  }
  return first.slice(0, length);
}

/** The efforts of the model the session runs; while that is unknown, every model's. */
function efforts({ models, model }: Offer) {
  const running = models.find((m) => m.name === model || m.id === model);
  return running ? running.efforts : [...new Set(models.flatMap((m) => m.efforts))];
}

function choicesFor(name: string, offer: Offer): Choice[] {
  const fixed = STATIC_CHOICES[name];
  if (fixed) {
    return fixed;
  }
  if (name === "model") {
    return offer.models.map((m) => ({ value: m.name, about: m.label === m.name ? "" : m.label }));
  }
  return efforts(offer).map((value) => ({ value, about: "" }));
}

/** The values the `/model` or `/effort` argument being typed can take. */
export function choiceMatches(draft: string, offer: Offer): Choice[] {
  const parts = ARGUMENT.exec(draft)?.groups;
  if (!parts) {
    return [];
  }
  const typed = parts["arg"] ?? "";
  return choicesFor(parts["name"] ?? "", offer).filter((c) => c.value.startsWith(typed));
}

/** `prefix` and a unique name with a space after it, else their common prefix; the draft when none match. */
function completed(draft: string, prefix: string, names: string[]) {
  if (names.length === 1) {
    return `${prefix}${names[0]} `;
  }
  return names.length > 1 ? `${prefix}${commonPrefix(names)}` : draft;
}

/**
 * The composer text after Tab: a command name, or the `/model` or `/effort` argument, completed when unique, else
 * to the common prefix; null when neither is being typed.
 */
export function completeSlash(draft: string, offer: Offer) {
  const argument = ARGUMENT.exec(draft)?.groups;
  if (argument) {
    const values = choiceMatches(draft, offer).map((c) => c.value);
    return completed(draft, `/${argument["name"] ?? ""} `, values);
  }
  const typing = TYPING.exec(draft)?.groups;
  if (!typing) {
    return null;
  }
  const names = slashMatches(draft, offer).map((m) => m.name);
  return completed(draft, `/${typing["own"] ?? ""}`, names);
}
