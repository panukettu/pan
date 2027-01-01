import defaults from "./default-keybindings.json";

export type Command = keyof typeof defaults;
export type Bindings = typeof defaults;
export const labels: Record<Command, string> = {
  "session.new": "new session",
  "session.switch": "switch session",
  "session.search": "search transcripts",
  "session.refresh": "refresh sessions",
  "view.toggleSidebar": "toggle sidebar",
  "view.focusPrompt": "focus prompt",
  "settings.open": "open settings",
  "settings.theme": "choose theme",
  "settings.keybindings": "edit keybindings.json",
  "session.next": "next session or category",
  "session.previous": "previous session or category",
  "session.back": "go back",
  "session.forward": "go forward",
  "session.mark": "mark session",
  "session.toggleChildren": "toggle category or sub-sessions",
  "session.archive": "archive or restore",
  "session.rename": "rename session",
  "session.color": "cycle session category color",
  "session.category": "move to category",
  "session.curate": "curate sessions",
  "session.waiting": "next waiting request",
  "session.release": "release session",
  "session.stop": "interrupt session",
  "session.stopAll": "interrupt session and workers",
  "session.terminal": "open in native cli",
  "session.rex": "open in rex",
  "session.editor": "open folder in editor",
  "view.filter": "filter sessions",
  "view.groups": "session groups",
  "view.archive": "archived sessions",
  "view.categories": "categories",
  "view.usage": "usage",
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
  "view.files": "files and git changes",
  "prompt.history": "prompt history",
  "prompt.enhance": "enhance prompt",
  "prompt.attach": "attach image",
  "prompt.model": "change model and effort",
  "prompt.permissions": "change permissions",
  "thread.find": "find in transcript",
  "thread.timeline": "timeline",
  "thread.expand": "expand or collapse steps",
  "thread.copy": "copy last reply",
  "thread.pageUp": "scroll transcript up",
  "thread.pageDown": "scroll transcript down",
  "thread.first": "scroll to start of transcript",
  "thread.latest": "scroll to latest output",
  "prompt.accept": "accept request",
  "prompt.deny": "deny request",
  "flow.open": "workflows",
  "flow.ask": "ask agents",
  "flow.consult": "consult peers",
  "flow.handoff": "handoff",
  "flow.img": "generate image",
  "flow.chestrator": "panchestrator",
  "flow.shell": "run shell command",
  "host.awake": "toggle keep awake",
  "host.prune": "prune merged worktrees",
  "host.settings": "host settings and version",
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

export function parseBindings(text: string): Bindings {
  const data: unknown = JSON.parse(text);
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("expected a JSON object");
  }
  const map = { ...defaults };
  for (const [id, value] of Object.entries(data)) {
    if (!isCommand(id)) {
      throw new Error(`unknown command · ${id}`);
    }
    if (typeof value !== "string") {
      throw new Error(`${id} needs a shortcut string`);
    }
    map[id] = value.trim();
  }
  normalizeMap(map);
  return map;
}

function normalizeMap(map: Bindings) {
  const used = new Map<string, Command>();
  for (const id of commands.filter((command) => map[command])) {
    const key = normalize(map[id]);
    if (reserved.has(key)) {
      throw new Error(`${map[id]} is reserved`);
    }
    if (used.has(key)) {
      throw new Error(`${map[id]} conflicts with ${used.get(key)}`);
    }
    used.set(key, id);
    map[id] = key;
  }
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

function matchStroke(event: KeyboardEvent, bindings: Bindings, key: string) {
  const { ctrlKey, altKey, metaKey, shiftKey } = event;
  const stroke = [ctrlKey && "ctrl", altKey && "opt", metaKey && "cmd", shiftKey && "shift", key]
    .filter(Boolean)
    .join("+");
  return commands.find((id) => bindings[id] === stroke);
}

export function shortcut(event: KeyboardEvent, bindings: Bindings) {
  const command = matchStroke(event, bindings, shortcutKey(event));
  if (command) {
    return command;
  }
  if (event.altKey && event.key === "–") {
    return matchStroke(event, bindings, "-");
  }
  return bracketShortcut(event, bindings) ?? hyperShortcut(event);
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

function bracketShortcut(event: KeyboardEvent, bindings: Bindings) {
  const { key, altKey, metaKey, shiftKey, ctrlKey } = event;
  if (altKey && metaKey && !ctrlKey && !shiftKey && ["[", "]"].includes(key)) {
    return commands.find((id) => bindings[id] === `cmd+${key}`);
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
