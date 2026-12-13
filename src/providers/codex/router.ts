import type { ServerNotification } from "./protocol/ServerNotification.ts";
import type { ServerRequest } from "./protocol/ServerRequest.ts";

/** What a thread listens to: its notifications and the server's requests addressed to it. */
export interface ThreadListener {
  notify: (message: ServerNotification) => void;
  /** `respond` writes the reply at once, so replies keep the order they are given in. */
  request: (message: ServerRequest, respond: (result: unknown) => void) => void;
  exit: (error: string) => void;
}

/** How many sub-agent levels a request may climb to reach a thread pan listens to. */
const MAX_DEPTH = 8;

interface RoutedParams {
  threadId?: string;
  thread?: { id?: string; parentThreadId?: string | null };
  item?: { type?: string; senderThreadId?: string; receiverThreadIds?: string[] };
}

interface Routed {
  method?: string;
  params?: RoutedParams;
}

/**
 * Maps thread ids to listeners. Sub-agent (collab) threads have no listener of their own: their
 * approval requests are routed to the nearest ancestor thread pan drives.
 */
export class ThreadRouter {
  private readonly threads = new Map<string, ThreadListener>();
  private readonly parents = new Map<string, string>();

  listen(threadId: string, listener: ThreadListener) {
    this.threads.set(threadId, listener);
    return () => {
      if (this.threads.get(threadId) === listener) {
        this.threads.delete(threadId);
        this.pruneParents();
      }
    };
  }

  /** The thread's own listener; notifications are never forwarded to an ancestor. */
  own(threadId: string | undefined) {
    return this.threads.get(threadId ?? "");
  }

  /** The thread's listener, or the nearest ancestor's for a sub-agent thread. */
  owner(threadId: string | undefined) {
    let id = threadId;
    for (let depth = 0; depth < MAX_DEPTH && id; depth += 1) {
      const listener = this.threads.get(id);
      if (listener) {
        return listener;
      }
      id = this.parents.get(id);
    }
    return undefined;
  }

  /** Learn parent links from `thread/started` (parentThreadId) and collab tool items (receivers). */
  learn(message: Routed) {
    if (message.method === "thread/started") {
      this.learnThread(message.params?.thread);
    }
    this.learnItem(message.params?.item);
  }

  get size() {
    return this.threads.size;
  }

  all() {
    return [...this.threads.values()];
  }

  clear() {
    this.threads.clear();
    this.parents.clear();
  }

  private pruneParents() {
    for (const child of this.parents.keys()) {
      if (!this.owner(child)) {
        this.parents.delete(child);
      }
    }
  }

  private learnThread(thread: RoutedParams["thread"]) {
    if (thread?.id && thread.parentThreadId) {
      this.parents.set(thread.id, thread.parentThreadId);
    }
  }

  private learnItem(item: RoutedParams["item"]) {
    if (item?.type !== "collabAgentToolCall" || !item.senderThreadId) {
      return;
    }
    for (const child of item.receiverThreadIds ?? []) {
      this.parents.set(child, item.senderThreadId);
    }
  }
}
