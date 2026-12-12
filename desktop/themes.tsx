import { useRef } from "react";

import { Icon } from "./icons.tsx";

const themes = [
  ["abyss", "#000f16", "#00050a", "#c9dcdd", "#15f9d7", "#24c0fe"],
  ["alt", "#19181c", "#121115", "#bfbdb6", "#24ffb6", "#53bdfa"],
  ["amethyst", "#121219", "#07070d", "#dddde3", "#a17ff5", "#65c1fe"],
  ["ash", "#151614", "#0a0a09", "#e1e2dd", "#c0e73f", "#5cc5f7"],
  ["blush", "#120a0e", "#080305", "#e9dede", "#fe7b94", "#92c1fd"],
  ["canopy", "#0a100b", "#030703", "#dbe4db", "#9ce432", "#75d5ff"],
  ["ember", "#120d0a", "#080403", "#e0d2bf", "#fea573", "#02c2fa"],
  ["fuchsia", "#0d0c10", "#050407", "#dfe1e5", "#f366d1", "#24c0fe"],
  ["garnet", "#130a0a", "#090303", "#e3d8d6", "#ff645f", "#65c1fe"],
  ["geist", "#0a0a0a", "#030303", "#e8e8e8", "#0c84fa", "#7cbdff"],
  ["gemini", "#1b1c1f", "#0f1013", "#e0e1e3", "#6f8bed", "#8bb5fa"],
  ["graphite", "#0c0f12", "#040508", "#ced5dc", "#5d95fd", "#24c0fe"],
  ["jade", "#040e0a", "#021a12", "#d2ded9", "#4afab7", "#7ac2fe"],
  ["moss", "#0c110c", "#030603", "#dee8dc", "#92de40", "#1bc3f3"],
  ["nebula", "#180b26", "#0e031b", "#dddceb", "#7f68ff", "#aa9afe"],
  ["nemesis", "#0d0e12", "#040507", "#e0e1e3", "#6f8bed", "#8bb5fa"],
  ["ocean", "#0a0b17", "#03030c", "#c6cedf", "#46fbfb", "#9bbefd"],
  ["overload", "#0e1016", "#080a0f", "#bfbdb6", "#24ffb6", "#53bdfa"],
  ["oxide", "#190e0c", "#0e0504", "#e8dbd1", "#4ad0ba", "#5cb4ef"],
  ["pink", "#0e0a0c", "#050304", "#ece6e9", "#fe81bc", "#e9ceff"],
  ["primer", "#0d1116", "#04060a", "#ccd2d7", "#4c99f8", "#89c3fe"],
  ["solar", "#130e0c", "#080504", "#e3d9d1", "#fdb07b", "#24c0fe"],
  ["verdigris", "#0e1d21", "#041215", "#d7e4e4", "#f7a470", "#5bbafd"],
  ["vibrancy", "#121212", "#0c0c0c", "#bfbdb6", "#24ffb6", "#53bdfa"],
  ["violet", "#14101c", "#0a0610", "#e3dfea", "#b4abfd", "#b4abfd"],
] as const;

function applyTheme(name: string) {
  const theme = themes.find(([id]) => id === name);
  if (!theme) {
    return;
  }
  const [id, base, side, ink, accent, blue] = theme;
  for (const [key, value] of Object.entries({ base, side, ink, accent, blue })) {
    document.documentElement.style.setProperty(`--${key}`, value);
  }
  localStorage.setItem("theme", id);
}

applyTheme(localStorage.getItem("theme") ?? "overload");

interface ThemeProps {
  name: string;
  onChange: (theme: string) => void;
}

export function Themes({ name, onChange }: ThemeProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  return (
    <>
      <button
        className="theme"
        type="button"
        aria-label="choose theme"
        onClick={() => dialog.current?.showModal()}
      >
        <span className="swatch" />
        {name}
        <Icon name="down" size={15} />
      </button>
      <dialog ref={dialog} aria-label="themes" closedby="any">
        <form method="dialog">
          <header>
            overload
            <button aria-label="close" type="submit">
              <Icon name="close" />
            </button>
          </header>
          <Palettes name={name} onChange={onChange} />
        </form>
      </dialog>
    </>
  );
}
function Palettes({ name, onChange }: ThemeProps) {
  return (
    <div className="palettes">
      {themes.map(([id, base, , ink, accent, blue]) => (
        <button
          type="submit"
          key={id}
          aria-pressed={name === id}
          onClick={() => {
            applyTheme(id);
            onChange(id);
          }}
        >
          <span
            className="swatch"
            style={{
              background: `linear-gradient(90deg,${base} 25%,${blue} 25% 50%,${accent} 50% 75%,${ink} 75%)`,
            }}
          />
          {id}
        </button>
      ))}
    </div>
  );
}
