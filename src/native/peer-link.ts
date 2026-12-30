import { WORKER_UPDATE } from "../shared/bridge.ts";
import { DeliveryUnknownError, errorText, NotSentError } from "../shared/errors.ts";
import { peerId } from "../shared/format.ts";
import { isCompaction } from "../shared/items.ts";
import { waitFor, waitTimeoutMs } from "../shared/wait.ts";
import type {
  Item,
  PanClient,
  PanEvent,
  PeerApi,
  PeerParent,
  PeerParents,
  PeerWait,
  PendingPrompt,
  SendRequest,
  SessionDetail,
  SessionInfo,
  StartRequest,
  WaitEntry,
  WaitRequest,
  WaitResult,
} from "../types.ts";
import { PeerSession } from "./peer-session.ts";

interface Sent {
  /** a session here, or one on the other machine written `HOST/ID` */
  parent: string;
  id: string;
}

/** What a remote session owes whoever gave it work. */
interface Work extends Sent {
  /** as `LiveSession.owesParent`: the parent gets the result of its turns */
  owes: boolean;
  /** what the parent wasn't told yet */
  news: WaitEntry | null;
}

type WaitHow = Omit<WaitResult, "entries">;

interface Wait {
  parent: string;
  ids: string[];
  any: boolean;
  /** those that stood at a prompt from the start, which ends no wait */
  waiting: Set<string>;
  told: string[];
  /** null while it can't end yet, and once it has */
  resolve: ((result: WaitResult) => void) | null;
}

/** `wait` with this timeout tells how a session stands now. */
const AT_ONCE_SEC = 0.001;
const LOST = "session process exited; its reply may be incomplete";

function subjectOf(event: PanEvent) {
  if (event.type === "session") {
    return event.session.id;
  }
  if (event.type === "prompt") {
    return event.prompt.sessionId;
  }
  return "sessionId" in event ? event.sessionId : null;
}

function isDropped(error: unknown) {
  return error instanceof NotSentError || error instanceof DeliveryUnknownError;
}

/**
 * One machine's pan. Its events, in order, decide what each turn there owes and to whom, by the rules of the core
 * there (`markSender`, `isWorking`). A session is read whole only when events were lost or it wasn't followed before.
 */
export class PeerLink {
  private readonly host: string;
  private readonly client: PanClient;
  private readonly parents: PeerParents;
  private readonly sessions = new Map<string, PeerSession>();
  private works: Work[] = [];
  private waits: Wait[] = [];
  /** messages on their way there */
  private sends: Sent[] = [];
  private starts = 0;
  /** false from a dropped connection until the events missed are in */
  private current = true;
  private readonly lost = new AbortController();

  constructor(host: string, client: PanClient, parents: PeerParents) {
    this.host = host;
    this.client = client;
    this.parents = parents;
  }

  apiFor(parent: PeerParent): PeerApi {
    const { client } = this;
    return {
      resolveDir: client.resolveDir,
      sessions: client.sessions,
      detail: client.detail,
      interrupt: client.interrupt,
      configure: client.configure,
      start: async ({ parentId: _parentId, ...req }) => this.start(parent, req),
      send: async ({ callerId: _callerId, ...req }) => this.send(parent.id, req),
      wait: async (req, signal) => this.wait(parent.id, req, signal),
      release: async (id) => this.release(id),
    };
  }

  close() {
    this.client.close();
  }

  stateOf(id: string) {
    const session = this.sessions.get(id);
    return session?.compacting ? "idle" : session?.state;
  }

  /** Whether `parent` has a result coming: undelivered, or of work still going on. */
  awaits(parent: string): boolean {
    return this.works.some(
      (w) => w.parent === parent && (w.news !== null || (w.owes && this.isWorking(w.id))),
    );
  }

  observe(event: PanEvent) {
    if (event.type === "connection") {
      this.onConnection(event);
      return;
    }
    const id = subjectOf(event);
    const session = id === null ? null : this.session(id);
    if (session && !session.stale) {
      this.apply(session, event);
      this.settle();
    }
  }

  private ref(id: string) {
    return peerId({ host: this.host, id });
  }

  private isHere(parent: string) {
    return !parent.startsWith(this.ref(""));
  }

  private session(id: string) {
    const known = this.sessions.get(id) ?? new PeerSession(id);
    this.sessions.set(id, known);
    return known;
  }

  private of(id: string) {
    return this.works.filter((w) => w.id === id);
  }

  private isBusy(id: string) {
    return this.sends.some((s) => s.id === id) || Boolean(this.sessions.get(id)?.busy());
  }

  private isWorking(id: string) {
    return this.isBusy(id) || this.awaits(this.ref(id));
  }

  private own({ parent, id }: Sent) {
    const known = this.of(id).find((w) => w.parent === parent);
    if (known) {
      known.owes = true;
    } else {
      this.works.push({ parent, id, owes: true, news: null });
    }
  }

  private apply(session: PeerSession, event: PanEvent) {
    if (event.type === "session") {
      this.onSession(session, event.session);
    } else if (event.type === "turn") {
      this.onTurn(session, event);
    } else if (event.type === "item") {
      this.onItem(session, event.item);
    } else if (event.type === "delta") {
      session.append(event.itemId, event.text);
    } else {
      this.onPromptEvent(session, event);
    }
  }

  private onPromptEvent(session: PeerSession, event: PanEvent) {
    if (event.type === "prompt") {
      this.onPrompt(session, event.prompt);
    } else if (event.type === "prompt_resolved") {
      const left = session.prompts.filter((p) => p.id !== event.promptId);
      this.keepPrompts(session, left);
    }
  }

  private onSession(session: PeerSession, info: SessionInfo) {
    const { attached, running, state } = session;
    session.update(info);
    if (info.attached && !attached) {
      this.onAttached(session, info);
    }
    if (!info.attached) {
      // A failed start tells its caller itself.
      this.leave(session, running && state !== "starting");
    }
  }

  /** A new session's first message is its starter's, whom a start from here names only once it returns. */
  private onAttached(session: PeerSession, { state, parentId }: SessionInfo) {
    const parent = this.ref(parentId ?? "");
    if (state === "starting") {
      session.whole = true;
      session.fresh = true;
    }
    if (state === "starting" && (parentId || this.starts > 0)) {
      session.expected.push(parent);
      this.own({ parent, id: session.id });
    } else if (state === "running" && parentId) {
      this.own({ parent, id: session.id });
    }
  }

  private onItem(session: PeerSession, item: Item) {
    if (item.kind === "tool" && item.status !== "running" && item.name.includes("wait_sessions")) {
      this.wasTold(session.id);
    }
    const joins = session.running && !session.fresh;
    if (session.add(item) && item.kind === "user" && !isCompaction(item)) {
      this.onMessage(session, item.text, joins);
    }
  }

  /** As `markSender`; a worker's update changes nothing about what is owed. */
  private onMessage(session: PeerSession, text: string, joins: boolean) {
    const { id } = session;
    if (text.startsWith(WORKER_UPDATE)) {
      this.wasTold(id);
      return;
    }
    const working = joins || this.awaits(this.ref(id));
    for (const work of this.of(id)) {
      work.owes &&= working;
    }
    const parent = this.senderTo(session);
    if (parent) {
      this.own({ parent, id });
    }
  }

  /** Nobody is named for a message sent there: one that comes during the parent's own turn counts as the parent's. */
  private senderTo({ id, expected, parentId }: PeerSession) {
    const sent = expected.shift() ?? this.takeSend(this.sends.find((s) => s.id === id));
    if (sent) {
      return sent;
    }
    return parentId && this.sessions.get(parentId)?.running ? this.ref(parentId) : null;
  }

  private takeSend(sent: Sent | undefined) {
    this.sends = this.sends.filter((s) => s !== sent);
    return sent?.parent;
  }

  /** A session there got, by an update or a wait, what its own workers had to tell. */
  private wasTold(id: string) {
    for (const work of this.works.filter((w) => w.parent === this.ref(id))) {
      work.news = null;
    }
  }

  private onTurn(session: PeerSession, { phase, error }: Extract<PanEvent, { type: "turn" }>) {
    if (phase === "started") {
      session.startTurn();
    } else {
      this.endTurn(session, error);
    }
  }

  private endTurn(session: PeerSession, error: string | null) {
    if (session.endTurn(error)) {
      this.report(session, { ...session.entry(), state: error ? "error" : "idle" });
    }
  }

  private onPrompt(session: PeerSession, prompt: PendingPrompt) {
    session.prompts = [...session.prompts, prompt];
    this.report(session, { ...session.entry(), state: "waiting" });
  }

  private keepPrompts(session: PeerSession, prompts: PendingPrompt[]) {
    session.prompts = prompts;
    for (const work of prompts.length > 0 ? [] : this.of(session.id)) {
      work.news = work.news?.prompt ? null : work.news;
    }
  }

  private report(session: PeerSession, entry: WaitEntry) {
    for (const work of this.of(session.id).filter((w) => w.owes)) {
      work.news = entry;
    }
  }

  /** Its process is gone: it owes nothing until it is sent work again. */
  private detach(session: PeerSession) {
    const { id, closing } = session;
    session.leave();
    for (const work of this.of(id)) {
      work.owes = false;
      work.news = closing ? null : work.news;
    }
    this.works = this.works.filter((w) => w.parent !== this.ref(id));
    if (closing) {
      this.parents.peerReleased(this.ref(id));
    }
  }

  /** After every change: ends the waits it settles, then tells the parents here the rest. */
  private settle() {
    this.works = this.works.filter(
      (w) => (w.owes || w.news) && (this.starts > 0 || w.parent !== this.ref("")),
    );
    for (const wait of this.waits) {
      this.check(wait);
    }
    for (const work of this.works.filter((w) => this.canTell(w))) {
      this.tell(work, work.news);
      work.news = null;
    }
  }

  private canTell({ parent, id }: Work) {
    return (
      this.current &&
      this.isHere(parent) &&
      !this.sessions.get(id)?.closing &&
      !this.waits.some((w) => w.parent === parent && w.ids.includes(id))
    );
  }

  private tell({ parent, id }: Work, news: WaitEntry | null) {
    if (news) {
      this.parents.peerUpdate(parent, { ...news, id: this.ref(id) });
    }
  }

  private onConnection({ state, resync, reason }: Extract<PanEvent, { type: "connection" }>) {
    if (state === "open") {
      void this.catchUp(Boolean(resync));
    } else if (state === "disconnected") {
      void this.lose(reason ?? "disconnected");
    } else if (state === "closed") {
      this.lost.abort(new Error("the connection is closed"));
    } else if (this.waits.length > 0 || this.works.some((w) => this.isHere(w.parent))) {
      this.pause();
    } else {
      this.close();
    }
  }

  /** Prompts not delivered yet may be answered meanwhile, so they are held until it is known. */
  private pause() {
    this.current = false;
    for (const work of this.works.filter((w) => this.isHere(w.parent) && !w.news)) {
      if (this.sessions.get(work.id)?.prompts.length) {
        work.news = this.parents.peerTakeBack(work.parent, this.ref(work.id));
      }
    }
  }

  private async catchUp(resync: boolean) {
    if (resync) {
      this.forget();
    }
    try {
      // Workers come after their parents, whose transcripts tell which results they got.
      for (const session of [...this.sessions.values()].filter((s) => s.stale).toReversed()) {
        await this.recover(session);
      }
      // The events missed come before this reply.
      await this.client.version();
    } catch {
      // Dropped again: the next connection starts over.
      return;
    }
    this.current = true;
    this.settle();
  }

  /** Keeps only what matters to sessions here, to be read again. */
  private forget() {
    const kept = new Set([...this.sessions.keys()].filter((id) => this.matters(id)));
    this.works = this.works.filter((w) => kept.has(w.id));
    for (const session of this.sessions.values()) {
      session.stale = true;
      if (!kept.has(session.id)) {
        this.sessions.delete(session.id);
      }
    }
  }

  private matters(id: string): boolean {
    return (
      this.waits.some((w) => w.ids.includes(id)) ||
      this.of(id).some(
        ({ parent }) => this.isHere(parent) || this.matters(parent.slice(this.ref("").length)),
      )
    );
  }

  private async recover(session: PeerSession) {
    try {
      await this.read(session);
    } catch (error) {
      if (isDropped(error)) {
        throw error;
      }
      const owed = this.isWorking(session.id);
      session.close("error", `its result can't be read · ${errorText(error)}`);
      this.leave(session, owed);
    }
  }

  /** Events go on being applied once the transcript is in; the reply to `wait` then tells if a turn is over. */
  private async read(session: PeerSession) {
    const detail = await this.client.detail(session.id);
    if (session.stale && detail.session.attached) {
      this.replay(session, detail);
    }
    session.load(detail);
    const { entries, timedOut } = await this.client.wait({
      ids: [session.id],
      timeoutSec: AT_ONCE_SEC,
    });
    for (const entry of entries) {
      this.stand(session, entry, timedOut);
    }
    this.settle();
  }

  private stand(session: PeerSession, { attached, state, error }: WaitEntry, busy: boolean) {
    const ended = !busy && session.busy();
    if (!attached) {
      // Without an exit on record: that pan restarted, and the turn went with it.
      const lost = ended && state === "idle";
      session.close(lost ? "closed" : state, lost ? LOST : error);
      this.leave(session, ended);
    } else if (ended) {
      session.expected = [];
      this.endTurn(session, error);
    }
  }

  private leave(session: PeerSession, owed: boolean) {
    if (owed) {
      this.report(session, session.entry());
    }
    this.detach(session);
  }

  /** What the lost events told, as far as the transcript shows it. */
  private replay(session: PeerSession, { items, prompts }: SessionDetail) {
    const next = items.findIndex(({ id }) => id === session.last) + 1;
    if (session.last !== null && next === 0) {
      // Another process runs it now.
      const cut = session.busy();
      session.close("closed", LOST);
      this.leave(session, cut);
    } else if (session.last !== null || session.whole) {
      session.read(items.slice(0, next));
      this.replayItems(session, items.slice(next));
    } else {
      session.running ||= session.expected.length > 0;
      session.expected = [];
    }
    for (const prompt of prompts.filter((p) => !session.prompts.some(({ id }) => id === p.id))) {
      this.onPrompt(session, prompt);
    }
    this.keepPrompts(session, prompts);
  }

  /** A turn ended where the next one started. */
  private replayItems(session: PeerSession, items: Item[]) {
    for (const item of items) {
      if (item.kind === "user" && !item.steer && session.running && !session.fresh) {
        this.endTurn(session, null);
      }
      this.onItem(session, item);
      session.running ||= item.kind !== "notice";
    }
  }

  private async lose(reason: string) {
    this.lost.abort(new Error(`connection lost · ${reason}`));
    // The waits it ended first give back what they held.
    await Bun.sleep(0);
    for (const work of this.works.filter((w) => this.isHere(w.parent))) {
      const { news } = work;
      this.tell(work, work.owes && this.isWorking(work.id) ? this.lostEntry(work, reason) : news);
    }
    this.close();
  }

  private lostEntry({ id, news }: Work, reason: string): WaitEntry {
    return {
      ...this.session(id).entry(),
      state: "error",
      reply: news?.reply ?? "",
      error: `connection lost, its result won't be sent · ${reason}`,
      prompt: null,
    };
  }

  private async start({ id: parent, permissions }: PeerParent, req: StartRequest) {
    this.starts += 1;
    try {
      const result = await this.client.start({ ...req, permissions });
      for (const { id } of result.sessions) {
        this.claim({ parent, id });
      }
      return result;
    } finally {
      this.starts -= 1;
      this.settle();
    }
  }

  /** Whatever a session started from here did before its start returned was for its starter. */
  private claim({ parent, id }: Sent) {
    const unnamed = this.ref("");
    const session = this.session(id);
    session.expected = session.expected.map((p) => (p === unnamed ? parent : p));
    for (const work of this.of(id).filter((w) => w.parent === unnamed)) {
      work.parent = parent;
    }
  }

  private async send(parent: string, { ids, ...req }: SendRequest) {
    const results = await Promise.allSettled(
      ids.map(async (id) => this.sendOne({ parent, id }, { ...req, ids: [id] })),
    );
    this.settle();
    const failed = results.flatMap((r) => (r.status === "rejected" ? [errorText(r.reason)] : []));
    if (failed.length > 0) {
      throw new Error(failed.join("\n"));
    }
  }

  /** Some agents show a message, and start its turn, only after they took it. */
  private async sendOne(sent: Sent, req: SendRequest) {
    this.sends.push(sent);
    try {
      await this.client.send(req);
      if (this.sends.includes(sent)) {
        this.session(sent.id).expected.push(sent.parent);
        this.own(sent);
      }
    } finally {
      this.takeSend(sent);
    }
  }

  private async release(id: string) {
    const session = this.session(id);
    session.closing = true;
    try {
      await this.client.release(id);
    } finally {
      session.closing = false;
      this.settle();
    }
  }

  private async wait(parent: string, req: WaitRequest, signal?: AbortSignal) {
    const ids = [...new Set(req.ids)];
    const caller = this.parents.peerWait(
      parent,
      ids.map((id) => this.ref(id)),
    );
    const any = req.mode === "any";
    const wait: Wait = { parent, ids, any, waiting: new Set(), told: [], resolve: null };
    this.waits.push(wait);
    try {
      const signals = [caller.turn, this.lost.signal, ...(signal ? [signal] : [])];
      return await this.outcome(wait, caller, AbortSignal.any(signals), req.timeoutSec);
    } finally {
      this.waits = this.waits.filter((w) => w !== wait);
      caller.leave(wait.told.map((id) => this.ref(id)));
      this.settle();
    }
  }

  private async outcome(wait: Wait, { wake }: PeerWait, stop: AbortSignal, timeoutSec?: number) {
    const timeoutMs = waitTimeoutMs(timeoutSec);
    stop.throwIfAborted();
    await waitFor(this.follow(wait.ids), stop);
    wait.waiting = new Set(wait.ids.filter((id) => this.session(id).state === "waiting"));
    const timer = setTimeout(() => this.end(wait, { timedOut: true }), timeoutMs);
    try {
      return await waitFor(this.ending(wait, wake), stop);
    } finally {
      clearTimeout(timer);
    }
  }

  /** A session pan doesn't run may have gone on without it, so it is read again each time. */
  private async follow(ids: string[]) {
    const unsure = ids.map((id) => this.session(id)).filter((s) => !s.whole || !s.attached);
    await Promise.all(unsure.map(async (session) => this.read(session)));
  }

  private async ending(wait: Wait, wake: AbortSignal) {
    return new Promise<WaitResult>((resolve) => {
      wait.resolve = resolve;
      this.check(wait);
      const woken = () => this.end(wait, { timedOut: false, interrupted: true });
      wake.addEventListener("abort", woken, { once: true });
      if (wake.aborted) {
        woken();
      }
    });
  }

  private check(wait: Wait) {
    for (const id of wait.waiting) {
      if (this.session(id).state !== "waiting") {
        wait.waiting.delete(id);
      }
    }
    const settled = wait.ids.filter((id) => this.isSettled(wait, id));
    if (wait.any ? settled.length > 0 : settled.length === wait.ids.length) {
      this.end(wait, { timedOut: false });
    }
  }

  /** As `isSettled` of the core's own wait. */
  private isSettled({ waiting }: Wait, id: string) {
    const session = this.session(id);
    if (session.stale) {
      return false;
    }
    if (session.state === "waiting") {
      return !waiting.has(id) && session.prompts.length > 0;
    }
    return !this.isBusy(id) && session.state !== "starting" && session.state !== "running";
  }

  /** What it hands over needs no update; whatever comes before the caller has it is held. */
  private end(wait: Wait, how: WaitHow) {
    const { parent, ids, resolve } = wait;
    if (!resolve) {
      return;
    }
    wait.resolve = null;
    wait.told = ids.filter((id) => this.isSettled(wait, id));
    for (const work of this.works) {
      if (work.parent === parent && wait.told.includes(work.id)) {
        work.news = null;
      }
    }
    resolve({ ...how, entries: ids.map((id) => this.session(id).entry()) });
  }
}
