import { homedir } from "node:os";

import type { DriverEvent, Item } from "../../types.ts";
import type { AcpHost } from "./host.ts";
import { AcpTimeline } from "./timeline.ts";

/** Folds driver events (items + text deltas) into a list of items, keyed by id. */
export function collector() {
  const items = new Map<string, Item>();
  const collect = (event: DriverEvent) => {
    if (event.type === "item") {
      items.set(event.item.id, event.item);
    }
    const item = event.type === "delta" ? items.get(event.itemId) : undefined;
    if (event.type === "delta" && item && item.kind !== "tool" && item.kind !== "notice") {
      items.set(item.id, { ...item, text: item.text + event.text });
    }
  };
  return { collect, items: () => [...items.values()] };
}

/**
 * Replays saved conversations through `session/load` on a host of its own, so a read never
 * replaces a live session's listener or closes it on the host that runs live sessions.
 * Concurrent reads of one conversation share a single load.
 */
export class AgyHistory {
  private readonly host: AcpHost;
  private readonly reads = new Map<string, Promise<Item[]>>();

  constructor(host: AcpHost) {
    this.host = host;
  }

  async read(nativeId: string, cwd: string) {
    const pending = this.reads.get(nativeId) ?? this.load(nativeId, cwd);
    this.reads.set(nativeId, pending);
    try {
      return await pending;
    } finally {
      this.reads.delete(nativeId);
    }
  }

  private async load(nativeId: string, cwd: string) {
    const { collect, items } = collector();
    const timeline = new AcpTimeline(collect, true);
    const agent = await this.host.agent();
    const unlisten = this.host.listen(nativeId, {
      update: (n) => timeline.apply(n.update),
      permission: async () => Promise.resolve({ outcome: { outcome: "cancelled" } }),
      exit: () => undefined,
    });
    try {
      await agent.request("session/load", {
        sessionId: nativeId,
        cwd: cwd || homedir(),
        mcpServers: [],
      });
      await agent.request("session/close", { sessionId: nativeId });
    } finally {
      unlisten();
    }
    return items();
  }
}
