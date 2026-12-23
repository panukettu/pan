export interface TextFieldProps {
  label: string;
  value: string;
  placeholder: string;
  disabled: boolean;
  rows?: number;
  onChange: (value: string) => void;
}

export function TextField({ label, value, placeholder, disabled, rows, onChange }: TextFieldProps) {
  return (
    <label className="mcp-field">
      {label}
      {rows ? (
        <textarea
          rows={rows}
          value={value}
          disabled={disabled}
          spellCheck={false}
          placeholder={placeholder}
          onChange={(event) => onChange(event.target.value)}
        />
      ) : (
        <input
          type="text"
          value={value}
          disabled={disabled}
          placeholder={placeholder}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
    </label>
  );
}
