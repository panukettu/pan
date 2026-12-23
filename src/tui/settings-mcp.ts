import { StyledText, type TextChunk, bold } from "@opentui/core";

import { cells, clipCells, wrapWords } from "../native/cells.ts";
import { stripTerminalEscapes } from "../shared/ansi.ts";
import { isJson, jsonText } from "../shared/config.ts";
import { wire } from "../shared/wire.ts";
import type {
  HttpMcpRelay,
  McpOAuthConfig,
  McpOAuthRequest,
  McpOAuthStatus,
  McpRelayConfig,
  McpServerStatus,
  McpServersPatch,
} from "../types.ts";
import { TONE, chunk } from "./theme.ts";

const NL = "\n";
const CURSOR = "› ";
const INDENT = "  ";
const NOTE_MIN = 6;
const MCP_TITLE = "↑↓ pick · a add · o add OAuth · e edit · d delete/reset · r refresh";

type Paint = (text: string) => TextChunk;

interface Part {
  text: string;
  paint: Paint;
  min?: number;
}

const strong =
  (paint: Paint): Paint =>
  (text) =>
    bold(paint(text));

interface SignIn {
  text: string;
  paint: Paint;
  /** the key hint of each action that applies */
  keys: Partial<Record<McpOAuthRequest["action"], string>>;
}

const SIGN_IN: Record<McpOAuthStatus["state"], SignIn> = {
  disconnected: { text: "signed out", paint: TONE.yellow.fg, keys: { login: "l sign in" } },
  pending: {
    text: "signing in…",
    paint: TONE.cyan.fg,
    keys: { login: "l reopen browser", logout: "x cancel" },
  },
  connected: { text: "connected", paint: TONE.green.fg, keys: { logout: "x sign out" } },
  error: {
    text: "sign-in failed",
    paint: TONE.red.fg,
    keys: { login: "l sign in", logout: "x sign out" },
  },
};

export function signInKeys({ oauth }: McpServerStatus) {
  return oauth ? Object.values(SIGN_IN[oauth.state].keys) : [];
}

/** Why `action` does not apply to `server` now; empty when it does. */
export function signInRefusal({ name, oauth }: McpServerStatus, action: McpOAuthRequest["action"]) {
  if (!oauth) {
    return `${name} has no OAuth settings`;
  }
  const { text, keys } = SIGN_IN[oauth.state];
  return keys[action] ? "" : `${name} · ${text}`;
}

function padCells(text: string, width: number) {
  return text + " ".repeat(Math.max(0, width - cells(text)));
}

function lineOf(parts: Part[], width: number): TextChunk[] {
  const line: TextChunk[] = [];
  let room = width;
  for (const { text, paint, min = 1 } of parts) {
    if (room < min) {
      break;
    }
    const shown = clipCells(text, room);
    line.push(paint(shown));
    room -= cells(shown);
  }
  return [...line, chunk(NL)];
}

function targetOf(config: McpRelayConfig) {
  return config.type === "http" ? config.url : [config.command, ...(config.args ?? [])].join(" ");
}

function statusOf(server: McpServerStatus): { text: string; paint: Paint } {
  if (server.missingEnv.length > 0) {
    return { text: `missing ${server.missingEnv.join(",")}`, paint: TONE.yellow.fg };
  }
  return server.oauth ? SIGN_IN[server.oauth.state] : { text: "ready", paint: TONE.green.fg };
}

function rowChunks(
  server: McpServerStatus,
  picked: boolean,
  widths: { name: number; status: number },
  width: number,
) {
  const accent = strong(TONE.accent.fg);
  const label = `${picked ? CURSOR : INDENT}${server.name}`.padEnd(widths.name);
  const kind = `${server.config.type.padEnd(6)}${server.builtin ? "web  " : "     "}`;
  const state = statusOf(server);
  return lineOf(
    [
      { text: label, paint: picked ? accent : TONE.cream.fg },
      { text: kind, paint: TONE.subtle.fg, min: 5 },
      { text: padCells(state.text, widths.status), paint: state.paint, min: NOTE_MIN },
      { text: targetOf(server.config), paint: TONE.subtle.fg, min: NOTE_MIN },
    ],
    width,
  );
}

function oauthLines({ authorizationUrl, scopes, redirectPort }: McpOAuthConfig) {
  const port = redirectPort ? `:${redirectPort}` : "";
  return [
    `  oauth    ${authorizationUrl}`,
    `  scopes   ${scopes.join(" ")}`,
    `  redirect http://127.0.0.1${port}/callback${port ? "" : " on any port"}`,
  ];
}

function httpLines({ url, headers, oauth }: HttpMcpRelay) {
  const entries = Object.entries(headers ?? {}).map(([k, v]) => `  header   ${k}: ${v}`);
  return [`  url      ${url}`, ...entries, ...(oauth ? oauthLines(oauth) : [])];
}

function detailLines({ config }: McpServerStatus) {
  if (config.type === "http") {
    return httpLines(config);
  }
  const args = config.args?.length ? [`  args     ${config.args.join(" ")}`] : [];
  const env = Object.entries(config.env ?? {}).map(([k, v]) => `  env      ${k}=${v}`);
  const cwd = config.cwd ? [`  cwd      ${config.cwd}`] : [];
  return [`  command  ${config.command}`, ...args, ...env, ...cwd];
}

function wrapped(text: string, paint: Paint, width: number) {
  return wrapWords(text, width).flatMap((line) => lineOf([{ text: line, paint }], width));
}

function signInError({ oauth }: McpServerStatus, width: number) {
  const reason = stripTerminalEscapes(oauth?.error ?? "").replaceAll(/[\s\p{Cc}]+/gu, " ");
  return reason ? wrapped(`  ${reason}`, TONE.red.fg, width) : [];
}

function detailChunks(server: McpServerStatus | undefined, host: string | null, width: number) {
  if (!server) {
    return [];
  }
  const note = server.builtin
    ? `${server.name} · web backend${server.custom ? " (overridden)" : " (default)"}`
    : `${server.name} · relayed as ${server.name}__<tool>`;
  const head = host ? `${note} · read-only on ${host}` : note;
  const lines = detailLines(server).flatMap((text) =>
    lineOf([{ text, paint: TONE.cream.fg }], width),
  );
  return [
    chunk(NL),
    ...lineOf([{ text: head, paint: TONE.subtle.fg }], width),
    ...lines,
    ...signInError(server, width),
  ];
}

export function mcpSettingsText(
  servers: McpServerStatus[],
  row: number,
  host: string | null,
  width: number,
) {
  const titleText = host ? `read-only on ${host} · ↑↓ pick` : MCP_TITLE;
  const title = lineOf([{ text: titleText, paint: TONE.cream.fg }], width);
  if (servers.length === 0) {
    const empty = lineOf([{ text: "  (no MCP servers configured)", paint: TONE.subtle.fg }], width);
    return new StyledText([...title, ...empty]);
  }
  const nameWidth = Math.max(...servers.map((s) => s.name.length)) + 4;
  const statusWidth = Math.max(...servers.map((s) => cells(statusOf(s).text)), 8) + 2;
  const rows = servers.flatMap((server, index) =>
    rowChunks(server, index === row, { name: nameWidth, status: statusWidth }, width),
  );
  return new StyledText([...title, ...rows, ...detailChunks(servers[row], host, width)]);
}

type McpServers = Record<string, McpRelayConfig>;

export const API_KEY_STARTER: McpServers = {
  context7: {
    type: "http",
    url: "https://mcp.context7.com/mcp",
    headers: { CONTEXT7_API_KEY: "$CONTEXT7_API_KEY" },
  },
};

export const OAUTH_STARTER: McpServers = {
  "my-server": {
    type: "http",
    url: "https://mcp.example.com/mcp",
    oauth: {
      clientId: "$MY_SERVER_CLIENT_ID",
      clientSecret: "$MY_SERVER_CLIENT_SECRET",
      authorizationUrl: "https://accounts.example.com/authorize",
      tokenUrl: "https://accounts.example.com/token",
      scopes: ["example.read"],
    },
  },
};

export function mcpEditTemplate(server: McpServerStatus) {
  return jsonText({ [server.name]: server.config });
}

/** The patch an edited file asks for; the `edited` server's name left out of it is a rename, so the old one goes. */
export function parseMcpEdit(text: string, edited: string | null): McpServersPatch {
  const parsed: unknown = JSON.parse(text);
  if (!isJson(parsed) || Object.keys(parsed).length === 0) {
    throw new Error("expected a JSON object mapping server name to config");
  }
  const patch = wire<McpServersPatch>(parsed);
  return edited === null || edited in patch ? patch : { ...patch, [edited]: null };
}
