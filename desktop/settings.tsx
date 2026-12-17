import { useState } from "react";

import { tildify } from "../src/shared/format.ts";
import { LIST_REFRESHES } from "../src/shared/settings.ts";
import { applyTheme, themes } from "./colors.ts";
import type { Controls } from "./controls.ts";
import type { Workspace } from "./desk.ts";
import { Host } from "./host.tsx";
import { defaultText, type KeyFile } from "./keys.ts";

interface SettingsProps {
  desk: Workspace;
  panel: string;
  controls: Controls;
  edit: boolean;
  theme: string;
  onTheme: (value: string) => void;
}

interface Preferences {
  clock: boolean;
  motion: boolean;
  notify: boolean;
  size: number;
}
function apply(prefs: Preferences) {
  const root = document.documentElement;
  root.classList.toggle("still", !prefs.motion);
  root.classList.toggle("no-clock", !prefs.clock);
  root.style.setProperty("--message-size", `${prefs.size}px`);
}
function preferences() {
  return {
    clock: localStorage.getItem("clock") !== "false",
    notify: localStorage.getItem("notify") === "true",
    motion: localStorage.getItem("motion") !== "false",
    size: Number(localStorage.getItem("size")) || 16,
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
  return (
    <label>
      session refresh
      <select
        value={desk.snapshot().refreshMs}
        onChange={(event) => desk.setRefresh(Number(event.target.value))}
      >
        {LIST_REFRESHES.map((ms) => (
          <option key={ms} value={ms}>
            {ms ? `${ms / 1000}s` : "off"}
          </option>
        ))}
      </select>
    </label>
  );
}

function Appearance({ theme, onTheme, desk }: SettingsProps) {
  const { prefs, update } = useAppearance();
  return (
    <section className="preferences">
      <ThemeChoice theme={theme} onTheme={onTheme} />
      <Refresh desk={desk} />
      <FontSize value={prefs.size} onSize={(size) => update({ size })} />
      <label>
        prompt clock
        <input
          type="checkbox"
          checked={prefs.clock}
          onChange={(event) => update({ clock: event.target.checked })}
        />
      </label>
      <label>
        animations
        <input
          type="checkbox"
          checked={prefs.motion}
          onChange={(event) => update({ motion: event.target.checked })}
        />
      </label>
      <label>
        notify when waiting
        <input
          type="checkbox"
          checked={prefs.notify}
          onChange={(event) => update({ notify: event.target.checked })}
        />
      </label>
    </section>
  );
}

interface SizeProps {
  value: number;
  onSize: (size: number) => void;
}
function FontSize({ value, onSize }: SizeProps) {
  return (
    <label>
      message size
      <select value={value} onChange={(event) => onSize(Number(event.target.value))}>
        {[13, 14, 15, 16, 17, 18, 19, 20, 22, 24].map((size) => (
          <option key={size} value={size}>
            {size} px
          </option>
        ))}
      </select>
    </label>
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
      setError(error_ instanceof Error ? error_.message : String(error_));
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
    <div className="settings">
      <div className="tabs">
        {["appearance", "host", "keybindings"].map((name) => (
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
  if (props.edit) {
    return "keybindings";
  }
  return props.panel === "host.settings" ? "host" : "appearance";
}

function PreferencesTab(props: SettingsProps & { tab: string }) {
  if (props.tab === "host") {
    return <Host desk={props.desk} />;
  }
  return <Appearance {...props} />;
}
