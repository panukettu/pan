import { DeliveryUnknownError, errorText, NotSentError } from "../shared/errors.ts";
import { peerId } from "../shared/format.ts";
import { waitFor } from "../shared/wait.ts";
import type {
  PanClient,
  PanEvent,
  PeerApi,
  PeerParent,
  PeerParents,
  PeerWork,
  SendRequest,
  StartRequest,
  WaitEntry,
  WaitRequest,
} from "../types.ts";
import { PeerSession, type Report } from "./peer-session.ts";
import { connectRemote, type RemoteOps } from "./remote.ts";

/** A session here is told of every turn and prompt of a remote one, until either is gone. */
interface Follow {
  parentId: string;
  session: PeerSession;
  /** messages from the parent on their way there */
  sending: number;
  /** the parent started it, or a message got there */
  sure: boolean;
  /** what the parent wasn't told yet */
  news: Report[];
}

/** `wait` with this timeout tells how a session stands now. */
const AT_ONCE_SEC = 0.001;

function subjectOf(event: PanEvent) {
  if (event.type === "session") {
    return event.session.id;
  }
  if (event.type === "prompt") {
    return event.prompt.sessionId;
  }
  return "sessionId" in event ? event.sessionId : "";
}

function isDropped(error: unknown) {
  return error instanceof NotSentError || error instanceof DeliveryUnknownError;
}

function waitLost(host: string) {
  return `connection to ${host} lost; results of sessions you started or messaged there will arrive as updates`;
}

/** The pan of one machine and the sessions there that sessions here follow. */
export class PeerLink implements PeerWork {
  private readonly host: string;
  private readonly parents: PeerParents;
  private readonly ops: Partial<RemoteOps>;
  private client: PanClient | null = null;
  private dialing: Promise<PanClient> | null = null;
  private connected = false;
  private follows: Follow[] = [];
  private readonly waits = new Set<{ parentId: string; ids: string[] }>();

  constructor(host: string, parents: PeerParents, ops: Partial<RemoteOps>) {
    this.host = host;
    this.parents = parents;
    this.ops = ops;
  }

  async api({ id: self, permissions }: PeerParent, signal?: AbortSignal): Promise<PeerApi> {
    this.dialing ??= this.dial();
    return {
      ...(await waitFor(this.dialing, signal)),
      start: async ({ parentId: _parentId, ...req }) => this.start(self, { ...req, permissions }),
      send: async ({ callerId: _callerId, ...req }) => this.send(self, req),
      wait: async ({ callerId: _callerId, ...req }, stop) => this.wait(self, req, stop),
      release: async (id) => this.release(self, id),
    };
  }

  close() {
    if (this.client) {
      this.client.close();
      this.client = null;
      this.dialing = null;
    }
  }

  private get remote() {
    if (!this.client) {
      throw new NotSentError();
    }
    return this.client;
  }

  /** Held are what a wait may hand over, a failed message, and prompts that may be answered by now. */
  news(parentId: string) {
    const waited = [...this.waits].flatMap((w) => (w.parentId === parentId ? w.ids : []));
    return this.follows
      .filter((f) => f.parentId === parentId && f.sure && !waited.includes(f.session.id))
      .flatMap(({ session, news }) => {
        const known = this.connected && !session.stale;
        const told = news.filter(({ promptId }) => known || !promptId);
        return told.map(({ entry }) => Object.assign(entry, { state: session.state }));
      });
  }

  told(entries: WaitEntry[]) {
    for (const follow of this.follows) {
      follow.news = follow.news.filter(({ entry }) => !entries.includes(entry));
    }
    this.update();
  }

  owes(parentId: string) {
    return this.follows.some(
      (f) => f.parentId === parentId && (f.news.length > 0 || f.session.busy()),
    );
  }

  dropParent(parentId: string) {
    this.follows = this.follows.filter((f) => f.parentId !== parentId);
    this.update();
  }

  private async dial() {
    try {
      const client = await connectRemote(this.host, this.ops);
      this.client = client;
      this.connected = true;
      client.subscribe((event) => this.observe(event));
      return client;
    } catch (error) {
      this.dialing = null;
      throw error;
    }
  }

  private observe(event: PanEvent) {
    if (event.type === "connection") {
      this.onConnection(event);
      return;
    }
    const session = this.sessionOf(subjectOf(event));
    if (session && !session.stale) {
      this.report(session, session.apply(event));
    }
  }

  private onConnection({ state, resync, reason }: Extract<PanEvent, { type: "connection" }>) {
    this.connected = state === "open";
    for (const session of new Set(this.follows.map((f) => f.session))) {
      session.stale ||= Boolean(resync);
      if (state === "disconnected") {
        const error = `connection lost, so it sends no more updates · ${reason ?? state}`;
        this.report(session, [session.gone(error)]);
      } else if (this.connected && session.stale) {
        void this.read(session);
      }
    }
    if (state === "disconnected") {
      this.close();
    }
    this.update();
  }

  /** Reports what its events didn't, or would have. */
  private async read(session: PeerSession) {
    const { id } = session;
    try {
      const { entries } = await this.remote.wait({ ids: [id], timeoutSec: AT_ONCE_SEC });
      const detail = await this.remote.detail(id);
      this.report(session, session.load(detail, entries[0]?.error ?? null));
    } catch (error) {
      if (!isDropped(error)) {
        this.report(session, [session.gone(`its result can't be read · ${errorText(error)}`)]);
      }
    }
  }

  private report(session: PeerSession, reports: Report[]) {
    for (const follow of this.follows.filter((f) => f.session === session)) {
      follow.news.push(...structuredClone(reports));
    }
    this.update();
  }

  /** Drops answered prompts, follows that are over, and a lost connection that none needs. */
  private update() {
    this.follows = this.follows.filter((follow) => {
      const { session, sending, sure } = follow;
      follow.news = follow.news.filter(
        ({ promptId }) => promptId === null || session.prompts.has(promptId),
      );
      const open = session.attached || session.stale || follow.news.length > 0;
      return sending > 0 || (sure && open);
    });
    if (!this.connected && this.follows.length === 0) {
      this.close();
    }
    for (const { parentId } of this.follows.filter((f) => f.news.length > 0)) {
      this.parents.peerNews(parentId);
    }
  }

  private sessionOf(id: string) {
    return this.follows.find((f) => f.session.id === id)?.session;
  }

  private follow(parentId: string, id: string) {
    this.parents.peerParent(parentId);
    const session = this.sessionOf(id) ?? new PeerSession(id, peerId({ host: this.host, id }));
    const known = this.follows.find((f) => f.parentId === parentId && f.session === session);
    const follow = known ?? { parentId, session, sending: 0, sure: false, news: [] };
    this.follows = known ? this.follows : [...this.follows, follow];
    session.ready ??= this.read(session);
    return follow;
  }

  private async start(parentId: string, req: StartRequest) {
    const result = await this.remote.start(req);
    const follows = result.sessions.map(({ id }) => this.follow(parentId, id));
    for (const follow of follows) {
      follow.sure = true;
    }
    await Promise.all(follows.map(async ({ session }) => session.ready));
    return result;
  }

  private async send(parentId: string, { ids, ...req }: SendRequest) {
    const sent = await Promise.allSettled(
      ids.map(async (id) => this.sendOne(this.follow(parentId, id), { ...req, ids: [id] })),
    );
    const failed = sent.flatMap((r) => (r.status === "rejected" ? [errorText(r.reason)] : []));
    if (failed.length > 0) {
      throw new Error(failed.join("\n"));
    }
  }

  /** A session is read before its first message from here, so that nothing older is taken for news. */
  private async sendOne(follow: Follow, req: SendRequest) {
    follow.sending += 1;
    try {
      await follow.session.ready;
      follow.news = follow.sure ? follow.news : [];
      await this.remote.send(req);
      follow.sure = true;
    } catch (error) {
      const unknown = error instanceof DeliveryUnknownError;
      follow.session.stale ||= unknown;
      follow.sure ||= unknown;
      throw error;
    } finally {
      follow.sending -= 1;
      this.update();
    }
  }

  private async release(parentId: string, id: string) {
    if (this.connected) {
      this.follows = this.follows.filter((f) => f.parentId !== parentId || f.session.id !== id);
      this.update();
    }
    await this.remote.release(id);
  }

  private async wait(parentId: string, req: WaitRequest, signal?: AbortSignal) {
    const wait = { parentId, ids: req.ids };
    const { turn, wake, leave } = this.parents.peerWait(parentId);
    const stop = signal ? AbortSignal.any([turn, signal]) : turn;
    this.waits.add(wait);
    try {
      const result = await this.outcome(req, wake, stop);
      this.handOver(parentId, result.entries);
      return result;
    } catch (error) {
      throw isDropped(error) ? new Error(waitLost(this.host), { cause: error }) : error;
    } finally {
      this.waits.delete(wait);
      leave();
      this.update();
    }
  }

  /** The remote's own wait, unless a message reaches the caller first. */
  private async outcome(req: WaitRequest, wake: AbortSignal, stop: AbortSignal) {
    stop.throwIfAborted();
    const woken = new Promise<null>((resolve) => {
      wake.addEventListener("abort", () => resolve(null), { once: true });
    });
    const result = await waitFor(Promise.race([this.remote.wait(req), woken]), stop);
    if (result) {
      return result;
    }
    const now = this.remote.wait({ ids: req.ids, timeoutSec: AT_ONCE_SEC });
    return { ...(await waitFor(now, stop)), timedOut: false, interrupted: true };
  }

  /** What a wait returned as settled needs no update. */
  private handOver(parentId: string, entries: WaitEntry[]) {
    for (const { id, state, reply, error, prompt } of entries) {
      const follow = this.follows.find((f) => f.parentId === parentId && f.session.id === id);
      const held = follow?.news.find(
        ({ entry: e }) => e.reply === reply && e.error === error && e.prompt === prompt,
      );
      if (held && state !== "running") {
        this.told([held.entry]);
      }
    }
  }
}
