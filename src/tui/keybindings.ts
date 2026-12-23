import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import type { KeyEvent } from "@opentui/core";

import defaults from "./default-keybindings.json";
import { keyLabel, keyName, optionLetter } from "./keys.ts";

export type Command = keyof typeof defaults;

function isCommand(id: string): id is Command {
  return Object.hasOwn(defaults, id);
}

export const commands = Object.keys(defaults).filter(isCommand);
const modifiers = ["ctrl", "opt", "shift"];
const reserved = new Set([
  "escape",
  "ctrl+c",
  "ctrl+d",
  "ctrl+q",
  "ctrl+s",
  "ctrl+z",
  "ctrl+\\",
  "ctrl+[",
  "ctrl+i",
  "ctrl+j",
  "ctrl+m",
  "ctrl+h",
  "opt+enter",
  "shift+enter",
]);
const named =
  /^(?:enter|space|tab|escape|backspace|delete|left|right|up|down|pageup|pagedown|home|end|f(?:[1-9]|1[0-2]))$/u;

function chord(key: string, ctrl: boolean, opt: boolean, shift: boolean) {
  if (!ctrl && !opt && key.length === 1) {
    return shift ? key.toUpperCase() : key;
  }
  return [ctrl && "ctrl", opt && "opt", shift && "shift", key.toLowerCase()]
    .filter(Boolean)
    .join("+");
}

function parseParts(value: string) {
  const parts = value.split("+").map((part) => part.trim());
  const key = parts.pop() ?? "";
  const mods = parts.map((part) => part.toLowerCase().replace(/^alt$/u, "opt"));
  if (mods.some((mod) => !modifiers.includes(mod)) || new Set(mods).size !== mods.length) {
    throw new Error(`invalid shortcut ${value}`);
  }
  return { key, mods };
}

function normalize(value: unknown) {
  if (typeof value !== "string") {
    throw new Error("expected a shortcut string");
  }
  const { key, mods } = parseParts(value);
  if (!/^[!-~]$/u.test(key) && !named.test(key.toLowerCase())) {
    throw new Error(`invalid key ${value}`);
  }
  const result = chord(key, mods.includes("ctrl"), mods.includes("opt"), mods.includes("shift"));
  if (reserved.has(result) || /^opt\+[1-9]$/u.test(result)) {
    throw new Error(`${value} is reserved`);
  }
  return result;
}

export function stroke(key: KeyEvent) {
  const option = optionLetter(key);
  if (option) {
    return chord(option, false, true, /^[A-Z]$/u.test(option));
  }
  const name = keyName(key);
  const label = ["return", "kpenter", "linefeed"].includes(name) ? "enter" : name;
  return chord(label, key.ctrl, key.meta, key.shift);
}

export function globalKey(key: string) {
  return /^(?:ctrl\+|opt\+|shift\+tab$|f\d+$)/u.test(key);
}

function shortcuts(value: unknown) {
  if (value === "") {
    return [];
  }
  const keys: unknown[] = Array.isArray(value) ? value : [value];
  return [...new Set(keys.map(normalize))];
}

const base = new Map(commands.map((id) => [id, shortcuts(defaults[id])]));

type Changes = Map<Command, string[]>;

function override(changes: Changes, id: string, value: unknown, issues: string[]) {
  if (!isCommand(id)) {
    issues.push(`unknown action ${id}`);
    return;
  }
  try {
    changes.set(id, shortcuts(value));
  } catch (error) {
    issues.push(`${id} · ${error instanceof Error ? error.message : String(error)}`);
  }
}

function overrides(data: unknown, issues: string[]) {
  const changes: Changes = new Map();
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    issues.push("expected a JSON object");
    return changes;
  }
  for (const [id, value] of Object.entries(data)) {
    override(changes, id, value, issues);
  }
  return changes;
}

const navigation = new Set<Command>([
  "session.next",
  "session.previous",
  "session.back",
  "session.forward",
]);

function inTimeline(id: Command, key: string) {
  return (
    id === "thread.timeline" || id.startsWith("timeline.") || (navigation.has(id) && globalKey(key))
  );
}

function indexBindings(bindings: Changes, issues: string[], timeline: boolean) {
  const keys = new Map<string, Command>();
  const rejected = new Set<Command>();
  const entries = [...bindings].flatMap(([id, values]) => values.map((key) => ({ id, key })));
  const active = entries.filter(({ id, key }) =>
    timeline ? inTimeline(id, key) : !id.startsWith("timeline."),
  );
  for (const { id, key } of active) {
    const owner = keys.get(key);
    if (owner) {
      issues.push(`${keyLabel(key)} conflicts with ${owner} and ${id}`);
      rejected.add(id);
      rejected.add(owner);
    }
    keys.set(key, id);
  }
  return { keys, rejected };
}

/** Check swaps together. Restoring a default can expose another conflict. */
function resolve(changes: Changes, issues: string[]) {
  for (;;) {
    const bindings = new Map([...base, ...changes]);
    const main = indexBindings(bindings, issues, false);
    const timeline = indexBindings(bindings, issues, true);
    const before = changes.size;
    for (const id of [...main.rejected, ...timeline.rejected]) {
      changes.delete(id);
    }
    if (before === changes.size) {
      return { main: main.keys, timeline: timeline.keys, bindings };
    }
  }
}

export function keybindings(data: unknown = {}, issues: string[] = []) {
  const { main, timeline, bindings } = resolve(overrides(data, issues), issues);
  return {
    issues: [...new Set(issues)],
    action: (key: string, panel: boolean) => (panel ? timeline : main).get(key),
    all: (id: Command) => bindings.get(id) ?? [],
    hint: (id: Command, global = false) =>
      keyLabel(bindings.get(id)?.find((key) => !global || globalKey(key)) ?? ""),
  };
}

export type Keybindings = ReturnType<typeof keybindings>;

export function keyFile(home: string) {
  return path.join(home, "tui", "keybindings.json");
}

export async function seedKeyFile(file: string) {
  if (!(await Bun.file(file).exists())) {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `${JSON.stringify(defaults, null, 2)}\n`, { flag: "wx" });
  }
}

export async function loadBindings(file: string) {
  try {
    const input = Bun.file(file);
    return keybindings((await input.exists()) ? await input.json() : {});
  } catch (error) {
    return keybindings({}, [error instanceof Error ? error.message : String(error)]);
  }
}
