import { errorText } from "../shared/errors.ts";
import {
  ID_LOOKUP,
  matchSessionId,
  peerId,
  providerPrefixOf,
  splitPeerId,
} from "../shared/format.ts";
import type {
  ConfigureRequest,
  InterruptOptions,
  PeerApi,
  ResolveDirRequest,
  SendRequest,
  SessionInfo,
  SessionQuery,
  StartRequest,
  WaitRequest,
} from "../types.ts";
import type { ToolContext } from "./tools.ts";

const SESSION_ID = /(?<![\w/])\w+:[\w-]+/gu;

/** Another machine's pan with its session ids written `HOST/ID`, in its errors too. */
class HostPan implements PeerApi {
  private readonly host: string;
  private readonly api: PeerApi;
  /** the calling session here, which a refusal may name */
  private readonly caller: string;

  constructor(host: string, api: PeerApi, caller: string) {
    this.host = host;
    this.api = api;
    this.caller = caller;
  }

  async resolveDir(req: ResolveDirRequest) {
    return this.api.resolveDir(req);
  }

  async start(req: StartRequest) {
    const result = await this.naming(this.api.start(req));
    return {
      ...result,
      sessions: result.sessions.map((s) => this.named(s)),
      errors: result.errors.map((e) => this.prefixed(e)),
    };
  }

  async sessions(query?: SessionQuery) {
    const found = await this.api.sessions(query);
    return found.map((s) => this.named(s));
  }

  async detail(id: string) {
    const detail = await this.naming(this.api.detail(this.bare(id)));
    return { ...detail, session: this.named(detail.session) };
  }

  async send(req: SendRequest) {
    const ids = req.ids.map((id) => this.bare(id));
    await this.naming(this.api.send({ ...req, ids }));
  }

  async wait(req: WaitRequest, signal?: AbortSignal) {
    const ids = req.ids.map((id) => this.bare(id));
    const result = await this.naming(this.api.wait({ ...req, ids }, signal));
    return { ...result, entries: result.entries.map((e) => ({ ...e, id: this.full(e.id) })) };
  }

  async interrupt(id: string, options?: InterruptOptions) {
    await this.naming(this.api.interrupt(this.bare(id), options));
  }

  async configure(req: ConfigureRequest) {
    await this.naming(this.api.configure({ ...req, id: this.bare(req.id) }));
  }

  async release(id: string) {
    await this.naming(this.api.release(this.bare(id)));
  }

  private bare(id: string) {
    return splitPeerId(id, [this.host])?.id ?? id;
  }

  private full(id: string) {
    return peerId({ host: this.host, id });
  }

  /** Both ids get the host, so a short `HOST/0b23` matches like a full id. */
  private named(session: SessionInfo): SessionInfo {
    return { ...session, id: this.full(session.id), nativeId: this.full(session.nativeId) };
  }

  private prefixed(text: string) {
    return text.replaceAll(SESSION_ID, (id) =>
      providerPrefixOf(id) && id !== this.caller ? this.full(id) : id,
    );
  }

  private async naming<T>(call: Promise<T>) {
    try {
      return await call;
    } catch (error) {
      throw new Error(this.prefixed(errorText(error)), { cause: error });
    }
  }
}

/** The pan of `host`, or this one for null. */
export async function panAt(ctx: ToolContext, host: string | null): Promise<PeerApi> {
  if (host === null) {
    return ctx.api;
  }
  const hosts = ctx.peers?.hosts ?? [];
  if (!ctx.peers || !hosts.includes(host)) {
    const known =
      hosts.length > 0 ? `configured: ${hosts.join(", ")}` : "no remote hosts configured";
    throw new Error(`unknown host "${host}"; ${known}`);
  }
  const { session } = await ctx.api.detail(ctx.self);
  return new HostPan(host, await ctx.peers.api(host, ctx.self, ctx.signal), session.id);
}

/** The host of `HOST/ID`; null for a session here, whose id never has a slash. */
export function hostOf(id: string) {
  const at = id.indexOf("/");
  return at === -1 ? null : id.slice(0, at);
}

function withoutHost(id: string) {
  return id.slice(id.indexOf("/") + 1);
}

interface IdMatch {
  host: string | null;
  id: string;
}

/** Like a local one in `matchSessionId`, a full remote id the listing left out goes through as it is. */
function isUnlisted(list: SessionInfo[], id: string) {
  return providerPrefixOf(withoutHost(id)) !== null && !list.some((s) => s.id.startsWith(id));
}

function matchId(list: SessionInfo[], { host, id }: IdMatch) {
  if (id.startsWith("bridge:") || (host !== null && isUnlisted(list, id))) {
    return id;
  }
  const listing = host === null ? "list_sessions" : `list_sessions with host "${host}"`;
  return matchSessionId(list, id, { listHint: `${listing} lists them`, allowUnknownFull: true });
}

async function lookup(api: PeerApi, ids: string[]) {
  const [id = "", ...others] = ids;
  if (others.length > 0) {
    return api.sessions({ limit: Number.MAX_SAFE_INTEGER });
  }
  const search = withoutHost(id);
  const provider = providerPrefixOf(search);
  return api.sessions({ limit: ID_LOOKUP, ...(provider ? { provider } : {}), search });
}

/** The full ids of sessions on one machine, and its pan. */
export async function resolveSessions(ctx: ToolContext, rawIds: string[]) {
  const ids = rawIds.map((raw) => raw.trim());
  if (ids.some((id) => !withoutHost(id))) {
    throw new Error("session id is required");
  }
  const [host = null, ...others] = new Set(ids.map(hostOf));
  if (others.length > 0) {
    throw new Error("session_ids must all be on one machine; make a call for each machine");
  }
  const api = await panAt(ctx, host);
  const list = ids.every((id) => id.startsWith("bridge:")) ? [] : await lookup(api, ids);
  return { host, api, ids: ids.map((id) => matchId(list, { host, id })) };
}

export async function resolveSession(ctx: ToolContext, raw: string) {
  const { host, api, ids } = await resolveSessions(ctx, [raw]);
  return { host, api, id: ids[0] ?? "" };
}
