import { useLayoutEffect, useRef } from "react";

import type { SessionInfo } from "../src/client/client.ts";
import { shortcutLabel } from "../src/shared/format.ts";
import { COMMANDS } from "./composer-slash.ts";
import type { Controls, Panel } from "./controls.ts";
import type { Workspace } from "./desk.ts";
import { Usage } from "./host.tsx";
import { Icon } from "./icons.tsx";
import { labels } from "./keys.ts";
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
  if (panel === "session.switch" || panel === "palette.commands") {
    return <QuickOpen {...props} />;
  }
  if (panel === "help.open") {
    return (
      <Modal name="help" close={controls.close}>
        <Help shortcuts={controls.shortcuts} />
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

function QuickOpen(props: PanelProps) {
  const { panel, controls } = props;
  const { host, pulls } = props.desk.snapshot();
  const capabilities = host?.capabilities ?? [];
  return (
    <Modal key={panel} name="quick open" close={controls.close} palette>
      <Palette
        github={capabilities.includes("github")}
        review={capabilities.includes("review")}
        reviewing={Boolean(document.querySelector(".review-view"))}
        files={!pulls && capabilities.includes("files")}
        pull={Boolean(pulls?.address)}
        commandsFirst={panel === "palette.commands"}
        sessions={props.sessions.filter((s) => !s.archived)}
        controls={controls}
      />
    </Modal>
  );
}

function Help({ shortcuts }: Pick<Controls, "shortcuts">) {
  return (
    <div className="command-help">
      <section>
        <h2>keyboard shortcuts</h2>
        <dl>
          {[...shortcuts].map(([id, keys]) => (
            <div key={id}>
              <dt>{labels[id]}</dt>
              <dd>
                {keys.map((key) => (
                  <kbd key={key}>{shortcutLabel(key)}</kbd>
                ))}
              </dd>
            </div>
          ))}
        </dl>
      </section>
      <section>
        <h2>slash commands</h2>
        <dl>
          {Object.entries(COMMANDS).map(([name, spec]) => (
            <div key={name}>
              <dt>/{name}</dt>
              <dd>{spec.about}</dd>
            </div>
          ))}
          <div>
            <dt>!</dt>
            <dd>{labels["flow.shell"]}</dd>
          </div>
        </dl>
      </section>
    </div>
  );
}

function SettingsPanel(props: PanelProps) {
  const { panel, controls, theme, onTheme } = props;
  if (panel === "settings.theme") {
    return (
      <Modal name="theme" close={controls.close}>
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
      <Settings {...props} />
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
