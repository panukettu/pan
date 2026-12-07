import type { SessionCommand } from "../types.ts";

/** Composer slash commands: what each takes and does. */
export const COMMANDS = {
  new: { usage: "P1,P2 TEXT", about: "start sessions in the cwd with one prompt" },
  handoff: {
    usage: "PROFILE TEXT",
    about: "continue the selected session's task in another agent",
  },
  consult: { usage: "P1,P2 QUESTION", about: "read-only peer opinions, sent back to the session" },
  ask: { usage: "P1,P2 QUESTION", about: "one-shot read-only answers, shown here" },
  answer: { usage: "TEXT", about: "answer the selected session's question in your own words" },
  model: { usage: "NAME", about: "the selected session's model from its next turn" },
  effort: { usage: "LEVEL", about: "the selected session's reasoning effort from its next turn" },
  img: { usage: "PROMPT", about: "image via OpenRouter" },
  cd: { usage: "DIR", about: "the cwd for new sessions" },
  perm: {
    usage: "ask|auto|full",
    about: "the selected session's permission mode, and new sessions'",
  },
  filter: { usage: "TEXT", about: "filter the list" },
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

export function isCommand(name: string): name is CommandName {
  return Object.hasOwn(COMMANDS, name);
}

const NAMES = Object.keys(COMMANDS).filter(isCommand);
/** `/name` (`//name`: the session's own only) while it is typed, before any argument */
const TYPING = /^\/(?<own>\/?)(?<head>[\w:.-]*)$/u;
const TYPED = /^\/(?<own>\/?)(?<head>[\w:.-]+)\s/u;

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
export function slashMatches(draft: string, offered: SessionCommand[]): SlashMatch[] {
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

/** The composer text after Tab: a unique command name completed, else the common prefix; null when no name is typed. */
export function completeSlash(draft: string, offered: SessionCommand[]) {
  const typing = TYPING.exec(draft)?.groups;
  if (!typing) {
    return null;
  }
  const prefix = `/${typing["own"] ?? ""}`;
  const names = slashMatches(draft, offered).map((m) => m.name);
  if (names.length === 1) {
    return `${prefix}${names[0]} `;
  }
  return names.length > 1 ? `${prefix}${commonPrefix(names)}` : draft;
}
