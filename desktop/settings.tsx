import { useState } from "react";

import { errorText } from "../src/shared/errors.ts";
import { tildify } from "../src/shared/format.ts";
import { AGENT_OUTPUTS, DELIVERIES } from "../src/shared/modes.ts";
import {
  CLIENT_LABELS,
  EXPERIMENTAL_ROWS,
  LIST_REFRESHES,
  counts,
} from "../src/shared/settings.ts";
import { AppIconChoice, Typography, Layout } from "./appearance.tsx";
import { applyTheme, themes } from "./colors.ts";
import type { Controls } from "./controls.ts";
import type { Workspace } from "./desk.ts";
import { Host } from "./host.tsx";
import { defaultText, type KeyFile } from "./keys.ts";
import { Mcp } from "./mcp.tsx";
import { Providers } from "./providers.tsx";
import { usePullActivity } from "./pull-news.ts";
import { configuredTerminal, setTerminal, terminals } from "./terminal.ts";

interface SettingsProps {
  desk: Workspace;
  controls: Controls;
  theme: string;
  onTheme: (value: string) => void;
}

interface Preferences {
  clock: boolean;
  motion: boolean;
  notify: boolean;
  assistantBorder: boolean;
}
function apply(prefs: Preferences) {
  const root = document.documentElement;
  root.classList.toggle("still", !prefs.motion);
  root.classList.toggle("no-clock", !prefs.clock);
  root.classList.toggle("assistant-border", prefs.assistantBorder);
}
function preferences() {
  return {
    clock: localStorage.getItem("clock") !== "false",
    notify: localStorage.getItem("notify") === "true",
    motion: localStorage.getItem("motion") !== "false",
    assistantBorder: localStorage.getItem("assistantBorder") === "true",
  };
}
apply(preferences());

function ThemeChoice({ theme, onTheme }: Pick<SettingsProps, "theme" | "onTheme">) {
  return (
    <label>
      theme
      <span className="choice">
        <span className="swatch" />
        <select
          value={theme}
          onChange={(event) => {
            applyTheme(event.target.value);
            onTheme(event.target.value);
          }}
        >
          {themes.map(([id]) => (
            <option key={id}>{id}</option>
          ))}
        </select>
      </span>
    </label>
  );
}

function useAppearance() {
  const [prefs, setPrefs] = useState(preferences);
  const update = (patch: Partial<Preferences>) => {
    const next = { ...prefs, ...patch };
    for (const [key, value] of Object.entries(patch)) {
      localStorage.setItem(key, String(value));
    }
    setPrefs(next);
    apply(next);
  };
  return { prefs, update };
}

function Refresh({ desk }: Pick<SettingsProps, "desk">) {
  const value = desk.snapshot().refreshMs;
  return (
    <label>
      {CLIENT_LABELS.listRefreshMs}
      <select value={value} onChange={(event) => desk.setRefresh(Number(event.target.value))}>
        {counts(LIST_REFRESHES, value).map((ms) => (
          <option key={ms} value={ms}>
            {ms ? `${ms / 1000}s` : "off"}
          </option>
        ))}
      </select>
    </label>
  );
}

function OutputMode({ desk }: Pick<SettingsProps, "desk">) {
  return (
    <label>
      {CLIENT_LABELS.agentOutput}
      <select
        value={desk.snapshot().agentOutput}
        onChange={(event) => {
          const output = AGENT_OUTPUTS[event.target.selectedIndex];
          if (output) {
            desk.setAgentOutput(output);
          }
        }}
      >
        {AGENT_OUTPUTS.map((mode) => (
          <option key={mode} value={mode}>
            {mode}
          </option>
        ))}
      </select>
    </label>
  );
}

function MidTurn({ desk }: Pick<SettingsProps, "desk">) {
  return (
    <label>
      {CLIENT_LABELS.midTurn}
      <select
        value={desk.snapshot().midTurn}
        onChange={(event) => {
          const delivery = DELIVERIES[event.target.selectedIndex];
          if (delivery) {
            desk.setMidTurn(delivery);
          }
        }}
      >
        {DELIVERIES.map((mode) => (
          <option key={mode} value={mode}>
            {mode}
          </option>
        ))}
      </select>
    </label>
  );
}

function TerminalChoice() {
  return (
    <label>
      terminal
      <input
        type="text"
        list="terminals"
        placeholder="Terminal"
        spellCheck={false}
        defaultValue={configuredTerminal()}
        onChange={(event) => setTerminal(event.target.value)}
      />
      <datalist id="terminals">
        {terminals.map((name) => (
          <option key={name} value={name} aria-label={name} />
        ))}
      </datalist>
    </label>
  );
}

function Appearance({ theme, onTheme, desk }: SettingsProps) {
  const { prefs, update } = useAppearance();
  const { notify, setNotify } = usePullActivity();
  return (
    <section className="preferences appearance">
      <ThemeChoice theme={theme} onTheme={onTheme} />
      <Typography />
      <Layout />
      <AppIconChoice api={desk.api} />
      <TerminalChoice />
      <Refresh desk={desk} />
      <OutputMode desk={desk} />
      <MidTurn desk={desk} />
      {toggles.map(([key, label]) => (
        <label key={key}>
          {label}
          <input
            type="checkbox"
            checked={prefs[key]}
            onChange={(event) => update({ [key]: event.target.checked })}
          />
        </label>
      ))}
      {desk.snapshot().host?.capabilities.includes("github") && (
        <label>
          notify about pull requests
          <input type="checkbox" checked={notify} onChange={(e) => setNotify(e.target.checked)} />
        </label>
      )}
    </section>
  );
}

const toggles = [
  ["clock", "prompt clock"],
  ["motion", "animations"],
  ["assistantBorder", CLIENT_LABELS.assistantBorder],
  ["notify", "notify when waiting"],
] as const;

function Experimental({ desk }: Pick<SettingsProps, "desk">) {
  const { hostSettings, remote, connection, settingsBusy } = desk.snapshot();
  const [error, setError] = useState("");
  const disabled = connection !== "connected" || Boolean(remote) || settingsBusy;
  const save = async (key: (typeof EXPERIMENTAL_ROWS)[number]["key"], enabled: boolean) => {
    setError("");
    try {
      await desk.settings({ [key]: enabled });
    } catch (error) {
      setError(errorText(error));
    }
  };
  return (
    <section className="preferences">
      {error && <p role="alert">{error}</p>}
      {EXPERIMENTAL_ROWS.map(({ key, label, about }) => (
        <label key={key} title={about}>
          {label}
          <input
            type="checkbox"
            checked={hostSettings?.[key] ?? false}
            disabled={disabled}
            onChange={(event) => void save(key, event.target.checked)}
          />
        </label>
      ))}
    </section>
  );
}

interface EditorProps {
  controls: Controls;
  original: KeyFile;
  text: string;
  change: (value: string) => void;
}
function useSave({ controls, original, text, change: propsChange }: EditorProps) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const save = async () => {
    if (busy) {
      return;
    }
    setBusy(true);
    try {
      await controls.save(original.text, text);
      controls.close();
    } catch (error_) {
      setError(errorText(error_));
      setBusy(false);
    }
  };
  const changeText = (value: string) => {
    setError("");
    propsChange(value);
  };
  return { busy, error, changeText, save };
}

function Editor(props: EditorProps) {
  const { original, text } = props;
  const { busy, error, changeText, save } = useSave(props);
  return (
    <section className="editor">
      <div title={original.path} className="trim">
        {tildify(original.path)}
      </div>
      <textarea
        aria-label="keybindings.json"
        value={text}
        readOnly={busy}
        spellCheck={false}
        onChange={(event) => changeText(event.target.value)}
        onKeyDown={(event) => {
          if (event.metaKey && event.key.toLowerCase() === "s") {
            event.preventDefault();
            void save();
          }
        }}
      />
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <SaveBar busy={busy} save={save} reset={() => changeText(defaultText)} />
    </section>
  );
}

interface BarProps {
  busy: boolean;
  save: () => Promise<void>;
  reset: () => void;
}
function SaveBar({ busy, save, reset }: BarProps) {
  return (
    <footer>
      <button type="button" disabled={busy} onClick={reset}>
        restore defaults
      </button>
      <button type="button" disabled={busy} onClick={() => void save()}>
        save <kbd>⌘s</kbd>
      </button>
    </footer>
  );
}

export function Settings(props: SettingsProps) {
  const [tab, setTab] = useState(initialTab(props));
  const edit = tab === "keybindings";
  const [draft, setDraft] = useState<KeyFile | null>(null);
  const original = draft ?? props.controls.file;
  const [text, setText] = useState<string | null>(null);
  return (
    <div className="settings" data-draft={(text !== null && text !== original.text) || undefined}>
      <div className="tabs">
        {["appearance", "host", "mcp", "providers", "experimental", "keybindings"].map((name) => (
          <button key={name} type="button" aria-pressed={tab === name} onClick={() => setTab(name)}>
            {name}
          </button>
        ))}
      </div>
      {edit ? (
        <Editor
          original={original}
          text={text ?? original.text}
          change={(value) => {
            setDraft(original);
            setText(value);
          }}
          controls={props.controls}
        />
      ) : (
        <PreferencesTab {...props} tab={tab} />
      )}
    </div>
  );
}

function initialTab(props: SettingsProps) {
  const { panel } = props.controls;
  if (panel?.id === "settings.keybindings") {
    return "keybindings";
  }
  return panel?.args === "host" ? "host" : "appearance";
}

function PreferencesTab(props: SettingsProps & { tab: string }) {
  if (props.tab === "experimental") {
    return <Experimental desk={props.desk} />;
  }
  if (props.tab === "host") {
    return <Host desk={props.desk} />;
  }
  if (props.tab === "mcp") {
    return <Mcp desk={props.desk} />;
  }
  if (props.tab === "providers") {
    return <Providers desk={props.desk} />;
  }
  return <Appearance {...props} />;
}
