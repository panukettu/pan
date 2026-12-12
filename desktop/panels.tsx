import { useLayoutEffect, useRef } from "react";

import type { SessionInfo } from "../src/client/client.ts";
import type { Controls, Panel } from "./controls.ts";
import { Icon } from "./icons.tsx";
import { Palette } from "./palette.tsx";
import { Settings } from "./settings.tsx";
import { Palettes } from "./themes.tsx";

interface PanelProps {
  controls: Controls;
  panel: Panel;
  sessions: SessionInfo[];
  theme: string;
  onTheme: (value: string) => void;
}

export function Panels(props: PanelProps) {
  const { panel, controls, theme, onTheme } = props;
  if (panel === "session.switch" || panel === "palette.commands") {
    return (
      <Modal key={panel} name="quick open" close={controls.close} palette>
        <Palette
          commandsFirst={panel === "palette.commands"}
          sessions={props.sessions}
          controls={controls}
        />
      </Modal>
    );
  }
  if (panel === "settings.theme") {
    return (
      <Modal name="overload" close={controls.close}>
        <Palettes
          name={theme}
          onChange={(value) => {
            onTheme(value);
            controls.close();
          }}
        />
      </Modal>
    );
  }
  return (
    <Modal name="settings" close={controls.close}>
      <Settings {...props} edit={panel === "settings.keybindings"} />
    </Modal>
  );
}

interface ModalProps {
  name: string;
  children: React.ReactNode;
  palette?: boolean;
  close: () => void;
}

function Modal({ name, children, close, palette }: ModalProps) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    dialog?.querySelector<HTMLElement>("input[role=combobox],textarea")?.focus();
    return () => dialog?.close();
  }, [name]);
  return (
    <dialog
      key={name}
      ref={ref}
      aria-label={name}
      className={palette ? "quick" : undefined}
      onCancel={close}
      closedby="any"
    >
      {!palette && (
        <header>
          {name}
          <button type="button" aria-label="close" onClick={close}>
            <Icon name="close" />
          </button>
        </header>
      )}
      {children}
    </dialog>
  );
}
