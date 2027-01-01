import { useEffect, useEffectEvent } from "react";

import type { PendingPrompt, StartRequest } from "../src/client/client.ts";
import { parseAgent } from "../src/shared/modes.ts";
import { promptKey, type Workspace } from "./desk.ts";
import type { Command } from "./keys.ts";

type Handler = (id: Command, args?: string) => void;
const handlers = new Set<Handler>();

export function useAction(handler: Handler) {
  const receive = useEffectEvent(handler);
  useEffect(() => {
    handlers.add(receive);
    return () => {
      handlers.delete(receive);
    };
  }, []);
}

export function dispatch(id: Command, args?: string) {
  for (const handle of handlers) {
    handle(id, args);
  }
}

const commands = new Map<string, Command>([
  ["rename", "session.rename"],
  ["color", "session.color"],
  ["category", "session.category"],
  ["curate", "session.curate"],
  ["filter", "view.filter"],
  ["search", "session.search"],
  ["timeline", "thread.timeline"],
  ["copy", "thread.copy"],
  ["settings", "settings.open"],
  ["keybindings", "settings.keybindings"],
  ["files", "view.files"],
  ["version", "settings.open"],
  ["editor", "session.editor"],
  ["help", "help.open"],
  ["prune", "host.prune"],
  ["amphetamine", "host.awake"],
  ["release", "session.release"],
  ["archive", "session.archive"],
  ["usage", "view.usage"],
]);

function overlaps(a: DOMRect, b: DOMRect) {
  return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

/** Allows a pixel for fractional scroll positions. */
function contains(frame: DOMRect, rect: DOMRect) {
  return (
    rect.left >= frame.left - 1 &&
    rect.right <= frame.right + 1 &&
    rect.top >= frame.top - 1 &&
    rect.bottom <= frame.bottom + 1
  );
}

/** Names a request by its content's arrival too, since a provider may use an ID again. */
export function requestKey(prompt: PendingPrompt) {
  return `${promptKey(prompt)}:${prompt.at}`;
}

/** Whether all of a request is on screen and uncovered; one taller than its list never is. */
function inView(request: Element) {
  const rect = request.getBoundingClientRect();
  const frames = [request.closest(".thread-prompts"), request.closest(".thread")]
    .filter((frame) => frame !== null)
    .map((frame) => frame.getBoundingClientRect());
  const popovers = [...document.querySelectorAll(":popover-open")];
  return (
    [...frames, new DOMRect(0, 0, innerWidth, innerHeight)].every((f) => contains(f, rect)) &&
    !popovers.some((popover) => overlaps(popover.getBoundingClientRect(), rect))
  );
}

/** The `requestKey` of the first request as rendered, if the user can see it. */
export function visibleRequest() {
  const request = document.querySelector<HTMLElement>(
    "main:not([inert]) .thread-prompts:not([hidden]) .prompt",
  );
  if (!request || document.querySelector("dialog[open]")) {
    return "";
  }
  return inView(request) ? (request.dataset["request"] ?? "") : "";
}

function currentPrompt(desk: Workspace, name: string) {
  const prompt = desk.snapshot().detail?.prompts[0];
  if (!prompt) {
    desk.report("no pending request");
    return false;
  }
  if (visibleRequest() !== requestKey(prompt)) {
    desk.report("show the request before answering");
    return false;
  }
  if (name === "answer" && prompt.kind !== "question") {
    desk.report("choose a permission option");
    return false;
  }
  return prompt;
}

async function answer(desk: Workspace, name: string, text: string) {
  const prompt = currentPrompt(desk, name);
  if (!prompt) {
    return false;
  }
  const optionId = name === "answer" ? "text" : prompt.options[Number(name) - 1]?.id;
  if (!optionId || (name === "answer" && !text)) {
    desk.report("no matching answer");
    return false;
  }
  return desk.respond({ sessionId: prompt.sessionId, promptId: prompt.id, optionId, text });
}

async function start(desk: Workspace, request: StartRequest, args: string) {
  if (!args) {
    await desk.select("");
    return true;
  }
  const [profiles, ...words] = args.split(/\s+/u);
  const text = args.slice(profiles?.length).trim();
  if (!profiles || !words.length) {
    desk.report("usage · /new profile prompt");
    return false;
  }
  return desk.launch({
    ...request,
    cwd: desk.snapshot().cwd,
    text,
    agents: profiles.split(",").map(parseAgent),
  });
}

export async function runSlash(desk: Workspace, request: StartRequest): Promise<boolean | null> {
  const { name, args } = parts(request.text);
  if (name === "new") {
    return start(desk, request, args);
  }
  if (/^(?:answer|\d+)$/u.test(name)) {
    return answer(desk, name, args);
  }
  const id = commands.get(name);
  if (!id) {
    return null;
  }
  dispatch(id, name === "version" ? "host" : args);
  return true;
}

function parts(text: string) {
  const match = /^\/(?<name>[^/\s]+)\s*(?<args>[\s\S]*)$/u.exec(text.trim());
  return { name: match?.groups?.["name"] ?? "", args: match?.groups?.["args"] ?? "" };
}
