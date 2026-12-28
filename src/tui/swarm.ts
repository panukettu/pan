import { StyledText, bold, type TextChunk } from "@opentui/core";

import { cells, clipCells } from "../native/cells.ts";
import {
  HOP_MS,
  flightPath,
  layoutSwarm,
  pulsing,
  type Flight,
  type Point,
  type Swarm,
  type SwarmNode,
} from "../shared/swarm.ts";
import type { PanEvent } from "../types.ts";
import type { TuiState } from "./state.ts";
import { TONE, chunk } from "./theme.ts";

const TINT = {
  idle: TONE.green,
  starting: TONE.blue,
  running: TONE.cyan,
  waiting: TONE.yellow,
  failed: TONE.red,
  exited: TONE.subtle,
};

interface Frame {
  graph: Swarm;
  width: number;
  selected: string;
  spin: number;
  now: number;
  step: number;
}

function xOf(column: number, step: number) {
  return Math.max(0, 1 + column * step);
}

function position(path: Point[], step: number, progress: number) {
  const segments = path.slice(1).map((end, i) => {
    const start = path[i] ?? end;
    const dx = xOf(end.column, step) - xOf(start.column, step);
    const dy = end.row - start.row;
    return { start, dx, dy, length: Math.abs(dx) + Math.abs(dy) };
  });
  let offset = Math.floor(progress * segments.reduce((sum, s) => sum + s.length + 1, 0));
  for (const { start, dx, dy, length } of segments) {
    if (offset <= length) {
      return {
        x: xOf(start.column, step) + Math.sign(dx) * offset,
        row: start.row + Math.sign(dy) * offset,
      };
    }
    offset -= length + 1;
  }
  return null;
}

function connect(line: string[], col: number, step: number, bend: boolean) {
  if (bend) {
    line[col] = "╰";
    for (let i = 1; i < step; i += 1) {
      line[col + i] = "─";
    }
  } else {
    line[col] = line[col] === "╰" || line[col] === "├" ? "├" : "│";
  }
}

function outsideLane(graph: Swarm, row: number) {
  const visible = graph.flights.some((flight) => {
    const [, from, to] = flightPath(graph, flight);
    return (
      from?.column === -1 &&
      to &&
      row >= Math.min(from.row, to.row) &&
      row <= Math.max(from.row, to.row)
    );
  });
  return visible ? ["│"] : [];
}

function tracks({ graph, step }: Frame, row: number) {
  const line = outsideLane(graph, row);
  for (const child of graph.nodes.values()) {
    const parent = graph.nodes.get(child.parentId ?? "");
    if (parent && row > parent.row && row <= child.row) {
      const col = 1 + parent.column * step;
      connect(line, col, step, child.row === row);
    }
  }
  return line;
}

function signal(frame: Frame, flight: Flight) {
  const path = flightPath(frame.graph, flight);
  return position(path, frame.step, (frame.now - flight.at) / HOP_MS);
}

function ring(frame: Frame, node: SwarmNode) {
  if (pulsing(node)) {
    return frame.spin % 6 < 3 ? "◉" : "◎";
  }
  return node.status === "idle" ? "○" : "⊙";
}

function line(frame: Frame, row: number, node?: SwarmNode) {
  const rails = tracks(frame, row);
  const hits = frame.graph.flights.map((f) => signal(frame, f)).filter((p) => p?.row === row);
  const parts: TextChunk[] = [frame.selected === node?.id ? TONE.accent.fg("› ") : chunk("  ")];
  const column = node ? xOf(node.column, frame.step) : rails.length;
  const limit = Math.min(column, Math.max(0, frame.width - 25));
  for (let i = 0; i < limit; i += 1) {
    parts.push(
      hits.some((p) => p?.x === i) ? TONE.yellow.fg("◆") : TONE.subtle.fg(rails[i] ?? " "),
    );
  }
  if (node) {
    parts.push(
      ...label(
        frame,
        node,
        limit,
        hits.some((p) => p && p.x >= limit),
      ),
    );
  }
  return parts;
}

function label(frame: Frame, node: SwarmNode, limit: number, hit: boolean) {
  const dot = hit ? TONE.yellow.fg("◆ ") : TINT[node.status].fg(`${ring(frame, node)} `);
  const text = clipCells(
    `${node.profile}  ${node.status}  ${node.title}`,
    Math.max(0, frame.width - limit - 4),
  );
  return [dot, frame.selected === node.id ? bold(TONE.accent.fg(text)) : TONE.cream.fg(text)];
}

function header({ graph, width }: Frame) {
  const recent = graph.flights.at(-1);
  const title = `Swarm map  ${recent ? `◆ ${recent.kind}` : graph.nodes.size}`;
  return bold(TONE.accent.fg(clipCells(title, width)));
}

function render(frame: Frame, height: number) {
  const nodes = [...frame.graph.nodes.values()];
  const rows = new Map(nodes.map((n) => [n.row, n]));
  const last = Math.max(0, ...rows.keys());
  const visible = Math.max(1, height - 1);
  const current = frame.graph.nodes.get(frame.selected)?.row ?? 0;
  const top = Math.max(0, Math.min(current - Math.floor(visible / 2), last - visible + 1));
  const parts = height > 1 ? [header(frame)] : [];
  for (let i = top; i <= last && i < top + visible; i += 1) {
    if (parts.length) {
      parts.push(chunk("\n"));
    }
    parts.push(...line(frame, i, rows.get(i)));
  }
  return new StyledText(parts);
}

const MOVES: Record<string, number> = { down: 1, j: 1, up: -1, k: -1 };

export class SwarmPanel {
  private graph: Swarm = { nodes: new Map(), flights: [] };
  private selected: string;
  active = false;

  constructor(id: string) {
    this.selected = id;
  }

  hints(width: number) {
    const full =
      this.graph.nodes.size > 1 ? "↑↓ or j/k pick · enter open · esc close" : "esc close";
    const text = cells(full) <= width ? full : "↑↓ pick · enter open · esc close";
    return new StyledText([TONE.subtle.fg(clipCells(text, width))]);
  }

  observe(event: PanEvent) {
    if (event.type === "swarm") {
      this.graph.flights.push({ ...event, at: Date.now() });
    }
  }

  key(pressed: string) {
    const ids = [...this.graph.nodes.keys()];
    if (pressed === "enter") {
      return this.selected;
    }
    if (["escape", "q", "ctrl+c"].includes(pressed)) {
      return "";
    }
    const delta = MOVES[pressed] ?? 0;
    this.selected =
      ids[(ids.indexOf(this.selected) + delta + ids.length) % ids.length] ?? this.selected;
    return null;
  }

  draw(state: TuiState, width: number, height: number) {
    const now = Date.now();
    const flights = this.graph.flights.filter((f) => now - f.at < HOP_MS);
    this.graph = layoutSwarm(state.sessions, state.selected ?? "", {
      nodes: this.graph.nodes,
      flights,
    });
    const { nodes } = this.graph;
    if (!nodes.has(this.selected)) {
      this.selected = state.selected ?? "";
    }
    this.active = height > 0 && (this.graph.flights.length > 0 || nodes.values().some(pulsing));
    return render(
      {
        graph: this.graph,
        width,
        selected: this.selected,
        spin: state.spin,
        now,
        step: width < 55 ? 3 : 6,
      },
      height,
    );
  }
}
