import {
  useCallback,
  useEffect,
  useEffectEvent,
  useState,
  useRef,
  useSyncExternalStore,
} from "react";
import { flushSync } from "react-dom";

import { dispatch, useAction } from "./actions.ts";
import type { Workspace } from "./desk.ts";
import {
  defaultText,
  isCommand,
  parseBindings,
  shortcut,
  type Command,
  type KeyStore,
  type KeyFile,
} from "./keys.ts";

export type Panel =
  | "view.usage"
  | "host.settings"
  | "settings.open"
  | "settings.keybindings"
  | "settings.theme"
  | "session.switch"
  | "palette.commands";
export type Run = (command: Command) => void;
const narrow = matchMedia("(max-width:760px)");
function watchWidth(notify: () => void) {
  narrow.addEventListener("change", notify);
  return () => narrow.removeEventListener("change", notify);
}

function useFile(keys: KeyStore) {
  const [file, setFile] = useState<KeyFile>({ path: "", text: defaultText });
  const [bindings, setBindings] = useState(() => parseBindings(defaultText));
  const [warning, setWarning] = useState("");
  const generation = useRef(0);
  const apply = useCallback((result: KeyFile) => {
    setFile(result);
    setBindings(parseBindings(result.text));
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
          setWarning(`keybindings.json · ${String(error)}`);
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
  return { file, bindings, save, warning };
}

function ignoreKey(event: KeyboardEvent) {
  return (
    event.defaultPrevented ||
    event.isComposing ||
    document.querySelector("dialog[open]") ||
    (event.key === "Escape" && closeTool(event))
  );
}

function historyShortcut(id?: Command) {
  return id === "prompt.history" && document.activeElement?.matches(".recall input");
}

function closeTool(event: KeyboardEvent) {
  const panel = document.querySelector<HTMLElement>(".tool-panel:popover-open");
  if (!panel) {
    return false;
  }
  event.preventDefault();
  event.stopPropagation();
  panel.hidePopover();
  return true;
}

function runKey(run: Run, id: Command, repeat: boolean) {
  if (!repeat) {
    run(id);
  } else if (id === "session.next" || id === "session.previous") {
    dispatch(id, "repeat");
  }
}

function useKeys(run: Run, bindings: ReturnType<typeof parseBindings>, hide: () => void) {
  const press = useEffectEvent((event: KeyboardEvent) => {
    if (ignoreKey(event)) {
      return;
    }
    if (event.key === "Escape" && narrow.matches) {
      hide();
      return;
    }
    const id = shortcut(event, bindings);
    if (id && !historyShortcut(id)) {
      event.preventDefault();
      runKey(run, id, event.repeat);
    }
  });
  const menu = useEffectEvent((event: Event) => {
    if (
      event instanceof CustomEvent &&
      isCommand(event.detail) &&
      !document.querySelector("dialog[open]")
    ) {
      run(event.detail);
    }
  });
  useEffect(() => {
    globalThis.addEventListener("keydown", press, true);
    globalThis.addEventListener("pan-command", menu);
    return () => {
      globalThis.removeEventListener("keydown", press, true);
      globalThis.removeEventListener("pan-command", menu);
    };
  }, []);
}

function focusPrompt() {
  requestAnimationFrame(() =>
    document.querySelector<HTMLTextAreaElement>(".entry textarea")?.focus(),
  );
}

export function useControls(desk: Workspace, keys: KeyStore) {
  const compact = useSyncExternalStore(watchWidth, () => narrow.matches);
  const [visible, setVisible] = useState(() => !narrow.matches);
  const [panel, setPanel] = useState<Panel | null>(null);
  const shortcuts = useFile(keys);
  const select = useCallback(
    (id: string, repeat = false) => {
      if (narrow.matches) {
        setVisible(false);
      }
      setPanel(null);
      const current = desk.snapshot().selected;
      void desk.select(id, repeat);
      if (!id) {
        focusPrompt();
      } else if (current === id) {
        document.querySelector<HTMLTextAreaElement>(".entry textarea")?.focus();
      }
    },
    [desk],
  );
  const run = useRun({ desk, select, setPanel, setVisible });
  const showSidebar = useCallback(() => flushSync(() => setVisible(true)), []);
  usePanelActions(setPanel, setVisible);
  useKeys(run, shortcuts.bindings, () => setVisible(false));
  return {
    visible,
    showSidebar,
    overlay: compact && visible,
    select,
    panel,
    run,
    close: () => setPanel(null),
    ...shortcuts,
  };
}

interface Actions {
  desk: Workspace;
  select: (id: string) => void;
  setPanel: (panel: Panel | null) => void;
  setVisible: React.Dispatch<React.SetStateAction<boolean>>;
}
function isPanel(id: Command): id is Panel {
  return [
    "settings.open",
    "settings.keybindings",
    "settings.theme",
    "session.switch",
    "palette.commands",
    "view.usage",
    "host.settings",
  ].includes(id);
}

function useRun({ desk, select, setPanel, setVisible }: Actions): Run {
  return useCallback(
    (id: Command) => {
      setPanel(null);
      switch (id) {
        case "session.new": {
          return select("");
        }
        case "session.refresh": {
          return void desk.refresh();
        }
        case "view.toggleSidebar": {
          return setVisible((value) => !value);
        }
        case "view.focusPrompt": {
          if (narrow.matches) {
            setVisible(false);
          }
          return focusPrompt();
        }
        default: {
          dispatch(id);
        }
      }
    },
    [desk, select, setPanel, setVisible],
  );
}

export type Controls = ReturnType<typeof useControls>;

function usePanelActions(setPanel: Actions["setPanel"], setVisible: Actions["setVisible"]) {
  useAction((id) => {
    if (isPanel(id)) {
      setPanel(id);
    }
    if (["view.filter", "view.categories", "view.groups", "view.archive"].includes(id)) {
      setVisible(true);
    }
    if (
      narrow.matches &&
      [
        "session.back",
        "session.forward",
        "session.waiting",
        "flow.open",
        "flow.chestrator",
      ].includes(id)
    ) {
      setVisible(false);
    }
  });
}
