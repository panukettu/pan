import { WORKER_UPDATE } from "../shared/bridge.ts";
import { errorText } from "../shared/errors.ts";
import { peerId, splitPeerId } from "../shared/format.ts";
import { waitFor } from "../shared/wait.ts";
import type {
  PanClient,
  PanEvent,
  PeerApi,
  PeerParents,
  Peers,
  PeerWait,
  PeerWork,
  SendRequest,
  SessionInfo,
  SessionState,
  StartRequest,
  WaitEntry,
  WaitRequest,
  WaitResult,
} from "../types.ts";
import { connectRemote, type RemoteOps } from "./remote.ts";

/** What a remote session owes the session here that started it or sent it work. */
interface Work {
  parent: string;
  id: string;
  /** false once its result was reported */
  open: boolean;
  /** calls in progress that may bring the parent the result themselves */
  held: number;
  profile: string;
  state: SessionState;
  /** the prompt last reported */
  prompt: string | null;
}

/** `wait` with this timeout tells how a session stands now. */
const AT_ONCE_SEC = 0.001;
const BUSY: ReadonlySet<SessionState> = new Set(["starting", "running"]);

function requireCaller(id: string | undefined) {
  if (!id) {
    throw new Error("work on another machine needs the session here that asks for it");
  }
  return id;
}

async function woken(wake: AbortSignal) {
  return new Promise<null>((resolve) => {
    wake.addEventListener("abort", () => resolve(null), { once: true });
  });
}

/** A process gone without pan there seeing its turn end took the turn with it, e.g. when that pan restarted. */
function lostTurn(entry: WaitEntry): WaitEntry {
  const lost = !entry.attached && entry.state === "idle";
  return lost
    ? { ...entry, state: "closed", error: "session process exited; its reply may be incomplete" }
    : entry;
}

/** Takes in how the session stands; true when its parent is to be told. */
function isNews(work: Work, { prompt }: WaitEntry, settled: boolean) {
  if (prompt) {
    const news = prompt !== work.prompt;
    work.prompt = prompt;
    return news;
  }
  work.open = !settled;
  return settled;
}

/** What a wait's result says needs no update. A session just sent work can still show as idle there. */
function closeTold(works: Work[], told: WaitEntry[]) {
  for (const work of works.filter((w) => !BUSY.has(w.state))) {
    const entry = told.find((e) => e.id === work.id);
    if (entry) {
      isNews(work, entry, true);
    }
  }
}

/** One machine's pan: the connection and the work its sessions owe to sessions here. */
class PeerLink {
  readonly api: PeerApi;
  private readonly alias: string;
  private readonly client: PanClient;
  private readonly parents: PeerParents;
  private works: Work[] = [];

  constructor(alias: string, client: PanClient, parents: PeerParents) {
    this.alias = alias;
    this.client = client;
    this.parents = parents;
    this.api = {
      resolveDir: client.resolveDir,
      sessions: client.sessions,
      detail: client.detail,
      interrupt: client.interrupt,
      configure: client.configure,
      start: async (req) => this.start(req),
      send: async (req) => this.send(req),
      wait: async (req, signal) => this.wait(req, signal),
      release: async (id) => this.release(id),
    };
  }

  close() {
    this.works = [];
    this.client.close();
  }

  stateOf(id: string) {
    return this.of(id)[0]?.state;
  }

  owes(parentId: string) {
    return this.works.some((w) => w.parent === parentId && w.open);
  }

  observe(event: PanEvent) {
    if (event.type === "connection") {
      this.onConnection(event);
    } else if (event.type === "session") {
      this.onSession(event.session);
    } else if (event.type === "item" && event.item.kind === "user") {
      this.onMessage(event.sessionId, event.item.text);
    }
  }

  private ref(id: string) {
    return peerId({ host: this.alias, id });
  }

  private of(id: string) {
    return this.works.filter((w) => w.id === id);
  }

  private onConnection({ state, reason }: Extract<PanEvent, { type: "connection" }>) {
    if (state === "open") {
      this.checkAll(this.works);
    } else if (state === "disconnected") {
      this.lose(reason ?? "disconnected");
      this.close();
    } else if (state === "reconnecting" && this.works.length === 0) {
      this.close();
    }
  }

  private onSession(info: SessionInfo) {
    for (const work of this.of(info.id)) {
      work.state = info.state;
      work.profile = info.profile;
      work.prompt = info.state === "waiting" ? work.prompt : null;
    }
    if (!BUSY.has(info.state)) {
      void this.check(info.id);
    }
    if (!info.attached) {
      this.works = this.works.filter((w) => w.id !== info.id || w.open);
    }
  }

  /** A session that reported its result works on for its parent when its own workers report; not when someone there asks. */
  private onMessage(id: string, text: string) {
    for (const work of this.of(id)) {
      work.open ||= text.startsWith(WORKER_UPDATE);
    }
    this.works = this.works.filter((w) => w.id !== id || w.open);
  }

  /** Reports that the work is lost: nothing redials until the next call. */
  private lose(reason: string) {
    for (const { parent, id, profile } of this.works.filter((w) => w.open)) {
      this.parents.peerUpdate(parent, {
        id: this.ref(id),
        profile,
        state: "error",
        attached: false,
        reply: "",
        error: `connection lost, its result won't be sent · ${reason}`,
        prompt: null,
      });
    }
  }

  private checkAll(works: Work[]) {
    for (const id of new Set(works.map((w) => w.id))) {
      void this.check(id);
    }
  }

  /** Asks how a session stands and reports a turn that ended or a new prompt. */
  private async check(id: string) {
    if (!this.of(id).some((w) => w.open && w.held === 0)) {
      return;
    }
    try {
      const { entries, timedOut } = await this.client.wait({ ids: [id], timeoutSec: AT_ONCE_SEC });
      for (const entry of entries) {
        this.report(lostTurn(entry), !timedOut);
      }
    } catch {
      // The connection dropped: checked again once it reopens.
    }
  }

  private report(entry: WaitEntry, settled: boolean) {
    for (const work of this.of(entry.id).filter((w) => w.open)) {
      work.state = entry.state;
      work.profile = entry.profile;
      if (work.held === 0 && isNews(work, entry, settled)) {
        this.parents.peerUpdate(work.parent, { ...entry, id: this.ref(entry.id) });
      }
    }
    if (!entry.attached) {
      this.works = this.works.filter((w) => w.id !== entry.id || w.open);
    }
  }

  /** The turn may be over before the call that asked for it returned, so the session is checked at once. */
  private own(parent: string, id: string) {
    const asked = { open: true, state: "running" as const, prompt: null };
    const known = this.of(id).find((w) => w.parent === parent);
    if (known) {
      Object.assign(known, asked);
    } else {
      this.works.push({ parent, id, held: 0, profile: id.slice(0, id.indexOf(":")), ...asked });
    }
    void this.check(id);
  }

  private async start({ parentId, ...req }: StartRequest) {
    const parent = this.parents.peerParent(requireCaller(parentId));
    const result = await this.client.start({ ...req, permissions: parent.permissions });
    for (const { id } of result.sessions) {
      this.own(parent.id, id);
    }
    return result;
  }

  private async send({ callerId, ids, ...req }: SendRequest) {
    const parent = this.parents.peerParent(requireCaller(callerId));
    const results = await Promise.allSettled(
      ids.map(async (id) => {
        await this.client.send({ ...req, ids: [id] });
        this.own(parent.id, id);
      }),
    );
    const failed = results.flatMap((r) => (r.status === "rejected" ? [errorText(r.reason)] : []));
    if (failed.length > 0) {
      throw new Error(failed.join("\n"));
    }
  }

  private async wait({ callerId, ...req }: WaitRequest, signal?: AbortSignal) {
    const refs = req.ids.map((id) => this.ref(id));
    const watch = this.parents.peerWait(requireCaller(callerId), refs);
    const works = this.works.filter((w) => w.parent === watch.id && req.ids.includes(w.id));
    let told: WaitEntry[] = [];
    try {
      return await this.holding(works, async () => {
        const result = await this.outcome(req, watch, signal);
        told = result.entries.filter((e) => !BUSY.has(e.state));
        closeTold(works, told);
        return result;
      });
    } finally {
      watch.leave(told.map((e) => this.ref(e.id)));
    }
  }

  private async outcome(req: WaitRequest, watch: PeerWait, signal?: AbortSignal) {
    const stop = signal ? AbortSignal.any([watch.turn, signal]) : watch.turn;
    stop.throwIfAborted();
    const done = await waitFor(Promise.race([this.client.wait(req), woken(watch.wake)]), stop);
    if (done) {
      return done;
    }
    stop.throwIfAborted();
    const now = this.client.wait({ ids: req.ids, timeoutSec: AT_ONCE_SEC });
    const { entries } = await waitFor(now, stop);
    return { entries, timedOut: false, interrupted: true } satisfies WaitResult;
  }

  private async release(id: string) {
    const works = this.of(id);
    await this.holding(works, async () => {
      await this.client.release(id);
      this.works = this.works.filter((w) => w.id !== id);
    });
    for (const { parent } of works) {
      this.parents.peerReleased(parent, this.ref(id));
    }
  }

  /** Reports nothing about `works` during `call`, then what it left open. */
  private async holding<T>(works: Work[], call: () => Promise<T>) {
    for (const work of works) {
      work.held += 1;
    }
    try {
      return await call();
    } finally {
      for (const work of works) {
        work.held -= 1;
      }
      this.checkAll(works);
    }
  }
}

class PeerPool implements Peers, PeerWork {
  readonly hosts: readonly string[];
  private readonly parents: PeerParents;
  private readonly ops: Partial<RemoteOps>;
  private readonly links = new Map<string, PeerLink>();
  private readonly dials = new Map<string, Promise<PeerLink>>();
  private readonly shutdown = new AbortController();

  constructor(hosts: readonly string[], parents: PeerParents, ops: Partial<RemoteOps>) {
    this.hosts = hosts;
    this.parents = parents;
    this.ops = { ...ops, signal: this.shutdown.signal };
  }

  async api(host: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    this.shutdown.signal.throwIfAborted();
    if (!this.hosts.includes(host)) {
      const known = this.hosts.join(", ") || "none";
      throw new Error(`${JSON.stringify(host)} is not a configured remote host (${known})`);
    }
    const link = this.links.get(host) ?? (await waitFor(this.dial(host), signal));
    return link.api;
  }

  dispose() {
    for (const link of this.links.values()) {
      link.close();
    }
    this.shutdown.abort(new Error("pan is shutting down"));
  }

  stateOf(ref: string) {
    const peer = splitPeerId(ref, this.hosts);
    return peer ? this.links.get(peer.host)?.stateOf(peer.id) : undefined;
  }

  owes(parentId: string) {
    return [...this.links.values()].some((link) => link.owes(parentId));
  }

  private async dial(host: string) {
    const dialing = this.dials.get(host) ?? this.connect(host);
    this.dials.set(host, dialing);
    return dialing;
  }

  private async connect(host: string) {
    try {
      const client = await connectRemote(host, this.ops);
      return this.join(host, client);
    } finally {
      this.dials.delete(host);
    }
  }

  private join(host: string, client: PanClient) {
    const link = new PeerLink(host, client, this.parents);
    if (this.shutdown.signal.aborted) {
      link.close();
    }
    this.shutdown.signal.throwIfAborted();
    this.links.set(host, link);
    client.subscribe((event) => {
      link.observe(event);
      if (event.type === "connection" && event.state === "closed") {
        this.links.delete(host);
      }
    });
    return link;
  }
}

/** The pans on `hosts`, for sessions of `parents`. */
export function createPeers(
  hosts: readonly string[],
  parents: PeerParents,
  ops: Partial<RemoteOps> = {},
): Peers {
  const pool = new PeerPool(hosts, parents, ops);
  parents.trackPeers(pool);
  return pool;
}
