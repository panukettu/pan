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
  /** the latest read of the session */
  ready: Promise<void>;
  /** messages from the parent on their way there */
  sending: number;
  /** the parent started it, or a message got there */
  sure: boolean;
  /** only `news` is left of it */
  over: boolean;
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
        const now = { state: session.state, attached: !session.ended };
        return told.map(({ entry }) => Object.assign(entry, now));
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
    const id = subjectOf(event);
    for (const follow of this.open().filter((f) => f.session.id === id)) {
      const { session } = follow;
      session.moved ||= event.type === "turn";
      if (!session.stale) {
        this.report(follow, session.apply(event));
      }
    }
  }

  private onConnection({ state, resync, reason }: Extract<PanEvent, { type: "connection" }>) {
    this.connected = state === "open";
    for (const follow of this.open()) {
      const { session } = follow;
      session.stale ||= Boolean(resync);
      if (state === "disconnected") {
        const error = `connection lost, so it sends no more updates · ${reason ?? state}`;
        this.report(follow, [session.gone(error)]);
      } else if (this.connected && session.stale) {
        follow.ready = this.read(follow);
      }
    }
    if (state === "disconnected") {
      this.close();
    }
    this.update();
  }

  /** Reports what events didn't, or would have. What was there before the first message from here is no news. */
  private async read(follow: Follow) {
    const reports = await this.missed(follow.session);
    this.report(follow, follow.sure ? reports : []);
  }

  /** The error comes from one call, the reply from the next: both must tell of the same turn. */
  private async missed(session: PeerSession): Promise<Report[]> {
    const { id } = session;
    session.moved = false;
    try {
      const { entries } = await this.remote.wait({ ids: [id], timeoutSec: AT_ONCE_SEC });
      const detail = await this.remote.detail(id);
      return session.moved
        ? await this.missed(session)
        : session.load(detail, entries[0]?.error ?? null);
    } catch (error) {
      const unread = `its result can't be read · ${errorText(error)}`;
      return isDropped(error) ? [] : [session.gone(unread)];
    }
  }

  private report(follow: Follow, reports: Report[]) {
    follow.news.push(...reports);
    this.update();
  }

  /** Ends follows whose session is gone. Drops answered prompts, what is told, and a lost connection that none needs. */
  private update() {
    for (const follow of this.follows) {
      const { session, sending, sure, news } = follow;
      follow.news = news.filter(({ promptId }) => !promptId || session.prompts.has(promptId));
      follow.over ||= sending === 0 && (!sure || session.ended);
    }
    this.follows = this.follows.filter((f) => !f.over || (f.sure && f.news.length > 0));
    if (!this.connected && this.open().length === 0) {
      this.close();
    }
    for (const { parentId } of this.follows.filter((f) => f.news.length > 0)) {
      this.parents.peerNews(parentId);
    }
  }

  private open() {
    return this.follows.filter((f) => !f.over);
  }

  private follow(parentId: string, id: string) {
    this.parents.peerParent(parentId);
    const known = this.open().find((f) => f.parentId === parentId && f.session.id === id);
    if (known) {
      return known;
    }
    const session = new PeerSession(id, peerId({ host: this.host, id }));
    const about = { parentId, session, ready: Promise.resolve(), news: [] };
    const follow: Follow = { ...about, sending: 0, sure: false, over: false };
    this.follows.push(follow);
    follow.ready = this.read(follow);
    return follow;
  }

  private async start(parentId: string, req: StartRequest) {
    const result = await this.remote.start(req);
    const follows = result.sessions.map(({ id }) => this.follow(parentId, id));
    for (const follow of follows) {
      follow.sure = true;
    }
    await Promise.all(follows.map(async ({ ready }) => ready));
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

  /** Not before the session is read, as its events are ignored until then. */
  private async sendOne(follow: Follow, req: SendRequest) {
    follow.sending += 1;
    try {
      await follow.ready;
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

  /** The remote's own wait. What it returns is known here by then, so that it isn't told again. */
  private async settled(req: WaitRequest) {
    const read = this.open().filter((f) => req.ids.includes(f.session.id));
    await Promise.all(read.map(async ({ ready }) => ready));
    return this.remote.wait(req);
  }

  /** That, unless a message reaches the caller first. */
  private async outcome(req: WaitRequest, wake: AbortSignal, stop: AbortSignal) {
    stop.throwIfAborted();
    const woken = new Promise<null>((resolve) => {
      wake.addEventListener("abort", () => resolve(null), { once: true });
    });
    const result = await waitFor(Promise.race([this.settled(req), woken]), stop);
    if (result) {
      return result;
    }
    const now = this.remote.wait({ ids: req.ids, timeoutSec: AT_ONCE_SEC });
    return { ...(await waitFor(now, stop)), timedOut: false, interrupted: true };
  }

  /** What a wait returned as settled needs no update. */
  private handOver(parentId: string, entries: WaitEntry[]) {
    for (const { id, state, reply, error, prompt } of entries) {
      const follows = this.follows.filter((f) => f.parentId === parentId && f.session.id === id);
      const held = follows
        .flatMap(({ news }) => news)
        .find(({ entry: e }) => e.reply === reply && e.error === error && e.prompt === prompt);
      if (held && state !== "running") {
        this.told([held.entry]);
      }
    }
  }
}
