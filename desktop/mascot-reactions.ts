import { createContext, useEffect, useState } from "react";

import { FLASH_MS, STREAK, STREAK_MS, milestone, type Milestone } from "../src/shared/reactions.ts";
import type { Workspace } from "./desk.ts";

export type Reaction = "celebrate" | "wince" | "streak";
export const ReactionContext = createContext<Milestone | null>(null);

export function useReactions(desk: Workspace) {
  const { host, selected, connection, pending } = desk.snapshot();
  const enabled = host?.experimental.mascotReactions && connection === "connected";
  const [last, setLast] = useState<Milestone | null>(null);
  if (last && (!enabled || selected !== last.scope)) {
    setLast(null);
  }
  useEffect(() => {
    if (!enabled) {
      return undefined;
    }
    return desk.api.subscribe((event) => {
      if (event.type === "item" && event.item.kind === "tool") {
        const now = Date.now();
        setLast((prev) => milestone(prev, event, selected, now));
      }
    });
  }, [desk, selected, enabled]);
  useEffect(() => {
    if (!last || (!last.flash && last.count < STREAK)) {
      return undefined;
    }
    const duration = last.flash ? FLASH_MS : STREAK_MS;
    const timer = setTimeout(
      () => {
        setLast(last.flash ? { ...last, flash: null } : null);
      },
      last.at + duration - Date.now(),
    );
    return () => clearTimeout(timer);
  }, [last]);
  return pending.length ? null : last;
}

export function reactionOf(last: Milestone | null, mood: string): Reaction | null {
  if (!last || (mood !== "happy" && mood !== "cooking")) {
    return null;
  }
  if (last.flash) {
    return last.flash;
  }
  return mood === "happy" && last.count >= STREAK ? "streak" : null;
}
