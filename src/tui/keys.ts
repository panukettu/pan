import type { KeyEvent } from "@opentui/core";

import { shortcutLabel } from "../shared/format.ts";

const PRINTABLE = /^[!-~]$/u;

const macKeys = new Map([
  ["home", "fn+←"],
  ["end", "fn+→"],
  ["pageup", "fn+↑"],
  ["pagedown", "fn+↓"],
]);

export function keyLabel(key: string) {
  const start = key.lastIndexOf("+") + 1;
  const label = process.platform === "darwin" && macKeys.get(key.slice(start));
  return shortcutLabel(label ? key.slice(0, start) + label : key);
}

export const pageKeys = `${keyLabel("pageup")}/${keyLabel("pagedown")}`;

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

/** What option+key types on a Finnish Mac layout when the terminal doesn't send option as meta. */
const OPTION_TYPED: Record<string, string> = {
  "": "a",
  ç: "c",
  "∂": "d",
  É: "E",
  ü: "u",
  "√": "j",
  ª: "k",
  "˛": "h",
  ﬁ: "l",
  œ: "o",
  Œ: "O",
  π: "p",
  "•": "q",
  "†": "t",
  "–": "-",
  "≈": "0",
  "\u00a0": "space",
};

/** ⌥← and ⌥→ as Ghostty and Terminal.app send them: the shell's word-left and word-right. */
const WORD_ARROWS: Record<string, string> = { "\u001Bb": "left", "\u001Bf": "right" };

export function arrowName(key: Pick<KeyEvent, "name" | "sequence">) {
  return WORD_ARROWS[key.sequence] ?? key.name;
}

/** The key of an option+key chord, upper-cased with shift: sent as meta (ESC key), or as the layout types it. */
export function optionLetter(key: Pick<KeyEvent, "name" | "sequence" | "ctrl" | "meta" | "shift">) {
  if (key.meta && !key.ctrl) {
    if (key.name === "space") {
      return "space";
    }
    if (key.name.length === 1) {
      return key.shift ? key.name.toUpperCase() : key.name;
    }
  }
  return OPTION_TYPED[key.sequence] ?? null;
}
