import { createContext, useCallback, useEffect, useRef, useState } from "react";

import type { Item, TextItem } from "../src/client/client.ts";
import { useAction } from "./actions.ts";
import type { Workspace } from "./desk.ts";

export const Clipboard = createContext<((text: string) => void) | null>(null);

function reply(items: Item[], offset = "1") {
  if (!/^[1-9]\d*$/u.test(offset)) {
    throw new Error("usage · /copy [number]");
  }
  const replies = items.filter(
    (item): item is TextItem => item.kind === "assistant" && Boolean(item.text.trim()),
  );
  const entry = replies.at(-Number(offset));
  if (!entry) {
    throw new Error(`no reply ${offset}`);
  }
  return entry.text;
}

function inThread(selection: Selection, target: EventTarget | null) {
  const block = selection.anchorNode?.parentElement?.closest(".thread-history,.thread-step-body");
  return block?.contains(selection.focusNode) && target instanceof Node && block.contains(target);
}

function useSelection(copy: (text: string) => void) {
  useEffect(() => {
    const release = (event: MouseEvent) => {
      const selection = globalThis.getSelection();
      if (event.button !== 0 || !selection || selection.isCollapsed) {
        return;
      }
      if (inThread(selection, event.target)) {
        copy(selection.toString());
      }
    };
    document.addEventListener("mouseup", release);
    return () => document.removeEventListener("mouseup", release);
  }, [copy]);
}

export function useClipboard(desk: Workspace, items: Item[]) {
  const [notice, setNotice] = useState("");
  const timeout = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => globalThis.clearTimeout(timeout.current), []);
  const copy = useCallback(
    async (text: string) => {
      try {
        await desk.api.copyText(text);
        setNotice(`copied ${text.length} chars`);
        globalThis.clearTimeout(timeout.current);
        timeout.current = globalThis.setTimeout(() => setNotice(""), 1800);
      } catch (error) {
        desk.report(error);
      }
    },
    [desk],
  );
  useSelection(copy);
  useAction((id, args) => {
    if (id === "thread.copy") {
      try {
        void copy(reply(items, args || undefined));
      } catch (error) {
        desk.report(error);
      }
    }
  });
  return { notice, copy };
}
