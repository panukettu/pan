import { isJson } from "../shared/config.ts";
import { wire } from "../shared/wire.ts";
import type { AppMcp, DriverEvent, DriverSink, Listener, StartRequest } from "../types.ts";
import { checkAppEndpoint } from "./mcp-client.ts";

export interface AppOwner {
  signal: AbortSignal;
  emit: Listener;
}

const LOOPBACK = /^http:\/\/(?:127\.0\.0\.1|\[::1\]):[1-9]\d{0,4}(?:\/[\w./~-]*)?$/u;
const HEADER = /^(?:authorization|x-[a-z0-9-]+)$/iu;
const SERVER = /^[a-zA-Z][a-zA-Z0-9_-]{0,62}$/u;

function validHeader([name, value]: [string, unknown]) {
  return (
    HEADER.test(name) &&
    name.toLowerCase() !== "x-pan-session" &&
    typeof value === "string" &&
    /^[ -~]+$/u.test(value) &&
    value.trim() === value &&
    !value.includes("${")
  );
}

function validateName(app: AppMcp) {
  if (
    !isJson(app) ||
    typeof app.name !== "string" ||
    !SERVER.test(app.name) ||
    app.name.includes("__") ||
    app.name.toLowerCase() === "pan"
  ) {
    throw new Error("invalid app MCP server name");
  }
}

function validateApp(app: AppMcp) {
  validateName(app);
  if (typeof app.url !== "string" || !LOOPBACK.test(app.url) || !URL.canParse(app.url)) {
    throw new Error("app MCP requires a loopback HTTP URL with a port");
  }
  if (
    !isJson(app.headers) ||
    !Object.keys(app.headers).length ||
    !Object.entries(app.headers).every(validHeader)
  ) {
    throw new Error("app MCP requires valid Authorization or X- headers");
  }
}

function validateStart(req: StartRequest) {
  if (req.readOnly !== true || req.worktree !== "none" || req.permissions !== "ask") {
    throw new Error("app MCP requires readOnly, worktree none and permissions ask");
  }
  if (req.agents.length !== 1 || req.parentId !== undefined) {
    throw new Error("app MCP requires one independent agent");
  }
}

function partialSecret(text: string, secret: string) {
  const max = Math.min(text.length, secret.length - 1);
  for (let size = max; size > 0; size -= 1) {
    if (text.endsWith(secret.slice(0, size))) {
      return size;
    }
  }
  return 0;
}

export class AppBinding {
  readonly endpoint: AppMcp;
  readonly owner: AppOwner | undefined;
  private readonly secrets: string[];
  private readonly closed = new AbortController();
  private turn = new AbortController();
  private readonly pending = new Map<string, string>();

  constructor(req: StartRequest, owner?: AppOwner) {
    validateStart(req);
    const app = req.appMcp;
    if (!app) {
      throw new Error("missing app MCP endpoint");
    }
    validateApp(app);
    this.endpoint = { name: app.name, url: app.url, headers: { ...app.headers } };
    this.owner = owner;
    const values = Object.values(app.headers);
    this.secrets = [
      ...new Set([
        app.url,
        new URL(app.url).origin,
        ...values,
        ...values.map((v) => v.replace(/^Bearer +/iu, "")),
      ]),
    ];
    this.checkText(req.systemPrompt ?? "");
    this.checkText(req.text);
    this.checkText(req.cwd);
  }

  checkText(text: string) {
    if (typeof text !== "string" || this.redact(text) !== text) {
      throw new Error("invalid app MCP prompt or exposed credentials");
    }
  }

  redact(text: string) {
    let result = text;
    for (const secret of this.secrets) {
      result = result.replaceAll(secret, "[redacted]");
    }
    return result;
  }

  private delta(itemId: string, text: string) {
    const combined = this.redact((this.pending.get(itemId) ?? "") + text);
    let held = 0;
    for (const secret of this.secrets) {
      held = Math.max(held, partialSecret(combined, secret));
    }
    const split = combined.length - held;
    this.pending.set(itemId, combined.slice(split));
    return combined.slice(0, split);
  }

  forward(event: DriverEvent, sink: DriverSink) {
    if (event.type === "delta") {
      const text = this.delta(event.itemId, event.text);
      if (text) {
        sink({ ...event, text });
      }
      return;
    }
    if (event.type === "item") {
      this.pending.delete(event.item.id);
    }
    if (event.type === "turn" || event.type === "exit") {
      this.flush(sink);
    }
    sink(this.clean(event));
  }

  private flush(sink: DriverSink) {
    for (const [itemId, text] of this.pending) {
      if (text) {
        sink({ type: "delta", itemId, text });
      }
    }
    this.pending.clear();
  }

  private clean(event: DriverEvent): DriverEvent {
    const json = JSON.stringify(event, (key, value: unknown) =>
      typeof value === "string" && !["type", "kind", "phase"].includes(key)
        ? this.redact(value)
        : value,
    );
    return wire<DriverEvent>(JSON.parse(json));
  }

  checkOwner(signal?: AbortSignal) {
    if (this.owner?.signal !== signal) {
      throw new Error("app MCP session belongs to another connection");
    }
    this.checkLive();
  }

  checkLive() {
    if (this.closed.signal.aborted || this.owner?.signal.aborted) {
      throw new Error("app MCP session expired");
    }
  }

  interrupt() {
    this.turn.abort();
    this.turn = new AbortController();
  }

  async probe() {
    const { signal } = this.turn;
    const signals = [this.closed.signal, signal, AbortSignal.timeout(5000)];
    if (this.owner) {
      signals.push(this.owner.signal);
    }
    try {
      await checkAppEndpoint(this.endpoint, AbortSignal.any(signals));
    } finally {
      signal.throwIfAborted();
    }
    this.checkLive();
  }

  onDisconnect(close: () => void) {
    this.owner?.signal.addEventListener("abort", close, { once: true, signal: this.closed.signal });
  }

  close() {
    this.closed.abort();
  }
}
