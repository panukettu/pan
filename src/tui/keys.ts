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
