import { useEffect, useState } from "react";

import { appIcons, type AppIcon, type DesktopApi } from "./bridge.ts";

const layouts = ["terminal", "compact", "panel"] as const;
const faces = [
  { id: "term", label: "Erisevka Term" },
  { id: "term-semi-extended", label: "Erisevka Term Semi-Extended" },
  { id: "term-extended", label: "Erisevka Term Extended" },
  { id: "term-semi-condensed", label: "Erisevka Term Semi-Condensed" },
  { id: "term-condensed", label: "Erisevka Term Condensed" },
  { id: "sans", label: "Erisevka Sans" },
] as const;
const fonts = [
  { area: "sidebar", size: 15, leading: 1.2, weight: 500 },
  { area: "composer", size: 17, leading: 1.4, weight: 450 },
  { area: "transcript", size: 16, leading: 1.48, weight: 450 },
  { area: "others", size: 16, leading: 1.45, weight: 450 },
] as const;
type Font = (typeof fonts)[number];
type Property = Exclude<keyof Font, "area">;
const sizes = Array.from({ length: 14 }, (_, index) => index + 11);
const heights = [1.1, 1.2, 1.3, 1.4, 1.45, 1.48, 1.5, 1.6, 1.7, 1.8, 1.9, 2];
const weights = new Map([
  [400, "regular"],
  [450, "book"],
  [500, "medium"],
  [600, "semibold"],
  [700, "bold"],
]);
const fields = [
  { key: "size", name: "font size", values: sizes },
  { key: "leading", name: "line height", values: heights },
  { key: "weight", name: "weight", values: [...weights.keys()] },
] as const;
type Field = (typeof fields)[number];

function storageKey(area: Font["area"], key: Property) {
  return area === "transcript" && key === "size" ? "size" : `${area}-${key}`;
}

function valueOf(font: Font, field: Field) {
  const value = Number(localStorage.getItem(storageKey(font.area, field.key)));
  return field.values.find((choice) => choice === value) ?? font[field.key];
}

function setFont(area: Font["area"], key: Property, value: number) {
  const unit = key === "size" ? "px" : "";
  document.documentElement.style.setProperty(`--${area}-${key}`, `${value}${unit}`);
}

function faceChoice() {
  return faces.find(({ id }) => id === localStorage.getItem("font"))?.id ?? faces[0].id;
}

function setFaceStyle(face: string) {
  const { style } = document.documentElement;
  style.setProperty("--font-face", face);
  style.setProperty("--code-face", face === "sans" ? faces[0].id : face);
}

function layoutChoice() {
  return layouts.find((name) => name === localStorage.getItem("layout")) ?? layouts[0];
}

document.documentElement.dataset["layout"] = layoutChoice();
setFaceStyle(faceChoice());
for (const font of fonts) {
  for (const field of fields) {
    setFont(font.area, field.key, valueOf(font, field));
  }
}

function labelFor(key: Property, value: number) {
  if (key === "weight") {
    return weights.get(value);
  }
  return key === "size" ? `${value} px` : value;
}

interface ChoiceProps {
  font: Font;
  field: Field;
}

function FontChoice({ font, field }: ChoiceProps) {
  const { area } = font;
  const { key } = field;
  return (
    <select
      aria-label={`${area} ${field.name}`}
      defaultValue={valueOf(font, field)}
      onChange={(event) => {
        const { value } = event.target;
        localStorage.setItem(storageKey(area, key), value);
        setFont(area, key, Number(value));
      }}
    >
      {field.values.map((value) => (
        <option key={value} value={value}>
          {labelFor(key, value)}
        </option>
      ))}
    </select>
  );
}

export function FontFace() {
  const [face, setFace] = useState(faceChoice);
  return (
    <label>
      font
      <select
        aria-label="font"
        value={face}
        onChange={(event) => {
          const next = faces.find(({ id }) => id === event.target.value)?.id ?? faces[0].id;
          localStorage.setItem("font", next);
          setFaceStyle(next);
          setFace(next);
        }}
      >
        {faces.map(({ id, label }) => (
          <option key={id} value={id}>
            {label}
          </option>
        ))}
      </select>
    </label>
  );
}

export function Typography() {
  return (
    <div className="typography" role="group" aria-label="typography">
      <strong>type</strong>
      {fields.map((field) => (
        <span key={field.key}>{field.name}</span>
      ))}
      {fonts.map((font) => (
        <div key={font.area} className="type-row">
          <span>{font.area}</span>
          {fields.map((field) => (
            <FontChoice key={field.key} font={font} field={field} />
          ))}
        </div>
      ))}
    </div>
  );
}

export function Layout() {
  const [layout, setLayout] = useState(layoutChoice);
  return (
    <div className="layouts" role="group" aria-label="composer layout">
      <strong>composer layout</strong>
      {layouts.map((name) => (
        <button
          type="button"
          key={name}
          aria-pressed={name === layout}
          onClick={() => {
            localStorage.setItem("layout", name);
            document.documentElement.dataset["layout"] = name;
            setLayout(name);
          }}
        >
          <span aria-hidden="true" className={`layout-preview ${name}`} />
          {name}
        </button>
      ))}
    </div>
  );
}

interface AppIconProps {
  api: Pick<DesktopApi, "appIcon">;
}

export function AppIconChoice({ api }: AppIconProps) {
  const [icon, setIcon] = useState<AppIcon>();
  useEffect(() => {
    let active = true;
    const load = async () => {
      const saved = await api.appIcon();
      if (active) {
        setIcon(saved);
      }
    };
    void load();
    return () => {
      active = false;
    };
  }, [api]);
  const choose = async (next: AppIcon) => setIcon(await api.appIcon(next));
  return (
    <div className="layouts" role="group" aria-label="app icon">
      <strong>app icon</strong>
      {appIcons.map(({ id, label }) => (
        <button type="button" key={id} aria-pressed={id === icon} onClick={() => void choose(id)}>
          <img className="icon-preview" src={`icons/${id}.png`} alt="" />
          {label}
        </button>
      ))}
    </div>
  );
}
