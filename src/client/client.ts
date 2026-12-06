import { METHODS, parseFrame } from "../shared/methods.ts";
import { wire } from "../shared/wire.ts";
import type {
  ConnectOptions,
  ConnectionState,
  Listener,
  PanApi,
  PanClient,
  PanEvent,
  PanMethod,
  RpcResponse,
  StreamCursor,
  StreamHello,
} from "../types.ts";

export type * from "../types.ts";

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

interface Dialed {
  ws: WebSocket;
  hello: StreamHello;
}

/** `hello.seq` advances with every event and heartbeat: a redial resumes from there. */
interface Connection extends Dialed {
  url: string;
  options: ConnectOptions;
  /** aborting removes the current socket's listeners */
  unlisten: AbortController;
  pending: Map<number, Pending>;
  listeners: Set<Listener>;
  nextId: number;
  state: ConnectionState;
  delay: number;
  retry: ReturnType<typeof setTimeout> | undefined;
  watchdog: ReturnType<typeof setTimeout> | undefined;
}

type ConnectionEvent = Extract<PanEvent, { type: "connection" }>;
type Reply = Extract<RpcResponse, { id: number }>;

const PROTOCOL = "pan";
const FIRST_RETRY_MS = 200;
const MAX_RETRY_MS = 5000;
const MISSED_HEARTBEATS = 3;

function streamUrl(url: string, options: ConnectOptions, cursor: StreamCursor | null) {
  const target = new URL(url);
  const events = options.events ?? "all";
  target.searchParams.set("events", typeof events === "string" ? events : events.join(","));
  if (cursor) {
    target.searchParams.set("epoch", cursor.epoch);
    target.searchParams.set("since", String(cursor.seq));
  }
  return target.href;
}

/** The server's first frame is its hello; a socket that closes or says anything else first failed. */
async function firstHello(ws: WebSocket) {
  return new Promise<StreamHello>((resolve, reject) => {
    const fail = () => reject(new Error("no hello"));
    ws.addEventListener(
      "message",
      (message) => {
        const frame = parseFrame(String(message.data));
        return frame && "hello" in frame ? resolve(wire<StreamHello>(frame["hello"])) : fail();
      },
      { once: true },
    );
    ws.addEventListener("error", fail, { once: true });
    ws.addEventListener("close", fail, { once: true });
  });
}

async function tokenOf(options: ConnectOptions) {
  return typeof options.token === "string" ? options.token : options.token();
}

async function dial(url: string, options: ConnectOptions, cursor: StreamCursor | null) {
  const protocols = [PROTOCOL, `${PROTOCOL}.bearer.${await tokenOf(options)}`];
  const ws = new WebSocket(streamUrl(url, options, cursor), protocols);
  try {
    return { ws, hello: await firstHello(ws) };
  } catch {
    ws.close();
    throw new Error(`cannot reach pan at ${url}`);
  }
}

function emit(conn: Connection, event: PanEvent) {
  for (const listener of conn.listeners) {
    listener(event);
  }
}

function notify(conn: Connection, event: ConnectionEvent) {
  conn.state = event.state;
  emit(conn, event);
}

function settle(conn: Connection, reply: Reply) {
  const waiter = conn.pending.get(reply.id);
  conn.pending.delete(reply.id);
  if ("error" in reply) {
    waiter?.reject(new Error(reply.error));
  } else {
    waiter?.resolve(reply.result);
  }
}

function onMessage(conn: Connection, message: MessageEvent) {
  armWatchdog(conn);
  const frame = parseFrame(String(message.data));
  if (!frame) {
    return;
  }
  const data = wire<RpcResponse>(frame);
  if ("event" in data) {
    conn.hello.seq = data.seq;
    emit(conn, data.event);
  } else if ("heartbeat" in data) {
    conn.hello.seq = data.heartbeat;
  } else if ("id" in data) {
    settle(conn, data);
  }
}

function rejectPending(conn: Connection) {
  for (const waiter of conn.pending.values()) {
    waiter.reject(new Error("pan connection closed"));
  }
  conn.pending.clear();
}

/** A listener may have closed the client while handling `reconnecting`. */
function scheduleRetry(conn: Connection) {
  if (conn.state === "closed") {
    return;
  }
  conn.retry = setTimeout(() => void retry(conn), conn.delay);
  conn.delay = Math.min(conn.delay * 2, MAX_RETRY_MS);
}

/** The socket closed, or went silent past the heartbeat budget (half-open): reject calls and redial. */
function drop(conn: Connection) {
  conn.unlisten.abort();
  conn.unlisten = new AbortController();
  clearTimeout(conn.watchdog);
  conn.ws.close();
  rejectPending(conn);
  if (conn.state === "closed") {
    return;
  }
  notify(conn, { type: "connection", state: "reconnecting" });
  scheduleRetry(conn);
}

function armWatchdog(conn: Connection) {
  clearTimeout(conn.watchdog);
  conn.watchdog = setTimeout(() => drop(conn), conn.hello.heartbeatMs * MISSED_HEARTBEATS);
}

function listen(conn: Connection) {
  const { signal } = conn.unlisten;
  conn.ws.addEventListener("message", (message) => onMessage(conn, message), { signal });
  conn.ws.addEventListener("close", () => drop(conn), { signal });
  armWatchdog(conn);
}

async function redial(conn: Connection) {
  try {
    return await dial(conn.url, conn.options, conn.hello);
  } catch {
    return null;
  }
}

/** Resume from the last seen event; the server replays what was missed or says to resync. */
async function retry(conn: Connection) {
  conn.retry = undefined;
  const dialed = await redial(conn);
  if (conn.state === "closed") {
    return dialed?.ws.close();
  }
  if (!dialed) {
    return scheduleRetry(conn);
  }
  conn.delay = FIRST_RETRY_MS;
  conn.ws = dialed.ws;
  conn.hello = dialed.hello;
  listen(conn);
  return notify(conn, { type: "connection", state: "open", resync: dialed.hello.resync });
}

async function call(conn: Connection, method: PanMethod, params: unknown[]) {
  if (conn.ws.readyState !== WebSocket.OPEN) {
    throw new Error("pan connection closed");
  }
  conn.nextId += 1;
  const id = conn.nextId;
  const result = await new Promise((resolve, reject) => {
    conn.pending.set(id, { resolve, reject });
    conn.ws.send(JSON.stringify({ id, method, params }));
  });
  return result;
}

function close(conn: Connection) {
  if (conn.state === "closed") {
    return;
  }
  clearTimeout(conn.retry);
  clearTimeout(conn.watchdog);
  notify(conn, { type: "connection", state: "closed" });
  conn.ws.close();
}

/**
 * A PanClient backed by a running `pan serve`, same surface as the in-process core. When the socket drops
 * (or stops sending heartbeats) it reconnects with backoff; in-flight calls reject, subscribers stay and get
 * `{type: "connection", state}` events, and missed events are replayed (`resync: false`) or lost (`resync: true`).
 */
export async function connect(url: string, options: ConnectOptions): Promise<PanClient> {
  const conn: Connection = {
    ...(await dial(url, options, null)),
    url,
    options,
    unlisten: new AbortController(),
    pending: new Map(),
    listeners: new Set(),
    nextId: 0,
    state: "open",
    delay: FIRST_RETRY_MS,
    retry: undefined,
    watchdog: undefined,
  };
  listen(conn);
  const stubs = METHODS.map((m) => [m, async (...params: unknown[]) => call(conn, m, params)]);
  const api = wire<PanApi>(Object.fromEntries(stubs));
  return {
    ...api,
    subscribe: (listener) => {
      conn.listeners.add(listener);
      return () => conn.listeners.delete(listener);
    },
    close: () => close(conn),
  };
}
