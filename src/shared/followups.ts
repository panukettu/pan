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

function parseAction(args: string) {
  const match = /^(?<action>\w+)\s+(?<n>\d+)(?:\s+(?<text>[\s\S]+))?$/u.exec(args);
  return match?.groups;
}

function parseChange(args: string) {
  const { action, n, text } = parseAction(args) ?? {};
  if (action === "edit" && text) {
    return { position: Number(n), change: { action, text } } as const;
  }
  if (!text && (action === "up" || action === "down" || action === "remove")) {
    return { position: Number(n), change: { action } } as const;
  }
  throw new Error(`usage: /queue ${SLASH_COMMANDS.queue.usage}`);
}

export function queueChange(id: string, queue: Followups | undefined, args: string): QueueUpdate {
  if (args === "resume") {
    return { id, action: "resume" };
  }
  const { position, change } = parseChange(args);
  const message = queue?.messages[position - 1];
  if (!message) {
    throw new Error("no such follow-up");
  }
  return { id, messageId: message.id, ...change };
}
