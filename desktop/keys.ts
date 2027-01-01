import { SHARED_COMMAND_LABELS } from "../src/shared/commands.ts";
import defaults from "./default-keybindings.json";

export type Command = keyof typeof defaults;
export type Bindings = Record<Command, string>;

export interface Keymap {
  primary: Bindings;
  shortcuts: Map<Command, string[]>;
  strokes: Map<string, Command>;
}

export const labels: Record<Command, string> = {
  ...SHARED_COMMAND_LABELS,
  "session.new": "new session",
  "session.switch": "switch session",
  "view.toggleSidebar": "toggle sidebar",
  "settings.theme": "choose theme",
  "session.color": "cycle session category color",
  "session.category": "move to category",
  "session.stopAll": "interrupt session and workers",
  "session.editor": "open folder in editor",
  "view.archive": "archived sessions",
  "view.pulls": "pull requests",
  "view.review": "toggle review",
  "review.split": "toggle split review",
  "review.wrap": "toggle review line wrap",
  "review.whitespace": "toggle review whitespace",
  "review.tree": "toggle review file tree",
  "review.thread": "toggle review thread",
  "review.find": "find in review",
  "review.nextFile": "next review file",
  "review.previousFile": "previous review file",
  "review.nextComment": "next review comment",
  "review.previousComment": "previous review comment",
  "review.comment": "comment on review selection",
  "review.compose": "add review comments to composer",
  "review.reload": "reload review",
  "prompt.model": "change model and effort",
  "flow.ask": "ask agents",
  "flow.consult": "consult peers",
  "flow.handoff": "handoff",
  "flow.img": "generate image",
  "flow.chestrator": "panchestrator",
  "flow.shell": "run shell command",
  "host.awake": "toggle keep awake",
  "host.prune": "prune merged worktrees",
  "palette.commands": "command palette",
};

export const defaultText = `${JSON.stringify(defaults, null, 2)}\n`;
export function isCommand(id: string): id is Command {
  return Object.hasOwn(defaults, id);
}
export const commands = Object.keys(defaults).filter(isCommand);

const modifiers = ["ctrl", "opt", "cmd", "shift"];
const reserved = new Set([
  "cmd+q",
  "cmd+w",
  "cmd+m",
  "cmd+h",
  "opt+cmd+h",
  "ctrl+cmd+f",
  "cmd+c",
  "cmd+v",
  "cmd+a",
  "cmd+x",
  "cmd+z",
  "cmd+shift+z",
  "cmd+s",
]);

function normalize(value: string) {
  const tokens = value
    .toLowerCase()
    .split("+")
    .map((part) => part.trim());
  const key = tokens.pop() ?? "";
  const parts = tokens.flatMap(modifierAlias);
  const ordered = modifiers.filter((part) => parts.includes(part));
  if (ordered.length !== parts.length) {
    throw new Error("invalid modifier");
  }
  validateKey(ordered, key);
  return [...ordered, key].join("+");
}

function modifierAlias(part: string) {
  if (part === "hyper") {
    return modifiers;
  }
  return [part === "alt" ? "opt" : part];
}

function validateKey(ordered: string[], key: string) {
  if (/^(?:f(?:[1-9]|1[0-9])|home|end|page(?:up|down))$/u.test(key)) {
    return;
  }
  if (!ordered.some((part) => part !== "shift")) {
    throw new Error("missing cmd, ctrl or opt");
  }
  if (!/^(?:[^\s+]|enter|space|tab|backspace|delete|arrow(?:left|right|up|down))$/u.test(key)) {
    throw new Error("invalid key");
  }
}

function shortcutsFor(value: unknown, id: Command) {
  if (typeof value === "string" && !value.trim()) {
    return [];
  }
  const values: unknown[] = Array.isArray(value) ? value : [value];
  const keys = new Set<string>();
  for (const raw of values) {
    if (typeof raw !== "string") {
      throw new Error(`${id} needs a shortcut string or array of strings`);
    }
    const key = normalize(raw);
    if (reserved.has(key)) {
      throw new Error(`${raw} is reserved`);
    }
    keys.add(key);
  }
  return [...keys];
}

function bindingConfig(text: string) {
  const data: unknown = JSON.parse(text);
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("expected a JSON object");
  }
  for (const id of Object.keys(data)) {
    if (!isCommand(id)) {
      throw new Error(`unknown command · ${id}`);
    }
  }
  return { ...defaults, ...data };
}

function bind(strokes: Map<string, Command>, id: Command, keys: string[]) {
  for (const key of keys) {
    if (strokes.has(key)) {
      throw new Error(`${key} conflicts with ${strokes.get(key)}`);
    }
    strokes.set(key, id);
  }
}

export function parseBindings(text: string): Keymap {
  const config = bindingConfig(text);
  const primary: Bindings = Object.create(null);
  const shortcuts = new Map<Command, string[]>();
  const strokes = new Map<string, Command>();
  for (const id of commands) {
    const keys = shortcutsFor(config[id], id);
    bind(strokes, id, keys);
    primary[id] = keys[0] ?? "";
    if (keys.length) {
      shortcuts.set(id, keys);
    }
  }
  return { primary, shortcuts, strokes };
}

const CODE_KEYS: Record<string, string> = {
  Minus: "-",
  Equal: "=",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Comma: ",",
  Period: ".",
  Slash: "/",
  Backquote: "`",
};

function shortcutKey(event: KeyboardEvent) {
  const { code, key, altKey } = event;
  if (code === "Space" || key === " ") {
    return "space";
  }
  if (!altKey) {
    return key.toLowerCase();
  }
  if (/^(?:Key[A-Z]|Digit\d)$/u.test(code)) {
    return code.slice(-1).toLowerCase();
  }
  return CODE_KEYS[code] ?? key.toLowerCase();
}

function matchStroke(event: KeyboardEvent, keymap: Keymap, key: string) {
  const { ctrlKey, altKey, metaKey, shiftKey } = event;
  const stroke = [ctrlKey && "ctrl", altKey && "opt", metaKey && "cmd", shiftKey && "shift", key]
    .filter(Boolean)
    .join("+");
  return keymap.strokes.get(stroke);
}

export function shortcut(event: KeyboardEvent, keymap: Keymap) {
  const command = matchStroke(event, keymap, shortcutKey(event));
  if (command) {
    return command;
  }
  if (event.altKey && event.key === "–") {
    return matchStroke(event, keymap, "-");
  }
  return bracketShortcut(event, keymap) ?? hyperShortcut(event);
}

export const mouseCommands: Record<number, Command> = { 3: "session.back", 4: "session.forward" };
const hyperKeys: Record<string, Command> = { a: "session.back", d: "session.forward" };

function hyperShortcut(event: KeyboardEvent) {
  const { ctrlKey, altKey, metaKey, shiftKey } = event;
  if (ctrlKey && altKey && metaKey && shiftKey) {
    return hyperKeys[shortcutKey(event)];
  }
  return undefined;
}

function bracketShortcut(event: KeyboardEvent, keymap: Keymap) {
  const { key, altKey, metaKey, shiftKey, ctrlKey } = event;
  if (altKey && metaKey && !ctrlKey && !shiftKey && ["[", "]"].includes(key)) {
    return keymap.strokes.get(`cmd+${key}`);
  }
  return undefined;
}

export interface KeyFile {
  path: string;
  text: string;
}
export interface SaveKeys {
  previous: string;
  text: string;
}
export interface KeyStore {
  read: () => Promise<KeyFile>;
  save: (request: SaveKeys) => Promise<KeyFile>;
}
