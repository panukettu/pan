import {
  ARGUMENT,
  argumentChoices,
  type Choice,
  commonPrefix,
  type ModelOffer,
  SLASH_COMMANDS,
  TYPING,
} from "../shared/slash.ts";
import type { SessionCommand } from "../types.ts";

/** Composer slash commands: what each takes and does. */
export const COMMANDS = {
  ...SLASH_COMMANDS,
  rename: {
    usage: "[NAME]",
    about: "the selected session's name in the list (alone clears it), or the selected category's",
  },
  color: {
    usage: "[COLOR]",
    about:
      "the selected category's row tint (default, slate, none, purple, blue, cyan, green, yellow, orange, red); alone steps to the next",
  },
  settings: {
    usage: "[mcp]",
    about: "change TUI, host and MCP settings or update provider CLIs",
  },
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
export interface Offer extends ModelOffer {
  /** a launch composer: only the commands that tune the launch */
  launch?: boolean;
  arena?: boolean;
  swarmMap?: boolean;
  commands: SessionCommand[];
}

export function isCommand(name: string): name is CommandName {
  return Object.hasOwn(COMMANDS, name);
}

const NAMES = Object.keys(COMMANDS).filter(isCommand);
const TYPED = /^\/(?<own>\/?)(?<head>[\w:.-]+)\s/u;

/** cells of a help row's keys, indent included: the help view colors a row up to here as keys */
export const HELP_KEYS = 29;

/** One help row: the keys in their column, then what they do. */
export function helpRow(keys: string, about: string) {
  return `${`  ${keys}`.padEnd(Math.max(HELP_KEYS, keys.length + 3))}${about}`;
}

/** `/name USAGE` */
function syntax(name: CommandName) {
  return `/${name} ${COMMANDS[name].usage}`.trimEnd();
}

export function usage(name: CommandName) {
  return `usage: ${syntax(name)}`;
}

type Shown = Pick<Offer, "arena" | "swarmMap" | "launch">;

const TUNINGS = ["model", "effort"] as const;
export type Tuning = (typeof TUNINGS)[number];

export interface LaunchTuning {
  name: Tuning;
  value: string;
}

/** `/model NAME` or `/effort LEVEL` typed in a launch composer; null for any other text, which is the prompt. */
export function launchTuning(text: string): LaunchTuning | null {
  const [head, value, ...rest] = text.split(/\s+/u);
  const name = TUNINGS.find((tuning) => head === `/${tuning}`);
  if (!name) {
    return null;
  }
  if (!value || rest.length > 0) {
    throw new Error(usage(name));
  }
  return { name, value };
}

function visibleNames({ arena, swarmMap, launch }: Shown): readonly CommandName[] {
  if (launch) {
    return TUNINGS;
  }
  return NAMES.filter((name) => (name !== "swarm" || swarmMap) && (name !== "arena" || arena));
}

/** One help line per command: how to type it, then what it does. */
export function commandHelp(shown: Shown) {
  return visibleNames(shown)
    .map((name) => helpRow(syntax(name), COMMANDS[name].about))
    .join("\n");
}

/**
 * Hints for the composer text: pan's commands starting with the name being typed (or the one typed), then the
 * session's own that pan's don't shadow; after `//` only the session's.
 */
export function slashMatches(draft: string, offer: Offer): SlashMatch[] {
  const { commands: offered } = offer;
  const typing = TYPING.exec(draft)?.groups;
  const parts = typing ?? TYPED.exec(draft)?.groups;
  if (!parts) {
    return [];
  }
  const head = parts["head"] ?? "";
  const fits = (name: string) => (typing ? name.startsWith(head) : name === head);
  const sessionOnly = parts["own"] === "/";
  const own = sessionOnly
    ? []
    : visibleNames(offer)
        .filter(fits)
        .map((name) => ownMatch(name));
  const theirs = offered
    .filter((c) => fits(c.name) && (sessionOnly || !isCommand(c.name)))
    .map((c) => ({ name: c.name, usage: c.hint, about: c.description, session: true }));
  return [...own, ...theirs];
}

function ownMatch(name: CommandName): SlashMatch {
  return { name, ...COMMANDS[name], session: false };
}

/** The values the `/model` or `/effort` argument being typed can take. */
export function choiceMatches(draft: string, offer: Offer): Choice[] {
  const parts = ARGUMENT.exec(draft)?.groups;
  const name = visibleNames(offer).find((command) => command === parts?.["name"]);
  if (!parts || !name) {
    return [];
  }
  const typed = parts["arg"] ?? "";
  return argumentChoices(name, offer).filter((c) => c.value.startsWith(typed));
}

/** `prefix` and a unique name with a space after it, else their common prefix; null when none match. */
function completed(prefix: string, names: string[]) {
  if (names.length === 1) {
    return `${prefix}${names[0]} `;
  }
  return names.length > 1 ? `${prefix}${commonPrefix(names)}` : null;
}

/**
 * The composer text after Tab: a command name, or the `/model` or `/effort` argument, completed when unique, else
 * to the common prefix; null when neither is being typed or nothing matches.
 */
export function completeSlash(draft: string, offer: Offer) {
  const argument = ARGUMENT.exec(draft)?.groups;
  if (argument) {
    const values = choiceMatches(draft, offer).map((c) => c.value);
    return completed(`/${argument["name"] ?? ""} `, values);
  }
  const typing = TYPING.exec(draft)?.groups;
  if (!typing) {
    return null;
  }
  const names = slashMatches(draft, offer).map((m) => m.name);
  return completed(`/${typing["own"] ?? ""}`, names);
}
