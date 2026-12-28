import type { ServerWebSocket } from "bun";

import type { Pan } from "../core/pan.ts";
import type { EventFilter, PanEvent, RpcResponse, StreamCursor } from "../types.ts";

const BUFFER_SIZE = 4096;

export interface SocketData {
  filter: EventFilter;
  /** where a reconnecting client left off; null on a first connect */
  resume: StreamCursor | null;
  heartbeat: ReturnType<typeof setInterval> | undefined;
}

type Socket = ServerWebSocket<SocketData>;

interface Sequenced {
  seq: number;
  event: PanEvent;
}

/** A core's numbered event history (the last BUFFER_SIZE events) and the sockets it fans out to. */
export interface Stream {
  epoch: string;
  seq: number;
  buffer: Sequenced[];
  sockets: Set<Socket>;
}

interface Replay {
  resync: boolean;
  from: number;
  missed: Sequenced[];
}

/** One stream per core, so a server restarted over the same core keeps its epoch and replays across the gap. */
const streams = new WeakMap<Pan, Stream>();

function send(ws: Socket, encoded: string) {
  const sent = ws.send(encoded);
  if (sent === 0) {
    ws.close(4003, "backpressure");
  }
  return sent;
}

export function sendFrame(ws: Socket, frame: RpcResponse) {
  return send(ws, JSON.stringify(frame));
}

function sessionOf(event: PanEvent) {
  if ("sessionId" in event) {
    return event.sessionId;
  }
  if (event.type === "session") {
    return event.session.id;
  }
  return event.type === "prompt" ? event.prompt.sessionId : null;
}

function passes(filter: EventFilter, event: PanEvent) {
  if (typeof filter === "string") {
    return filter === "all";
  }
  const id = sessionOf(event);
  return id === null || filter.includes(id);
}

function deliver(ws: Socket, entry: Sequenced) {
  const event =
    entry.event.type === "item" &&
    entry.event.item.kind === "tool" &&
    entry.event.item.exitCode !== undefined
      ? { ...entry.event, replayed: true as const }
      : entry.event;
  return !passes(ws.data.filter, entry.event) || sendFrame(ws, { event, seq: entry.seq }) !== 0;
}

function record(stream: Stream, event: PanEvent) {
  stream.seq += 1;
  stream.buffer.push({ seq: stream.seq, event });
  if (stream.buffer.length > BUFFER_SIZE) {
    stream.buffer.shift();
  }
}

function publish(stream: Stream, event: PanEvent) {
  if (event.type !== "shell" && event.type !== "swarm") {
    record(stream, event);
  }
  let encoded: string | null = null;
  for (const ws of stream.sockets) {
    if (passes(ws.data.filter, event)) {
      encoded ??= JSON.stringify({ event, seq: stream.seq });
      send(ws, encoded);
    }
  }
}

export function streamOf(pan: Pan) {
  const existing = streams.get(pan);
  if (existing) {
    return existing;
  }
  const epoch = Buffer.from(crypto.getRandomValues(new Uint8Array(8))).toString("hex");
  const stream: Stream = { epoch, seq: 0, buffer: [], sockets: new Set() };
  pan.subscribe((event) => publish(stream, event));
  streams.set(pan, stream);
  return stream;
}

/** Missed events for a reconnecting client, or `resync` when they are gone (core restarted, or too long ago). */
function replay(stream: Stream, resume: StreamCursor | null): Replay {
  if (!resume) {
    return { resync: false, from: stream.seq, missed: [] };
  }
  if (resume.epoch !== stream.epoch || resume.seq < stream.seq - stream.buffer.length) {
    return { resync: true, from: stream.seq, missed: [] };
  }
  return {
    resync: false,
    from: resume.seq,
    missed: stream.buffer.filter((e) => e.seq > resume.seq),
  };
}

/** Hello, then replayed events, then live ones: all sent from here on, so nothing interleaves. */
export function join(stream: Stream, ws: Socket, heartbeatMs: number) {
  const { resync, from, missed } = replay(stream, ws.data.resume);
  const hello = { epoch: stream.epoch, seq: from, resync, heartbeatMs, appMcp: true };
  if (sendFrame(ws, { hello }) === 0 || !missed.every((entry) => deliver(ws, entry))) {
    return;
  }
  stream.sockets.add(ws);
  ws.data.heartbeat = setInterval(() => sendFrame(ws, { heartbeat: stream.seq }), heartbeatMs);
}

export function leave(stream: Stream, ws: Socket) {
  stream.sockets.delete(ws);
  clearInterval(ws.data.heartbeat);
}
