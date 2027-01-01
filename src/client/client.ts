import { DeliveryUnknownError, NotSentError, PermanentConnectError } from "../shared/errors.ts";
import { METHODS, parseFrame } from "../shared/methods.ts";
import { wire } from "../shared/wire.ts";
import type {
  ConnectOptions,
  ConnectionState,
  Endpoint,
  EndpointResolver,
  Listener,
  PanApi,
  PanClient,
  PanEvent,
  PanMethod,
  RpcResponse,
  StartRequest,
  StreamCursor,
  StreamHello,
} from "../types.ts";

export { DeliveryUnknownError, NotSentError, PermanentConnectError } from "../shared/errors.ts";
export type * from "../types.ts";

interface Pending {
  /** set only for calls in TIMED */
  started?: number;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

/** Calls the host answers right away, so their round trip measures the connection. */
const TIMED: ReadonlySet<PanMethod> = new Set([
  "hostInfo",
  "version",
  "sessions",
  "groups",
  "pending",
  "profiles",
  "settings",
  "detail",
  "catalog",
  "mcpServers",
  "listFolder",
  "fileChanges",
]);

type ConnectionEvent = Extract<PanEvent, { type: "connection" }>;
type Reply = Extract<RpcResponse, { id: number }>;
type StreamFrame = Exclude<RpcResponse, Reply | { hello: StreamHello }>;

interface Socket {
  latency: number | null;
  ws: WebSocket;
  endpoint: Endpoint;
  pending: Map<number, Pending>;
  nextId: number;
  unlisten: AbortController;
  watchdog: ReturnType<typeof setTimeout> | undefined;
}

interface Caller {
  hello: StreamHello;
  socket: Socket;
  state: ConnectionState;
}

interface Dialed {
  socket: Socket;
  hello: StreamHello;
  buffer: StreamFrame[];
}

interface Connection extends Caller {
  target: Endpoint | EndpointResolver;
  options: ConnectOptions;
  listeners: Set<Listener>;
  delay: number;
  retry: ReturnType<typeof setTimeout> | undefined;
  reason?: string;
  dialing?: AbortController;
  shutdown: AbortController;
}

const PROTOCOL = "pan";
const FIRST_RETRY_MS = 200;
const MAX_RETRY_MS = 5000;
const MISSED_HEARTBEATS = 3;
const HELLO_TIMEOUT_MS = 10_000;

function streamUrl(url: string, options: ConnectOptions, cursor: StreamCursor | null) {
  const target = new URL(url);
  const events = options.events ?? "all";
  target.searchParams.set("events", typeof events === "string" ? events : events.join(","));
  if (options.client) {
    target.searchParams.set("client", options.client);
  }
  if (cursor) {
    target.searchParams.set("epoch", cursor.epoch);
    target.searchParams.set("since", String(cursor.seq));
  }
  return target.href;
}

function openSocket(
  endpoint: Endpoint,
  options: ConnectOptions,
  cursor: StreamCursor | null,
  shutdown: AbortSignal,
): Socket {
  if (shutdown.aborted) {
    endpoint.close?.();
    throw new NotSentError();
  }
  try {
    const protocols = [PROTOCOL, `${PROTOCOL}.bearer.${endpoint.token}`];
    return {
      ws: new WebSocket(streamUrl(endpoint.url, options, cursor), protocols),
      endpoint,
      pending: new Map(),
      nextId: 0,
      latency: null,
      unlisten: new AbortController(),
      watchdog: undefined,
    };
  } catch {
    endpoint.close?.();
    throw new Error("cannot open pan connection");
  }
}

function settle(socket: Socket, reply: Reply) {
  const waiter = socket.pending.get(reply.id);
  socket.pending.delete(reply.id);
  if (waiter?.started !== undefined) {
    socket.latency = Math.round(performance.now() - waiter.started);
  }
  if ("error" in reply) {
    waiter?.reject(new Error(reply.error));
  } else {
    waiter?.resolve(reply.result);
  }
}

function stopListening(socket: Socket) {
  socket.unlisten.abort();
  clearTimeout(socket.watchdog);
}

function release(socket: Socket) {
  if (socket.unlisten.signal.aborted) {
    return;
  }
  stopListening(socket);
  dispose(socket);
}

function dispose(socket: Socket) {
  socket.ws.close();
  socket.endpoint.close?.();
  for (const waiter of socket.pending.values()) {
    waiter.reject(new DeliveryUnknownError());
  }
  socket.pending.clear();
}

function receive(socket: Socket, message: MessageEvent, stream: (frame: StreamFrame) => void) {
  const frame = parseFrame(String(message.data));
  if (!frame) {
    return;
  }
  const data = wire<RpcResponse>(frame);
  if ("id" in data) {
    settle(socket, data);
  } else if ("event" in data || "heartbeat" in data) {
    stream(data);
  }
}

function armWatchdog(socket: Socket, hello: StreamHello, fail: () => void) {
  clearTimeout(socket.watchdog);
  socket.watchdog = setTimeout(fail, hello.heartbeatMs * MISSED_HEARTBEATS);
}

function readStream(
  socket: Socket,
  hello: StreamHello,
  stream: (frame: StreamFrame) => void,
  fail: () => void,
) {
  socket.ws.addEventListener(
    "message",
    (message) => {
      armWatchdog(socket, hello, fail);
      receive(socket, message, stream);
    },
    { signal: socket.unlisten.signal },
  );
  armWatchdog(socket, hello, fail);
}

/** Install the replay buffer in the hello handler, before yielding to verification. */
async function firstHello(socket: Socket, shutdown: AbortSignal) {
  return new Promise<Dialed>((resolve, reject) => {
    const {
      ws,
      unlisten: { signal },
    } = socket;
    const fail = () => {
      release(socket);
      reject(new Error(`cannot reach pan at ${socket.endpoint.url}`));
    };
    socket.watchdog = setTimeout(fail, HELLO_TIMEOUT_MS);
    shutdown.addEventListener("abort", fail, { signal });
    ws.addEventListener("error", fail, { signal });
    ws.addEventListener("close", fail, { signal });
    ws.addEventListener(
      "message",
      (message) => {
        const frame = parseFrame(String(message.data));
        if (!frame || !("hello" in frame)) {
          return fail();
        }
        const hello = wire<StreamHello>(frame["hello"]);
        const buffer: StreamFrame[] = [];
        readStream(socket, hello, (data) => buffer.push(data), fail);
        resolve({ socket, hello, buffer });
      },
      { once: true, signal },
    );
  });
}

async function dial(
  target: Endpoint | EndpointResolver,
  options: ConnectOptions,
  cursor: StreamCursor | null,
  shutdown: AbortSignal,
) {
  const endpoint = typeof target === "function" ? await target(shutdown) : target;
  const socket = openSocket(endpoint, options, cursor, shutdown);
  try {
    const dialed = await firstHello(socket, shutdown);
    if (options.verify) {
      await options.verify(apiFor({ socket, hello: dialed.hello, state: "open" }));
    }
    if (socket.unlisten.signal.aborted || socket.ws.readyState !== WebSocket.OPEN) {
      throw new NotSentError();
    }
    return dialed;
  } catch (error) {
    release(socket);
    throw error;
  }
}

function emit(conn: Connection, event: PanEvent) {
  for (const listener of conn.listeners) {
    listener(event);
  }
}

function notify(conn: Connection, event: ConnectionEvent) {
  conn.state = event.state;
  if (event.state === "open") {
    delete conn.reason;
  } else if (event.reason) {
    conn.reason = event.reason;
  }
  emit(conn, event);
}

function subscribe(conn: Connection, listener: Listener) {
  conn.listeners.add(listener);
  const { state, reason } = conn;
  if (state === "reconnecting" || state === "disconnected") {
    listener({ type: "connection", state, ...(reason ? { reason } : {}) });
  }
  return () => conn.listeners.delete(listener);
}

function deliver(conn: Connection, frame: StreamFrame) {
  if ("event" in frame) {
    conn.hello.seq = frame.seq;
    emit(conn, frame.event);
  } else {
    conn.hello.seq = frame.heartbeat;
  }
}

function replay(conn: Connection, dialed: Dialed) {
  for (const frame of dialed.buffer) {
    if (conn.state !== "open" || conn.socket !== dialed.socket) {
      break;
    }
    deliver(conn, frame);
  }
  dialed.buffer.length = 0;
}

function scheduleRetry(conn: Connection) {
  if (conn.state !== "reconnecting") {
    return;
  }
  conn.retry = setTimeout(() => retry(conn), conn.delay);
  conn.delay = Math.min(conn.delay * 2, MAX_RETRY_MS);
}

function drop(conn: Connection) {
  release(conn.socket);
  if (conn.state === "closed") {
    return;
  }
  notify(conn, { type: "connection", state: "reconnecting" });
  scheduleRetry(conn);
}

function listen(conn: Connection, buffer: StreamFrame[]) {
  const { socket, hello } = conn;
  stopListening(socket);
  socket.unlisten = new AbortController();
  const { signal } = socket.unlisten;
  const fail = () => drop(conn);
  socket.ws.addEventListener("close", fail, { signal });
  socket.ws.addEventListener("error", fail, { signal });
  readStream(
    socket,
    hello,
    (frame) => (buffer.length > 0 ? buffer.push(frame) : deliver(conn, frame)),
    fail,
  );
}

function promote(conn: Connection, dialed: Dialed) {
  conn.socket = dialed.socket;
  conn.hello = dialed.hello;
  conn.delay = FIRST_RETRY_MS;
  listen(conn, dialed.buffer);
  notify(conn, { type: "connection", state: "open", resync: dialed.hello.resync });
  replay(conn, dialed);
}

function retry(conn: Connection) {
  if (conn.state !== "reconnecting") {
    return;
  }
  conn.retry = undefined;
  conn.dialing = new AbortController();
  void redial(conn, AbortSignal.any([conn.shutdown.signal, conn.dialing.signal]));
}

async function redial(conn: Connection, signal: AbortSignal) {
  let dialed: Dialed;
  try {
    dialed = await dial(conn.target, conn.options, conn.hello, signal);
  } catch (error) {
    if (signal.aborted) {
      return;
    }
    return error instanceof PermanentConnectError
      ? disconnect(conn, error.message)
      : scheduleRetry(conn);
  }
  if (signal.aborted) {
    return release(dialed.socket);
  }
  delete conn.dialing;
  promote(conn, dialed);
}

function disconnect(conn: Connection, reason?: string) {
  if (conn.state === "closed" || conn.state === "disconnected") {
    return;
  }
  clearTimeout(conn.retry);
  conn.retry = undefined;
  conn.dialing?.abort();
  release(conn.socket);
  notify(conn, { type: "connection", state: "disconnected", ...(reason ? { reason } : {}) });
}

function reconnect(conn: Connection) {
  if (conn.state !== "disconnected") {
    return;
  }
  conn.delay = FIRST_RETRY_MS;
  notify(conn, { type: "connection", state: "reconnecting" });
  retry(conn);
}

async function call(conn: Caller, method: PanMethod, params: unknown[]) {
  const { socket } = conn;
  if (conn.state !== "open" || socket.ws.readyState !== WebSocket.OPEN) {
    throw new NotSentError();
  }
  if (
    method === "start" &&
    conn.hello.appMcp !== true &&
    wire<StartRequest>(params[0]).appMcp !== undefined
  ) {
    throw new NotSentError("pan daemon does not support app MCP");
  }
  socket.nextId += 1;
  const id = socket.nextId;
  return new Promise((resolve, reject) => {
    socket.pending.set(id, {
      resolve,
      reject,
      ...(TIMED.has(method) && { started: performance.now() }),
    });
    try {
      socket.ws.send(JSON.stringify({ id, method, params }));
    } catch (error) {
      socket.pending.delete(id);
      reject(new NotSentError(undefined, { cause: error }));
    }
  });
}

function apiFor(conn: Caller) {
  const stubs = METHODS.map((m) => [m, async (...params: unknown[]) => call(conn, m, params)]);
  return wire<PanApi>(Object.fromEntries(stubs));
}

function close(conn: Connection) {
  if (conn.state === "closed") {
    return;
  }
  clearTimeout(conn.retry);
  conn.shutdown.abort();
  const active = !conn.socket.unlisten.signal.aborted;
  stopListening(conn.socket);
  try {
    notify(conn, { type: "connection", state: "closed" });
  } finally {
    if (active) {
      dispose(conn.socket);
    }
  }
}

export async function connect(
  target: Endpoint | EndpointResolver,
  options: ConnectOptions = {},
): Promise<PanClient> {
  const shutdown = new AbortController();
  const dialed = await dial(target, options, null, shutdown.signal);
  const conn: Connection = {
    socket: dialed.socket,
    hello: dialed.hello,
    target,
    options,
    shutdown,
    listeners: new Set(),
    state: "open",
    delay: FIRST_RETRY_MS,
    retry: undefined,
  };
  listen(conn, dialed.buffer);
  // Give the caller a turn to subscribe to events received during verification.
  if (dialed.buffer.length > 0) {
    setTimeout(() => replay(conn, dialed), 0);
  }
  return {
    ...apiFor(conn),
    latencyMs: () => (conn.state === "open" ? conn.socket.latency : null),
    subscribe: (listener) => subscribe(conn, listener),
    disconnect: (reason) => disconnect(conn, reason),
    reconnect: () => reconnect(conn),
    close: () => close(conn),
  };
}

export function wsUrl(port: number) {
  return `ws://127.0.0.1:${port}/ws`;
}
