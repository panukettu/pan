import { themes, applyTheme } from "./colors.ts";

interface ThemeProps {
  name: string;
  onChange: (theme: string) => void;
}

export function Palettes({ name, onChange }: ThemeProps) {
  return (
    <div className="palettes">
      {themes.map(([id, base, , ink, accent, blue]) => (
        <button
          type="button"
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
