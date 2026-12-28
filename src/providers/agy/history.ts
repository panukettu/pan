import { homedir } from "node:os";

import { withPlan } from "../../shared/agent-output.ts";
import { stripBridgeNoteItem } from "../../shared/bridge.ts";
import type { DriverEvent, Item } from "../../types.ts";
import type { AcpHost, AcpListener } from "./host.ts";
import { AcpTimeline } from "./timeline.ts";

/** Folds driver events (items + text deltas) into a list of items, keyed by id. */
export function collector() {
  const items = new Map<string, Item>();
  const collect = (event: DriverEvent) => {
    if (event.type === "plan") {
      const user = withPlan([...items.values()], event.steps);
      if (user) {
        items.set(user.id, user);
      }
    }
    if (event.type === "item") {
      items.set(event.item.id, event.item);
    }
    if (event.type !== "delta") {
      return;
    }
    const item = items.get(event.itemId);
    if (item && "text" in item) {
      items.set(item.id, { ...item, text: item.text + event.text });
    }
  };
  return { collect, items: () => [...items.values()] };
}

function replayListener(timeline: AcpTimeline): AcpListener {
  return {
    update: (n) => timeline.apply(n.update),
    permission: async () => Promise.resolve({ outcome: { outcome: "cancelled" } }),
    elicitation: async () => Promise.resolve({ action: "cancel" }),
    exit: () => undefined,
  };
}

/**
 * Replays saved conversations through `session/load` on the shared host, skipping any session
 * that already has a live listener so a history read never replaces or closes an active session.
 * Concurrent reads of one conversation share a single load.
 */
export class AgyHistory {
  private readonly host: AcpHost;
  private readonly reads = new Map<string, Promise<Item[]>>();

  constructor(host: AcpHost) {
    this.host = host;
  }

  async read(nativeId: string, cwd: string) {
    const reading = this.reads.get(nativeId);
    if (reading) {
      return reading;
    }
    if (this.host.hasListener(nativeId)) {
      return [];
    }
    const pending = this.load(nativeId, cwd);
    this.reads.set(nativeId, pending);
    try {
      return await pending;
    } finally {
      this.reads.delete(nativeId);
    }
  }

  /** Wait for an in-flight history replay of `nativeId` so `open()` never overlaps its `session/load`+`session/close`. */
  async awaitIdle(nativeId: string) {
    const pending = this.reads.get(nativeId);
    if (pending) {
      await Promise.allSettled([pending]);
    }
  }

  private async load(nativeId: string, cwd: string) {
    const release = this.host.hold();
    try {
      const { collect, items } = collector();
      const agent = await this.host.agent();
      if (this.host.hasListener(nativeId)) {
        return [];
      }
      await this.replay(agent, nativeId, cwd, replayListener(new AcpTimeline(collect, true)));
      return items().map(stripBridgeNoteItem);
    } finally {
      release();
    }
  }

  private async replay(
    agent: Awaited<ReturnType<AcpHost["agent"]>>,
    nativeId: string,
    cwd: string,
    listener: AcpListener,
  ) {
    const unlisten = this.host.listen(nativeId, listener);
    try {
      await agent.request("session/load", {
        sessionId: nativeId,
        cwd: cwd || homedir(),
        mcpServers: [],
      });
      if (this.host.isListener(nativeId, listener)) {
        await agent.request("session/close", { sessionId: nativeId });
      }
    } finally {
      unlisten();
    }
  }
}
