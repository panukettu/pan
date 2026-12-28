import { useEffect, useState, type Dispatch, type SetStateAction } from "react";

import {
  HOP_MS,
  flightPath,
  layoutSwarm,
  pulsing,
  route,
  type Flight,
  type Point,
  type Swarm,
  type SwarmNode,
} from "../src/shared/swarm.ts";
import type { SessionInfo } from "../src/types.ts";
import type { Workspace } from "./desk.ts";
import { hideFiles } from "./focus.ts";

interface Props {
  desk: Workspace;
}

interface View {
  graph: Swarm;
  sessions: SessionInfo[];
  selected: string;
}

function expire(prev: View, now: number) {
  const flights = prev.graph.flights.filter((f) => now - f.at < HOP_MS);
  const graph = layoutSwarm(prev.sessions, prev.selected, { nodes: prev.graph.nodes, flights });
  return { ...prev, graph };
}

function useGraph(desk: Workspace) {
  const { sessions, selected } = desk.snapshot();
  const [last, setLast] = useState(() => ({
    sessions,
    selected,
    graph: layoutSwarm(sessions, selected, { nodes: new Map(), flights: [] }),
  }));
  if (sessions !== last.sessions || selected !== last.selected) {
    setLast({ sessions, selected, graph: layoutSwarm(sessions, selected, last.graph) });
  }
  useEffect(
    () =>
      desk.api.subscribe((event) => {
        if (event.type === "swarm") {
          const flight = { ...event, at: performance.now() };
          const current = desk.snapshot();
          setLast((prev) => {
            const { nodes, flights } = prev.graph;
            const graph = layoutSwarm(current.sessions, current.selected, {
              nodes,
              flights: [...flights, flight],
            });
            return { sessions: current.sessions, selected: current.selected, graph };
          });
        }
      }),
    [desk],
  );
  useExpiry(last.graph.flights[0], setLast);
  return last.graph;
}

function useExpiry(first: Flight | undefined, setLast: Dispatch<SetStateAction<View>>) {
  useEffect(() => {
    if (!first) {
      return undefined;
    }
    const timer = setTimeout(
      () => {
        const now = performance.now();
        setLast((prev) => expire(prev, now));
      },
      Math.ceil(first.at + HOP_MS - performance.now()),
    );
    return () => clearTimeout(timer);
  }, [first, setLast]);
}

function x({ column }: Point) {
  return Math.max(7, 28 + column * 62);
}

function y({ row }: Point) {
  return 32 + row * 58;
}

function path(points: Point[]) {
  return points.map((point, i) => `${i === 0 ? "M" : "L"} ${x(point)} ${y(point)}`).join(" ");
}

function edges(graph: Swarm) {
  const links = [...graph.nodes.values()].map((child) => {
    const parent = graph.nodes.get(child.parentId ?? "");
    return parent && <path key={child.id} d={path(route(parent, child))} />;
  });
  return (
    <>
      {links}
      {graph.flights.map((f) => (
        <path
          key={`${f.at}-${f.from}-${f.to}`}
          d={path(flightPath(graph, f))}
          stroke="var(--path)"
          opacity={0.45}
        />
      ))}
    </>
  );
}

function hop(graph: Swarm, flight: Flight) {
  const d = path(flightPath(graph, flight));
  return (
    <span
      key={`${flight.at}-${flight.from}-${flight.to}`}
      className="swarm-hop"
      role="img"
      aria-label={flight.kind}
      style={{ offsetPath: `path('${d}')`, animationDuration: `${HOP_MS}ms` }}
    />
  );
}

function button(desk: Workspace, node: SwarmNode) {
  return (
    <button
      type="button"
      key={node.id}
      className="swarm-node"
      aria-label={`${node.profile} ${node.status} ${node.title}`}
      data-status={node.status}
      aria-current={desk.snapshot().selected === node.id}
      style={{ left: x(node) - 16, top: y(node) - 24 }}
      onClick={(event) => {
        event.currentTarget.closest("section")?.hidePopover();
        void desk.select(node.id);
      }}
    >
      <span className={pulsing(node) ? "swarm-ring pulse" : "swarm-ring"} />
      <span className="swarm-info">
        <b>{node.profile}</b> <span>{node.status}</span>
        <span title={node.title}>{node.title}</span>
      </span>
    </button>
  );
}

function Graph({ desk }: Props) {
  const graph = useGraph(desk);
  const nodes = [...graph.nodes.values()];
  const height = Math.max(32, ...nodes.map(y)) + 32;
  const minWidth = Math.max(28, ...nodes.map(x)) + 205;
  const recent = graph.flights.at(-1);
  return (
    <>
      <header>
        <strong>Swarm map</strong>
        <span>{nodes.length}</span>
        {recent && <b>◆ {recent.kind}</b>}
        <button
          type="button"
          aria-label="Close swarm map"
          popoverTarget="swarm"
          popoverTargetAction="hide"
        >
          ×
        </button>
      </header>
      <div className="swarm-scroll">
        <div className="swarm-tree" style={{ height, minWidth }}>
          <svg width="100%" height={height} aria-hidden="true">
            {edges(graph)}
          </svg>
          {nodes.map((node) => button(desk, node))}
          {graph.flights.map((f) => hop(graph, f))}
        </div>
      </div>
    </>
  );
}

export function SwarmMap({ desk }: Props) {
  const [open, setOpen] = useState(false);
  return (
    <section
      id="swarm"
      className="tool-panel"
      popover="manual"
      aria-label="Swarm map"
      onToggle={({ newState }) => {
        if (newState === "open") {
          hideFiles();
        }
        setOpen(newState === "open");
      }}
    >
      {open && <Graph desk={desk} />}
    </section>
  );
}
