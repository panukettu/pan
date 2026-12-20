import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import type { Config } from "../types.ts";
import { ahpTokenPath, ensureAhpToken, ownerOnly, readAhpToken } from "./ahp-token.ts";
import { liveDaemon } from "./daemon.ts";

export type VscodeAction = "setup" | "remove" | "status";

export interface VscodeTarget {
  /** VS Code's user settings.json */
  settings: string;
  /** the host entry's name in VS Code */
  name: string;
}

interface AgentHost {
  address: string;
  name: string;
  connectionToken: string;
}

type HostEntry = Partial<Record<keyof AgentHost, unknown>> & { name: string };

type Settings = Record<string, unknown>;

/** A top-level property: `start`/`end` bound its value's text. */
interface Member {
  key: string;
  keyStart: number;
  start: number;
  end: number;
  value: unknown;
}

interface Parsed {
  value: unknown;
  end: number;
}

interface SettingsFile {
  path: string;
  text: string;
  value: Settings;
}

const ENABLED_KEY = "chat.remoteAgentHostsEnabled";
/** the Agents window's hosts, then the editor sidebar's */
const HOST_KEYS = ["chat.remoteAgentHosts", "chat.workspaceRemoteAgentHosts"];
const CODE_SETTINGS = ["Code", "User", "settings.json"];
/** VS Code writes settings.json with 4-space indents */
const INDENT = "    ";
const EMPTY = "{}\n";

const GAP = /(?:\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/)*/y;
const STRING = /"(?:[^"\\\n]|\\.)*"/y;
const LITERAL = /-?\d[\d.eE+-]*|true|false|null/y;
/** the rest of a property's line: its `comma` and an inline comment */
const LINE_TAIL = /[ \t]*(?<comma>,?)(?:[ \t]*(?:\/\/[^\n]*|\/\*[^\n]*?\*\/))?[ \t]*(?=\r?\n|$)/y;

export function defaultSettingsPath() {
  if (process.platform === "darwin") {
    return path.join(homedir(), "Library", "Application Support", ...CODE_SETTINGS);
  }
  if (process.platform === "win32") {
    const appData = process.env["APPDATA"];
    if (!appData) {
      throw new Error("APPDATA is not set; pass --settings PATH");
    }
    return path.join(appData, ...CODE_SETTINGS);
  }
  const config = process.env["XDG_CONFIG_HOME"] || path.join(homedir(), ".config");
  return path.join(config, ...CODE_SETTINGS);
}

function invalid(at: number) {
  return new Error(`invalid JSONC at offset ${at}`);
}

function match(pattern: RegExp, text: string, at: number) {
  pattern.lastIndex = at;
  return pattern.exec(text)?.[0];
}

/** Past whitespace and comments. */
function skip(text: string, at: number) {
  GAP.lastIndex = at;
  GAP.exec(text);
  return GAP.lastIndex;
}

/** Past the `,` after an item (trailing ones too), or at the container's `close`. */
function afterItem(text: string, at: number, close: string) {
  if (text[at] === ",") {
    return skip(text, at + 1);
  }
  if (text[at] === close) {
    return at;
  }
  throw invalid(at);
}

function parseValue(text: string, at: number): Parsed {
  if (text[at] === "{") {
    return parseObject(text, at);
  }
  if (text[at] === "[") {
    return parseArray(text, at);
  }
  const token = match(STRING, text, at) ?? match(LITERAL, text, at);
  if (!token) {
    throw invalid(at);
  }
  return { value: JSON.parse(token), end: at + token.length };
}

function parseArray(text: string, open: number): Parsed {
  const value: unknown[] = [];
  let at = skip(text, open + 1);
  while (text[at] !== "]") {
    const item = parseValue(text, at);
    value.push(item.value);
    at = afterItem(text, skip(text, item.end), "]");
  }
  return { value, end: at + 1 };
}

function parseMember(text: string, at: number): Member {
  const key = match(STRING, text, at);
  if (!key) {
    throw invalid(at);
  }
  const colon = skip(text, at + key.length);
  if (text[colon] !== ":") {
    throw invalid(colon);
  }
  const start = skip(text, colon + 1);
  const { value, end } = parseValue(text, start);
  return { key: String(JSON.parse(key)), keyStart: at, start, end, value };
}

function parseObject(text: string, open: number) {
  const value: Settings = {};
  const members: Member[] = [];
  let at = skip(text, open + 1);
  while (text[at] !== "}") {
    const member = parseMember(text, at);
    value[member.key] = member.value;
    members.push(member);
    at = afterItem(text, skip(text, member.end), "}");
  }
  return { value, members, end: at + 1 };
}

function parseSettings(text: string) {
  const open = skip(text, 0);
  if (text[open] !== "{") {
    throw invalid(open);
  }
  const parsed = parseObject(text, open);
  const rest = skip(text, parsed.end);
  if (rest !== text.length) {
    throw invalid(rest);
  }
  return { ...parsed, open };
}

function lineIndent(text: string, at: number) {
  const lineStart = text.lastIndexOf("\n", at - 1) + 1;
  return /^[ \t]*/u.exec(text.slice(lineStart, at))?.[0] ?? "";
}

function indented(value: unknown, indent: string) {
  return JSON.stringify(value, null, INDENT.length).replaceAll("\n", `\n${indent}`);
}

function splice(text: string, from: number, to: number, insert: string) {
  return `${text.slice(0, from)}${insert}${text.slice(to)}`;
}

/** `text` with the top-level `key` set to `value`; comments and other properties stay as written. */
function setKey(text: string, key: string, value: unknown) {
  const { members, open } = parseSettings(text);
  const existing = members.findLast((m) => m.key === key);
  if (existing) {
    const indent = lineIndent(text, existing.keyStart);
    return splice(text, existing.start, existing.end, indented(value, indent));
  }
  const last = members.at(-1);
  const indent = last ? lineIndent(text, last.keyStart) : INDENT;
  const member = `\n${indent}${JSON.stringify(key)}: ${indented(value, indent)}`;
  if (!last) {
    return splice(text, open + 1, open + 1, `${member}\n`);
  }
  return appendMember(text, last, member);
}

/** `member` on its own line after `last`, leaving `last`'s comma and inline comment on `last`'s line. */
function appendMember(text: string, last: Member, member: string) {
  LINE_TAIL.lastIndex = last.end;
  const tail = LINE_TAIL.exec(text);
  if (tail) {
    const lineEnd = last.end + tail[0].length;
    const appended = splice(text, lineEnd, lineEnd, member);
    return tail.groups?.["comma"] ? appended : splice(appended, last.end, last.end, ",");
  }
  const after = skip(text, last.end);
  if (text[after] === ",") {
    return splice(text, after + 1, after + 1, member);
  }
  return splice(text, last.end, last.end, `,${member}`);
}

async function loadSettings(file: string): Promise<SettingsFile> {
  const handle = Bun.file(file);
  const raw = (await handle.exists()) ? await handle.text() : "";
  const text = raw.trim() ? raw : EMPTY;
  try {
    return { path: file, text, value: parseSettings(text).value };
  } catch (error) {
    throw new Error(`${file}: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
}

/** Owner-only: the file holds the AHP connectionToken. */
function saveSettings(file: SettingsFile, changes: Settings) {
  let { text } = file;
  for (const [key, value] of Object.entries(changes)) {
    text = setKey(text, key, value);
  }
  mkdirSync(path.dirname(file.path), { recursive: true });
  writeFileSync(file.path, text, { mode: 0o600 });
  ownerOnly(file.path);
}

function hostsOf(settings: Settings, key: string): unknown[] {
  const value = settings[key];
  return Array.isArray(value) ? value : [];
}

function isNamed(entry: unknown, name: string): entry is HostEntry {
  return typeof entry === "object" && entry !== null && "name" in entry && entry.name === name;
}

/** `hosts` with `host` in place of its first same-named entry (keeping that entry's other fields), or appended. */
function upserted(hosts: unknown[], host: AgentHost) {
  const at = hosts.findIndex((e) => isNamed(e, host.name));
  const others = hosts.filter((e) => !isNamed(e, host.name));
  const existing = hosts[at];
  if (!isNamed(existing, host.name)) {
    return [...others, host];
  }
  others.splice(at, 0, { ...existing, ...host });
  return others;
}

function hostAddress(port: number) {
  return `127.0.0.1:${port}/ahp`;
}

async function serveLine(config: Config) {
  const info = await liveDaemon(config.home);
  return info
    ? `serve: running (port ${info.port})`
    : "serve: not running; start it with `pan serve`";
}

export async function vscodeSetup(config: Config, target: VscodeTarget, port: number) {
  const host: AgentHost = {
    address: hostAddress(port),
    name: target.name,
    connectionToken: ensureAhpToken(config.home),
  };
  const file = await loadSettings(target.settings);
  const hosts = HOST_KEYS.map((key) => [key, upserted(hostsOf(file.value, key), host)]);
  saveSettings(file, { [ENABLED_KEY]: true, ...Object.fromEntries(hosts) });
  return [
    `settings: ${target.settings}`,
    `host: ${host.address} (${target.name})`,
    await serveLine(config),
  ];
}

export async function vscodeRemove(target: VscodeTarget) {
  const file = await loadSettings(target.settings);
  const keys = HOST_KEYS.filter((key) =>
    hostsOf(file.value, key).some((e) => isNamed(e, target.name)),
  );
  if (keys.length === 0) {
    return [`no "${target.name}" host in ${target.settings}`];
  }
  const kept = keys.map((key) => [
    key,
    hostsOf(file.value, key).filter((e) => !isNamed(e, target.name)),
  ]);
  saveSettings(file, Object.fromEntries(kept));
  return [`removed "${target.name}" from ${target.settings}`];
}

type TokenState = "missing" | "matches" | "differs from";

function tokenState(home: string, entries: (HostEntry | undefined)[]): TokenState {
  const token = readAhpToken(home);
  if (!token) {
    return "missing";
  }
  return entries.every((e) => e?.connectionToken === token) ? "matches" : "differs from";
}

function addressOf(entry: HostEntry | undefined) {
  if (!entry) {
    return "missing";
  }
  return typeof entry.address === "string" ? entry.address : "no address";
}

export async function vscodeStatus(config: Config, target: VscodeTarget) {
  const { value } = await loadSettings(target.settings);
  const entries = HOST_KEYS.map((key) => hostsOf(value, key).find((e) => isNamed(e, target.name)));
  const enabled = value[ENABLED_KEY] === true;
  const token = tokenState(config.home, entries);
  return [
    `settings: ${target.settings}`,
    `${ENABLED_KEY}: ${enabled}`,
    ...HOST_KEYS.map((key, i) => `${key}: ${addressOf(entries[i])}`),
    `token: ${token} ${ahpTokenPath(config.home)}`,
    await serveLine(config),
    enabled && token === "matches" ? "configured" : "not configured; run `pan vscode setup`",
  ];
}
