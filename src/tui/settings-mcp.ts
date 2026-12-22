import { StyledText, type TextChunk, bold } from "@opentui/core";

import { cells, clipCells } from "../native/cells.ts";
import { isJson, jsonText } from "../shared/config.ts";
import { wire } from "../shared/wire.ts";
import type { McpRelayConfig, McpServerStatus, McpServersPatch } from "../types.ts";
import { TONE, chunk } from "./theme.ts";

const NL = "\n";
const CURSOR = "› ";
const INDENT = "  ";
const NOTE_MIN = 6;
const MCP_TITLE =
  "settings · mcp · ↑↓ pick · tab providers · a add · e edit · d delete/reset · r refresh · esc closes";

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
  if (server.missingEnv.length === 0) {
    return { text: "ready", paint: TONE.green.fg };
  }
  return { text: `missing ${server.missingEnv.join(",")}`, paint: TONE.yellow.fg };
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

function detailLines(server: McpServerStatus) {
  const { config } = server;
  if (config.type === "http") {
    const headers = Object.entries(config.headers ?? {}).map(([k, v]) => `  header   ${k}: ${v}`);
    return [`  url      ${config.url}`, ...headers];
  }
  const args = config.args?.length ? [`  args     ${config.args.join(" ")}`] : [];
  const env = Object.entries(config.env ?? {}).map(([k, v]) => `  env      ${k}=${v}`);
  const cwd = config.cwd ? [`  cwd      ${config.cwd}`] : [];
  return [`  command  ${config.command}`, ...args, ...env, ...cwd];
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
  return [chunk(NL), ...lineOf([{ text: head, paint: TONE.subtle.fg }], width), ...lines];
}

export function mcpSettingsText(
  servers: McpServerStatus[],
  row: number,
  host: string | null,
  width: number,
) {
  const titleText = host
    ? `settings · mcp · ↑↓ pick · tab providers · esc closes · read-only on ${host}`
    : MCP_TITLE;
  const title = lineOf([{ text: titleText, paint: strong(TONE.cream.fg) }], width);
  if (servers.length === 0) {
    const empty = lineOf([{ text: "  (no MCP servers configured)", paint: TONE.subtle.fg }], width);
    return new StyledText([...title, chunk(NL), ...empty]);
  }
  const nameWidth = Math.max(...servers.map((s) => s.name.length)) + 4;
  const statusWidth = Math.max(...servers.map((s) => cells(statusOf(s).text)), 8) + 2;
  const rows = servers.flatMap((server, index) =>
    rowChunks(server, index === row, { name: nameWidth, status: statusWidth }, width),
  );
  return new StyledText([...title, chunk(NL), ...rows, ...detailChunks(servers[row], host, width)]);
}

const STARTER_SERVER: Record<string, McpRelayConfig> = {
  context7: {
    type: "http",
    url: "https://mcp.context7.com/mcp",
    headers: { CONTEXT7_API_KEY: "$CONTEXT7_API_KEY" },
  },
};

export function mcpEditTemplate(server: McpServerStatus | null) {
  return jsonText(server ? { [server.name]: server.config } : STARTER_SERVER);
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
