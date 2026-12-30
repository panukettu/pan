import type { SessionInfo, SessionState, SwarmHop } from "../types.ts";
import { descendantsOf } from "./filter.ts";

export const HOP_MS = 1200;
export interface Flight extends SwarmHop {
  at: number;
}

export interface Point {
  column: number;
  row: number;
}

export interface SwarmNode extends Point {
  id: string;
  parentId: string | null;
  title: string;
  profile: string;
  status: (typeof STATUS)[SessionState];
}

const STATUS = {
  starting: "starting",
  running: "running",
  waiting: "waiting",
  idle: "idle",
  error: "failed",
  closed: "exited",
} as const;

export function pulsing(node: SwarmNode) {
  return node.status === "running" || node.status === "starting";
}

function rootOf(selected: string, sessions: Map<string, SessionInfo>) {
  let root = sessions.get(selected);
  const seen = new Set<string>();
  while (root?.parentId && !seen.has(root.id)) {
    const parent = sessions.get(root.parentId);
    if (!parent) {
      break;
    }
    seen.add(root.id);
    root = parent;
  }
  return root;
}

const BUSY: ReadonlySet<SessionState> = new Set(["starting", "running", "waiting"]);

/** The sessions at work, with everyone above them. */
function busyIds(sessions: Map<string, SessionInfo>) {
  const busy = new Set<string>();
  for (const session of sessions.values()) {
    let at = BUSY.has(session.state) ? session : undefined;
    while (at && !busy.has(at.id)) {
      busy.add(at.id);
      at = sessions.get(at.parentId ?? "");
    }
  }
  return busy;
}

/** Busy siblings first. Within each part, those on the map keep their order and the rest go newest first. */
function tree(root: SessionInfo, sessions: Map<string, SessionInfo>, old: Map<string, SwarmNode>) {
  const busy = busyIds(sessions);
  const children = Map.groupBy(sessions.values(), (s) => s.parentId ?? "");
  children.delete("");
  for (const siblings of children.values()) {
    siblings.sort((a, b) => {
      const first = old.get(a.id)?.row ?? Infinity;
      const second = old.get(b.id)?.row ?? Infinity;
      return (
        Number(busy.has(b.id)) - Number(busy.has(a.id)) ||
        first - second ||
        b.updatedAt - a.updatedAt
      );
    });
  }
  return [root, ...descendantsOf(root.id, children)];
}

function node(session: SessionInfo, parent: SwarmNode | undefined, row: number): SwarmNode {
  return {
    id: session.id,
    parentId: parent?.id ?? null,
    profile: session.profile,
    title: session.name || session.title || session.nativeId,
    status: STATUS[session.state],
    column: parent ? parent.column + 1 : 0,
    row,
  };
}

function place(branch: SessionInfo[]) {
  const nodes = new Map<string, SwarmNode>();
  for (const session of branch) {
    nodes.set(session.id, node(session, nodes.get(session.parentId ?? ""), nodes.size));
  }
  return nodes;
}

/** A handoff can cross roots. Show its other endpoint only for the flight. */
function guests(
  nodes: Map<string, SwarmNode>,
  sessions: Map<string, SessionInfo>,
  flights: Flight[],
) {
  const members = new Set(nodes.keys());
  let row = [...nodes.values()].at(-1)?.row ?? 0;
  for (const { from, to } of flights) {
    const other = members.has(from) ? to : from;
    const session = sessions.get(other);
    if (session && !nodes.has(other) && members.has(from) !== members.has(to)) {
      row += 1;
      nodes.set(other, node(session, undefined, row));
    }
  }
}

export interface Swarm {
  nodes: Map<string, SwarmNode>;
  flights: Flight[];
}

export function layoutSwarm(sessions: SessionInfo[], selected: string, previous: Swarm): Swarm {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const root = rootOf(selected, byId);
  if (!root) {
    return { nodes: new Map(), flights: [] };
  }
  const nodes = place(tree(root, byId, previous.nodes));
  guests(nodes, byId, previous.flights);
  const flights = previous.flights.filter((f) => nodes.has(f.from) && nodes.has(f.to));
  return { nodes, flights };
}

/** Parent links bend at the child's row. Other traffic uses the outside lane. */
export function route(from: SwarmNode, to: SwarmNode): Point[] {
  if (to.parentId === from.id) {
    return [from, { column: from.column, row: to.row }, to];
  }
  if (from.parentId === to.id) {
    return [from, { column: to.column, row: from.row }, to];
  }
  return [from, { column: -1, row: from.row }, { column: -1, row: to.row }, to];
}

export function flightPath(swarm: Swarm, flight: Flight) {
  const from = swarm.nodes.get(flight.from);
  const to = swarm.nodes.get(flight.to);
  return from && to ? route(from, to) : [];
}
