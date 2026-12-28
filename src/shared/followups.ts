import type { Delivery, Followups, QueuedMessage, QueueUpdate } from "../types.ts";
import { SLASH_COMMANDS } from "./slash.ts";

export function deliveryOptions(enabled: boolean, delivery: Delivery) {
  if (!enabled && delivery === "steer") {
    throw new Error("host does not support steering");
  }
  return enabled ? { delivery } : {};
}

export function queuedLabel(message: QueuedMessage, index: number) {
  const count = message.images?.length ?? 0;
  const unit = count === 1 ? "image" : "images";
  const images = count ? `[${count} ${unit}] ` : "";
  return `${index + 1}. ${images}${message.text.replaceAll(/\s+/gu, " ")}`;
}

const MOVES = ["up", "down", "remove"] as const;
const CHANGE = /^(?<action>edit|steer|up|down|remove)(?:\s+(?<n>\d+)(?:\s+(?<text>[\s\S]+))?)?$/u;

type Parsed = NonNullable<ReturnType<typeof parsed>>;

function parsed(args: string) {
  return CHANGE.exec(args)?.groups;
}

function changeOf({ action, n, text }: Parsed) {
  if (action === "edit" && text) {
    return { action, text } as const;
  }
  if (action === "steer" && !text) {
    return { action } as const;
  }
  const move = MOVES.find((name) => name === action);
  if (!move || !n || text) {
    throw new Error(`usage: /queue ${SLASH_COMMANDS.queue.usage}`);
  }
  return { action: move };
}

/** The change `/queue ARGS` asks for; null when ARGS is a message to queue. */
export function queueChange(
  id: string,
  queue: Followups | undefined,
  args: string,
): QueueUpdate | null {
  if (args === "resume") {
    return { id, action: "resume" };
  }
  const typed = parsed(args);
  if (!typed) {
    return null;
  }
  const change = changeOf(typed);
  const message = queue?.messages[Number(typed["n"] ?? 1) - 1];
  if (!message) {
    throw new Error("no such follow-up");
  }
  return { id, messageId: message.id, ...change };
}
