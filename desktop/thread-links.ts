import { createContext, useContext, useSyncExternalStore, type MouseEvent } from "react";

import { matchesPrefix } from "../src/shared/format.ts";
import type { SessionInfo } from "../src/types.ts";
import { sourceLocation, webLink } from "./bridge.ts";
import type { Workspace } from "./desk.ts";

export const LinkHost = createContext<Workspace | null>(null);

const SESSION_REF =
  /(?<ref>(?<![A-Za-z0-9_:-])(?:claude|codex|agy):[0-9a-fA-F-]{6,}(?![A-Za-z0-9_-]))/;
const SESSION_URL = "pan://session/";

/** Text split around session refs: odd indexes hold the refs. */
export function splitSessionRefs(text: string) {
  return text.split(SESSION_REF);
}

export function sessionTarget(href: string) {
  return href.startsWith(SESSION_URL) ? href.slice(SESSION_URL.length) : null;
}

function dragged(event: MouseEvent) {
  return Boolean(event.detail && globalThis.getSelection()?.toString());
}

async function openLink(desk: Workspace, href: string, event: MouseEvent) {
  if (dragged(event)) {
    return;
  }
  try {
    await desk.api.openLink(href);
  } catch (error) {
    desk.report(error);
  }
}

export function useLink(href: string) {
  const desk = useContext(LinkHost);
  const source = sourceLocation(href);
  const allowed = source ? !desk?.snapshot().remote : webLink(href);
  const click = desk && allowed ? (event: MouseEvent) => void openLink(desk, href, event) : null;
  return { source, title: source ?? href, click };
}

function unique(sessions: SessionInfo[], target: string) {
  const [match, ...rest] = sessions.filter((session) => matchesPrefix(session, target));
  return rest.length ? null : (match ?? null);
}

function openSession(desk: Workspace, id: string, event: MouseEvent) {
  if (!dragged(event)) {
    void desk.select(id);
  }
}

/** The one listed session `target` names, kept current as sessions come and go. */
export function useSessionLink(target: string) {
  const desk = useContext(LinkHost);
  if (!desk) {
    throw new Error("session links render inside LinkHost");
  }
  const session = useSyncExternalStore(desk.subscribe, () =>
    unique(desk.snapshot().sessions, target),
  );
  if (!session) {
    return null;
  }
  return {
    session,
    title: `${session.profile} · ${session.name ?? session.title}`,
    click: (event: MouseEvent) => openSession(desk, session.id, event),
  };
}
