import { createContext, useContext, useSyncExternalStore, type MouseEvent } from "react";

import { resolveSessionRef } from "../src/shared/format.ts";
import { sourceLocation, webLink } from "./bridge.ts";
import type { Workspace } from "./desk.ts";

export const LinkHost = createContext<Workspace | null>(null);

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

function openSession(desk: Workspace, id: string, event: MouseEvent) {
  if (!dragged(event)) {
    void desk.select(id);
  }
}

function noSubscribe() {
  return () => undefined;
}

/** The one listed session `target` names, kept current as sessions come and go. */
export function useSessionLink(target: string) {
  const desk = useContext(LinkHost);
  const session = useSyncExternalStore(desk?.subscribe ?? noSubscribe, () =>
    desk ? resolveSessionRef(target, desk.snapshot().sessions) : null,
  );
  if (!desk || !session) {
    return null;
  }
  return {
    session,
    title: `${session.profile} · ${session.name ?? session.title}`,
    click: (event: MouseEvent) => openSession(desk, session.id, event),
  };
}
