import type { KeyEvent } from "@opentui/core";

const PRINTABLE = /^[!-~]$/u;

/**
 * The action name of a key: the typed character for printable keys (so `R`, `G`, `?` work with or without the kitty
 * protocol), else OpenTUI's name (`space`, `return`, `up`, …), upper-cased for shift+letter.
 */
export function keyName(key: Pick<KeyEvent, "name" | "sequence" | "shift" | "ctrl" | "meta">) {
  if (!key.ctrl && !key.meta && PRINTABLE.test(key.sequence)) {
    return key.sequence;
  }
  return key.shift && key.name.length === 1 ? key.name.toUpperCase() : key.name;
}

/** What option+letter types on a Finnish Mac layout when the terminal doesn't send option as meta. */
const OPTION_TYPED: Record<string, string> = {
  "": "a",
  ç: "c",
  ü: "u",
  "√": "j",
  ª: "k",
  "˛": "h",
  ﬁ: "l",
  œ: "o",
  Œ: "O",
  π: "p",
  "–": "-",
};

/** The letter of an option+letter key, upper-cased with shift: sent as meta (ESC letter), or as the layout types it. */
export function optionLetter(key: Pick<KeyEvent, "name" | "sequence" | "ctrl" | "meta" | "shift">) {
  if (key.meta && !key.ctrl && key.name.length === 1) {
    return key.shift ? key.name.toUpperCase() : key.name;
  }
  return OPTION_TYPED[key.sequence] ?? null;
}
