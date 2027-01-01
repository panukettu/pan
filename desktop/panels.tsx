import { useLayoutEffect, useRef } from "react";

import type { SessionInfo } from "../src/client/client.ts";
import type { Controls, Panel } from "./controls.ts";
import type { Workspace } from "./desk.ts";
import { Usage } from "./host.tsx";
import { Icon } from "./icons.tsx";
import { Palette } from "./palette.tsx";
import { Settings } from "./settings.tsx";
import { Palettes } from "./themes.tsx";
import { TranscriptSearch } from "./transcript-search.tsx";

interface PanelProps {
  desk: Workspace;
  controls: Controls;
  panel: Panel;
  sessions: SessionInfo[];
  theme: string;
  onTheme: (value: string) => void;
}

export function Panels(props: PanelProps) {
  const { panel, controls } = props;
  const capabilities = props.desk.snapshot().host?.capabilities ?? [];
  if (panel === "session.switch" || panel === "palette.commands") {
    return (
      <Modal key={panel} name="quick open" close={controls.close} palette>
        <Palette
          github={capabilities.includes("github")}
          review={capabilities.includes("review")}
          reviewing={Boolean(document.querySelector(".review-view"))}
          pull={Boolean(props.desk.snapshot().pulls?.address)}
          commandsFirst={panel === "palette.commands"}
          sessions={props.sessions.filter((s) => !s.archived)}
          controls={controls}
        />
      </Modal>
    );
  }
  if (panel === "session.search") {
    return (
      <Modal name="search transcripts" close={controls.close} palette>
        <TranscriptSearch desk={props.desk} close={controls.close} />
      </Modal>
    );
  }
  if (panel === "view.usage") {
    return (
      <Modal name="usage" toggle={panel} close={controls.close}>
        <Usage desk={props.desk} />
      </Modal>
    );
  }
  return <SettingsPanel {...props} />;
}
function SettingsPanel(props: PanelProps) {
  const { panel, controls, theme, onTheme } = props;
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
  toggle?: Panel;
  children: React.ReactNode;
  palette?: boolean;
  close: () => void;
}

function Modal({ name, children, close, palette, toggle }: ModalProps) {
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
      data-toggle={toggle}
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
