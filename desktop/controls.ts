import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useState,
  useRef,
  useSyncExternalStore,
} from "react";
import { flushSync } from "react-dom";

import { errorText } from "../src/shared/errors.ts";
import { dispatch, useAction } from "./actions.ts";
import type { SelectionOptions, Workspace } from "./desk.ts";
import { focusComposer, hideFiles, reviewInFront } from "./focus.ts";
import {
  defaultText,
  isCommand,
  mouseCommands,
  parseBindings,
  shortcut,
  type Command,
  type Keymap,
  type KeyStore,
  type KeyFile,
} from "./keys.ts";

export type Panel =
  | "view.usage"
  | "help.open"
  | "settings.open"
  | "settings.keybindings"
  | "settings.theme"
  | "session.switch"
  | "session.search"
  | "palette.commands";
interface OpenPanel {
  id: Panel;
  args?: string;
}
export type Run = (command: Command, args?: string) => void;
const scrollCommands = new Set<Command>([
  "thread.pageUp",
  "thread.pageDown",
  "thread.first",
  "thread.latest",
]);
const repeating = new Set<Command>([
  "session.next",
  "session.previous",
  "thread.pageUp",
  "thread.pageDown",
]);
const narrow = matchMedia("(max-width:760px)");
function watchWidth(notify: () => void) {
  narrow.addEventListener("change", notify);
  return () => narrow.removeEventListener("change", notify);
}

function useFile(keys: KeyStore) {
  const [file, setFile] = useState<KeyFile>({ path: "", text: defaultText });
  const [keymap, setKeymap] = useState(() => parseBindings(defaultText));
  const [warning, setWarning] = useState("");
  const generation = useRef(0);
  const apply = useCallback((result: KeyFile) => {
    setFile(result);
    setKeymap(parseBindings(result.text));
    setWarning("");
  }, []);
  useEffect(() => {
    const load = async () => {
      generation.current += 1;
      const { current } = generation;
      try {
        const result = await keys.read();
        if (current === generation.current) {
          apply(result);
        }
      } catch (error) {
        if (current === generation.current) {
          setWarning(`keybindings.json · ${errorText(error)}`);
        }
      }
    };
    void load();
    globalThis.addEventListener("focus", load);
    return () => globalThis.removeEventListener("focus", load);
  }, [keys, apply]);
  const save = async (previous: string, text: string) => {
    const result = await keys.save({ previous, text });
    generation.current += 1;
    apply(result);
  };
  return { file, keymap, save, warning };
}

function blockedByDialog(id?: Command) {
  const dialog = document.querySelector<HTMLDialogElement>("dialog[open]");
  return dialog && (!id || dialog.dataset["toggle"] !== id);
}

function ignoreKey(event: KeyboardEvent, id?: Command) {
  return (
    event.defaultPrevented ||
    event.isComposing ||
    (event.target instanceof Element && event.target.matches("aside .rename")) ||
    blockedByDialog(id) ||
    (scrolls(id) && !besideThread(event.target))
  );
}

function scrolls(id?: Command) {
  return id !== undefined && scrollCommands.has(id);
}

/** Lists, menus and other fields keep their own Home, End and page keys. */
function besideThread(target: EventTarget | null) {
  return (
    target instanceof Element &&
    target.matches("body, .entry textarea, .thread-scroll, .thread-scroll *") &&
    Boolean(document.querySelector<HTMLElement>(".thread-scroll:not([hidden])")?.offsetHeight)
  );
}

function historyShortcut(id?: Command) {
  return id === "prompt.history" && document.activeElement?.matches(".recall input");
}

/** Listens above the view and below the window: the composer takes Escape first, find and a running shell after. */
function closeTool(event: KeyboardEvent) {
  const panel = document.querySelector<HTMLElement>(".tool-panel:popover-open");
  if (
    panel &&
    event.key === "Escape" &&
    !event.defaultPrevented &&
    !event.isComposing &&
    !blockedByDialog()
  ) {
    event.preventDefault();
    event.stopPropagation();
    panel.hidePopover();
  }
}

function hideOverlay(event: KeyboardEvent, hide: () => void) {
  if (event.key !== "Escape" || document.querySelector(".sidebar-menu")) {
    return false;
  }
  event.preventDefault();
  event.stopPropagation();
  hide();
  return true;
}

function runKey(run: Run, id: Command, repeat: boolean) {
  if (!repeat) {
    run(id);
  } else if (repeating.has(id)) {
    dispatch(id, "repeat");
  }
}

function editingField(event: KeyboardEvent) {
  const [target] = event.composedPath();
  return (
    target instanceof Element && target.matches("input,textarea,select,[contenteditable=true]")
  );
}

function reviewScrollTarget(event: KeyboardEvent) {
  const { target } = event;
  if (
    !(target instanceof Element) ||
    editingField(event) ||
    !reviewInFront() ||
    event.defaultPrevented
  ) {
    return null;
  }
  if (target !== document.body && !target.closest(".review-code, .review-controls, .bar")) {
    return null;
  }
  return document.querySelector<HTMLElement>(".review-code");
}

function scrollReview(event: KeyboardEvent, id?: Command) {
  const code = scrolls(id) && reviewScrollTarget(event);
  if (!code) {
    return false;
  }
  event.preventDefault();
  if (id === "thread.first" || id === "thread.latest") {
    code.scrollTop = id === "thread.first" ? 0 : code.scrollHeight;
  } else {
    code.scrollTop += (id === "thread.pageUp" ? -1 : 1) * code.clientHeight * 0.9;
  }
  return true;
}

function reviewCapability(id: Command) {
  return id === "view.pulls" ? "github" : "review";
}
function reviewSurface(desk: Workspace, id: Command) {
  return (
    (id === "review.tree" && desk.snapshot().pulls?.address) ||
    document.querySelector(".review-view")
  );
}

function reviewKey(desk: Workspace, event: KeyboardEvent, id?: Command) {
  const { host } = desk.snapshot();
  if (id === "view.pulls" || id === "view.review") {
    return host?.capabilities.includes(reviewCapability(id));
  }
  if (id && id.startsWith("review.")) {
    return reviewSurface(desk, id) && !(event.altKey && editingField(event));
  }
  return true;
}

function activeCommand(desk: Workspace, event: KeyboardEvent, keymap: Keymap) {
  let id = shortcut(event, keymap);
  if (!reviewKey(desk, event, id)) {
    return undefined;
  }
  const review = document.querySelector(".review-view");
  if (id === "thread.find" && review && !document.querySelector(".session-column:focus-within")) {
    id = "review.find";
  }
  return id;
}

function useKeys(desk: Workspace, run: Run, keymap: Keymap, overlay: boolean, hide: () => void) {
  const press = useEffectEvent((event: KeyboardEvent) => {
    const id = activeCommand(desk, event, keymap);
    if (scrollReview(event, id) || ignoreKey(event, id)) {
      return;
    }
    if (overlay && hideOverlay(event, hide)) {
      return;
    }
    if (id && !historyShortcut(id)) {
      event.preventDefault();
      runKey(run, id, event.repeat);
    }
  });
  const menu = useEffectEvent((event: Event) => {
    if (event instanceof CustomEvent && isCommand(event.detail) && !blockedByDialog(event.detail)) {
      run(event.detail);
    }
  });
  useEffect(() => {
    globalThis.addEventListener("keydown", press, true);
    document.addEventListener("keydown", closeTool);
    globalThis.addEventListener("pan-command", menu);
    return () => {
      document.removeEventListener("keydown", closeTool);
      globalThis.removeEventListener("keydown", press, true);
      globalThis.removeEventListener("pan-command", menu);
    };
  }, []);
}

function useMouseNavigation(run: Run) {
  const press = useEffectEvent((event: MouseEvent) => {
    const id = mouseCommands[event.button];
    if (!id || event.defaultPrevented) {
      return;
    }
    event.preventDefault();
    if (event.type === "mousedown" && !blockedByDialog()) {
      run(id);
    }
  });
  useEffect(() => {
    const types = ["mousedown", "mouseup", "auxclick"] as const;
    for (const type of types) {
      globalThis.addEventListener(type, press, true);
    }
    return () => {
      for (const type of types) {
        globalThis.removeEventListener(type, press, true);
      }
    };
  }, []);
}

function useSelection(
  desk: Workspace,
  panel: OpenPanel | null,
  setPanel: Actions["setPanel"],
  setVisible: Actions["setVisible"],
) {
  const focus = useCallback(
    (selected?: string, { automatic }: SelectionOptions = {}) => {
      if (automatic && (panel || blockedByDialog())) {
        return;
      }
      if (panel || narrow.matches) {
        flushSync(() => {
          setPanel(null);
          if (narrow.matches) {
            setVisible(false);
          }
        });
      }
      focusComposer({ force: true, selected });
    },
    [panel, setPanel, setVisible],
  );
  useLayoutEffect(() => desk.onSelect(focus), [desk, focus]);
  useAction((id) => {
    if (id === "view.focusPrompt") {
      focus();
    }
  });
  return focus;
}

function useSidebarWidth(desk: Workspace) {
  const compact = useSyncExternalStore(watchWidth, () => narrow.matches);
  const [wide, setWide] = useState(true);
  const [drawer, setDrawer] = useState(false);
  const { pulls, review } = desk.snapshot();
  const panel = pulls ?? review;
  const [last, setLast] = useState({ panel, compact });
  if (last.panel !== panel || last.compact !== compact) {
    setLast({ panel, compact });
    setDrawer(!panel && !last.compact && wide);
  }
  if (compact) {
    return { visible: drawer, setVisible: setDrawer, overlay: drawer };
  }
  return { visible: wide, setVisible: setWide, overlay: false };
}

export function useControls(desk: Workspace, keys: KeyStore) {
  const { visible, setVisible, overlay } = useSidebarWidth(desk);
  const [panel, setPanel] = useState<OpenPanel | null>(null);
  const { keymap, ...keyFile } = useFile(keys);
  const select = useCallback(
    (id: string, repeat?: boolean) => void desk.select(id, { repeat }),
    [desk],
  );
  const focus = useSelection(desk, panel, setPanel, setVisible);
  const run = useRun({ desk, focus, overlay, setPanel, setVisible });
  const showSidebar = useCallback(() => {
    if (narrow.matches) {
      hideFiles();
    }
    flushSync(() => setVisible(true));
  }, [setVisible]);
  usePanelActions(desk, setPanel, setVisible);
  useMouseNavigation(run);
  useKeys(desk, run, keymap, overlay, focus);
  return {
    visible,
    showSidebar,
    overlay,
    select,
    panel,
    run,
    close: () => setPanel(null),
    bindings: keymap.primary,
    shortcuts: keymap.shortcuts,
    ...keyFile,
  };
}

interface Actions {
  desk: Workspace;
  focus: () => void;
  overlay: boolean;
  setPanel: React.Dispatch<React.SetStateAction<OpenPanel | null>>;
  setVisible: React.Dispatch<React.SetStateAction<boolean>>;
}

function isPanel(id: Command): id is Panel {
  return [
    "settings.open",
    "settings.keybindings",
    "settings.theme",
    "session.switch",
    "session.search",
    "palette.commands",
    "view.usage",
    "help.open",
  ].includes(id);
}

function useRun({ desk, focus, overlay, setPanel, setVisible }: Actions): Run {
  return useCallback(
    (id: Command, args?: string) => {
      if (!isPanel(id)) {
        flushSync(() => setPanel(null));
      }
      switch (id) {
        case "session.new": {
          return void desk.select("");
        }
        case "session.refresh": {
          return void desk.refresh();
        }
        case "view.toggleSidebar": {
          if (overlay) {
            return focus();
          }
          if (narrow.matches) {
            hideFiles();
          }
          return setVisible((value) => !value);
        }
        default: {
          dispatch(id, args);
        }
      }
    },
    [desk, focus, overlay, setPanel, setVisible],
  );
}

export type Controls = ReturnType<typeof useControls>;

type PanelActions = Pick<Actions, "setPanel" | "setVisible">;

function canOpen(desk: Workspace, id: Panel) {
  if (id !== "session.search" || desk.snapshot().host?.capabilities.includes("transcriptSearch")) {
    return true;
  }
  desk.report("this host cannot search transcripts");
  return false;
}

function usePanelActions(
  desk: Workspace,
  setPanel: PanelActions["setPanel"],
  setVisible: PanelActions["setVisible"],
) {
  useAction((id, args) => {
    if (isPanel(id) && canOpen(desk, id)) {
      setPanel((current) => (id === "view.usage" && current?.id === id ? null : { id, args }));
    }
    if (["view.filter", "view.categories", "view.groups", "view.archive"].includes(id)) {
      if (narrow.matches) {
        hideFiles();
      }
      setVisible(true);
    }
    if (narrow.matches && ["thread.find", "thread.timeline", "flow.chestrator"].includes(id)) {
      setVisible(false);
    }
  });
}
