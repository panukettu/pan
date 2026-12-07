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
  perm: { usage: "ask|auto|full", about: "the permission mode for new sessions" },
  filter: { usage: "TEXT", about: "filter the list" },
  version: { usage: "", about: "this TUI's version and the host's" },
  help: { usage: "", about: "all keys and commands" },
} as const;

export type CommandName = keyof typeof COMMANDS;

export interface SlashMatch {
  name: CommandName;
  usage: string;
  about: string;
}

export function isCommand(name: string): name is CommandName {
  return Object.hasOwn(COMMANDS, name);
}

const NAMES = Object.keys(COMMANDS).filter(isCommand);
/** `/name` while it is typed, before any argument */
const TYPING = /^\/(?<head>[a-z]*)$/u;
const TYPED = /^\/(?<head>[a-z]+)\s/u;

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

/** Commands for the composer text: those starting with the name being typed, or the one already typed. */
export function slashMatches(draft: string): SlashMatch[] {
  const typing = TYPING.exec(draft)?.groups?.["head"];
  const typed = TYPED.exec(draft)?.groups?.["head"];
  const names =
    typing === undefined
      ? NAMES.filter((name) => name === typed)
      : NAMES.filter((name) => name.startsWith(typing));
  return names.map((name) => ({ name, ...COMMANDS[name] }));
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
export function completeSlash(draft: string) {
  if (!TYPING.test(draft)) {
    return null;
  }
  const names = slashMatches(draft).map((m) => m.name);
  if (names.length === 1) {
    return `/${names[0]} `;
  }
  return names.length > 1 ? `/${commonPrefix(names)}` : draft;
}
