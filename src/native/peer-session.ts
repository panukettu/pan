import { isCompaction, promptSummary } from "../shared/items.ts";
import type {
  Item,
  PendingPrompt,
  SessionDetail,
  SessionInfo,
  SessionState,
  TextItem,
  WaitEntry,
} from "../types.ts";

/** A session on another machine as its events tell it, kept the way `LiveSession` keeps it there. */
export class PeerSession {
  readonly id: string;
  profile: string;
  state: SessionState = "idle";
  attached = false;
  parentId: string | null = null;
  running = false;
  compacting = false;
  prompts: PendingPrompt[] = [];
  /** senders of the messages it took but hasn't shown yet, oldest first */
  expected: string[] = [];
  /** no message has come since its last turn ended */
  fresh = false;
  /** its reply and prompts are complete, not just what came since it was first heard of */
  whole = false;
  /** events were lost: those that follow are ignored until it is read again */
  stale = false;
  /** a release from here is in progress */
  closing = false;
  /** its newest item */
  last: string | null = null;
  private error: string | null = null;
  private reply: TextItem[] = [];
  private readonly seen = new Set<string>();

  constructor(id: string) {
    this.id = id;
    this.profile = id.slice(0, id.indexOf(":"));
  }

  busy() {
    return this.running || this.compacting || this.expected.length > 0;
  }

  entry(): WaitEntry {
    const { id, profile, state, attached, error } = this;
    const [prompt] = this.prompts;
    const texts = this.reply.flatMap(({ text }) => (text.trim() ? [text] : []));
    return {
      id,
      profile,
      state,
      attached,
      reply: texts.join("\n\n").trim(),
      error,
      prompt: prompt ? promptSummary(prompt) : null,
    };
  }

  update({ profile, state, attached, parentId }: SessionInfo) {
    this.profile = profile;
    this.state = state;
    this.attached = attached;
    this.parentId = parentId;
    this.running ||= state === "running" || state === "starting";
  }

  startTurn() {
    this.running = true;
    this.error = null;
  }

  /** False for a turn that compacted the context: it has no result. */
  endTurn(error: string | null) {
    const compacted = this.compacting;
    this.rest();
    this.fresh = true;
    if (!compacted) {
      this.error = error;
    }
    return !compacted;
  }

  rest() {
    this.running = false;
    this.compacting = false;
    this.prompts = [];
  }

  /** Its process is gone. */
  leave() {
    this.rest();
    this.expected = [];
    this.closing = false;
    this.seen.clear();
  }

  close(state: SessionState, error: string | null) {
    this.rest();
    this.stale = false;
    this.attached = false;
    this.state = state;
    this.error = error;
  }

  /** True when the item is new. */
  add(item: Item) {
    if (this.seen.has(item.id)) {
      this.reply = this.reply.map((r) =>
        r.id === item.id && item.kind === "assistant" ? item : r,
      );
      return false;
    }
    this.seen.add(item.id);
    this.last = item.id;
    this.fresh = false;
    this.place(item);
    return true;
  }

  append(itemId: string, text: string) {
    this.reply = this.reply.map((r) => (r.id === itemId ? { ...r, text: r.text + text } : r));
  }

  load({ session, items, prompts }: SessionDetail) {
    this.read(items);
    this.update(session);
    this.prompts = prompts;
    this.whole = true;
    this.stale = false;
  }

  /** Takes `items` as all there were so far. */
  read(items: Item[]) {
    const { fresh } = this;
    this.seen.clear();
    this.reply = [];
    for (const item of items) {
      this.add(item);
    }
    this.fresh = fresh;
  }

  /** The reply is the agent's text after the last message or tool call, compaction aside. */
  private place(item: Item) {
    if (isCompaction(item)) {
      this.compacting = !this.running;
      return;
    }
    if (item.kind === "user") {
      this.compacting = false;
    }
    if (this.compacting) {
      return;
    }
    if (item.kind === "user" || item.kind === "tool") {
      this.reply = [];
    } else if (item.kind === "assistant") {
      this.reply.push(item);
    }
  }
}
