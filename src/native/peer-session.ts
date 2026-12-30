import { bringsOnly } from "../shared/bridge.ts";
import * as text from "../shared/items.ts";
import type {
  Item,
  PanEvent,
  PendingPrompt,
  SessionDetail,
  SessionState,
  WaitEntry,
} from "../types.ts";

/** The end of a turn or an open prompt, for whoever follows the session. */
export interface Report {
  promptId: string | null;
  entry: WaitEntry;
}

const BUSY: SessionState[] = ["starting", "running", "waiting"];
const EXITED = "session process exited";

function newestId(items: Item[]) {
  return text.beforeCompaction(items).findLast((i) => i.kind !== "notice")?.id ?? null;
}

/** A session on another machine that one here follows, as its events tell it. */
export class PeerSession {
  readonly id: string;
  /** events are ignored until it is read */
  stale = true;
  /** a turn began or ended while it was read */
  moved = false;
  prompts = new Set<string>();
  private readonly ref: string;
  private readonly follower: string;
  private info: Pick<WaitEntry, "profile" | "state" | "attached"> = {
    profile: "",
    state: "starting",
    attached: true,
  };
  private compacting = false;
  /** from the last message or tool call on, or more */
  private items: Item[] = [];
  /** how the last turn reported ended */
  private newest: string | null = null;
  private reply = "";
  private error: string | null = null;

  constructor(id: string, ref: string, follower: string) {
    this.id = id;
    this.ref = ref;
    this.follower = follower;
  }

  get ended() {
    return !this.info.attached && !this.stale;
  }

  /** One that compacts its context has finished its work. */
  get state() {
    return this.compacting ? "idle" : this.info.state;
  }

  busy() {
    return BUSY.includes(this.info.state);
  }

  apply(event: PanEvent): Report[] {
    if (event.type === "session") {
      const cut = BUSY.includes(this.state) && !event.session.attached;
      this.info = event.session;
      return cut ? [this.endTurn(EXITED)] : [];
    }
    if (event.type === "turn") {
      return event.phase === "ended" ? this.onTurnEnd(event.error) : [];
    }
    if (event.type === "prompt") {
      return [this.onPrompt(event.prompt)];
    }
    if (event.type === "prompt_resolved") {
      this.prompts.delete(event.promptId);
    } else {
      this.onItem(event);
    }
    return [];
  }

  /** After a gap in its events. Once its process is gone, saved items have new ids and only their text tells. */
  load(detail: SessionDetail, error: string | null): Report[] {
    const cut = BUSY.includes(this.state);
    const asked = detail.prompts.filter(({ id }) => !this.prompts.has(id));
    this.take(detail);
    if (BUSY.includes(this.state)) {
      return asked.map((prompt) => this.onPrompt(prompt));
    }
    const { newest, reply, error: known } = this;
    const { attached } = this.info;
    const ended = attached
      ? this.finish(error)
      : [this.endTurn(`${EXITED}; its reply may be incomplete`)];
    const same = attached
      ? newest === this.newest && (!error || error === known)
      : reply === this.reply;
    return cut || !same ? ended : [];
  }

  /** Nothing more is heard of it. */
  gone(error: string): Report {
    this.info = { ...this.info, state: "error", attached: false };
    this.stale = false;
    this.prompts.clear();
    return this.report({ error });
  }

  private take({ session, items, prompts }: SessionDetail) {
    this.info = session;
    this.stale = false;
    this.prompts = new Set(prompts.map(({ id }) => id));
    this.items = items;
    this.compacting = this.busy() && text.beforeCompaction(items).length < items.length;
  }

  private onTurnEnd(error: string | null) {
    this.info = { ...this.info, state: "idle" };
    if (!this.compacting) {
      return this.finish(error);
    }
    this.compacting = false;
    this.items = text.beforeCompaction(this.items);
    return [];
  }

  /** Two sessions that follow each other would never end if told what only their own results set off. */
  private finish(error: string | null) {
    const at = this.items.findLastIndex(({ id }) => id === this.newest);
    const asks = this.items.slice(at + 1).flatMap((i) => (i.kind === "user" ? [i.text] : []));
    const echo = asks.every((ask) => bringsOnly(ask, [this.follower, this.id]));
    const ended = this.endTurn(error);
    return echo && asks.length > 0 ? [] : [ended];
  }

  private endTurn(error: string | null) {
    const newest = newestId(this.items);
    const silent = newest === this.newest;
    this.newest = newest;
    this.items = text.finalItems(this.items);
    this.reply = text.lastReply(this.items);
    this.error = error;
    return this.report({ error, reply: silent ? "" : this.reply });
  }

  private onPrompt(prompt: PendingPrompt): Report {
    this.prompts.add(prompt.id);
    const told = { prompt: text.promptSummary(prompt), reply: text.lastReply(this.items) };
    return { ...this.report(told), promptId: prompt.id };
  }

  private onItem(event: PanEvent) {
    if (event.type === "item") {
      const { item } = event;
      const at = this.items.findIndex(({ id }) => id === item.id);
      this.items.splice(at === -1 ? this.items.length : at, 1, { ...item });
      this.compacting = item.kind === "user" ? text.isCompaction(item) : this.compacting;
    } else if (event.type === "delta") {
      const item = this.items.findLast(({ id }) => id === event.itemId);
      if (item && "text" in item) {
        item.text += event.text;
      }
    }
  }

  private report(told: Partial<WaitEntry>): Report {
    const { profile, attached } = this.info;
    const about = { id: this.ref, profile, state: this.state, attached };
    return { promptId: null, entry: { ...about, reply: "", error: null, prompt: null, ...told } };
  }
}
