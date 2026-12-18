import { createContext, useContext, type MouseEvent } from "react";

import { sourceLocation, webLink } from "./bridge.ts";
import type { Workspace } from "./desk.ts";

export const LinkHost = createContext<Workspace | null>(null);

async function openLink(desk: Workspace, href: string, event: MouseEvent) {
  if (event.detail && globalThis.getSelection()?.toString()) {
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
