import { useRef, useState } from "react";

import { parseJson } from "../src/shared/wire.ts";
import { pullKey, type Workspace } from "./desk.ts";
import { usePR } from "./pull-session.ts";

export function useField(desk: Workspace, scope: string[], initial: string) {
  const key = `github.input.${JSON.stringify([desk.snapshot().remote, ...scope])}`;
  const [saved, setSaved] = useState(() => localStorage.getItem(key));
  const failed = useRef(false);
  const set = (text: string | null) => {
    setSaved(text);
    try {
      if (text === null) {
        localStorage.removeItem(key);
      } else {
        localStorage.setItem(key, text);
      }
      failed.current = false;
    } catch (error) {
      if (!failed.current) {
        desk.report(error);
      }
      failed.current = true;
    }
  };
  return { value: saved ?? initial, set, reset: () => set(null), dirty: saved !== null };
}
export function usePullField(name: string, initial: string) {
  const { session } = usePR();
  return useField(session.desk, [pullKey(session.pr), name], initial);
}

function readEdit(raw: string) {
  const edit = parseJson(raw);
  if (
    edit &&
    typeof edit === "object" &&
    "value" in edit &&
    "from" in edit &&
    typeof edit.value === "string" &&
    (typeof edit.from === "string" || edit.from === null)
  ) {
    return { value: edit.value, from: edit.from };
  }
  return { value: raw, from: null };
}
export function useEdit(field: string, current: string) {
  const stored = usePullField(`edit.${field}`, "");
  const { from, value } = stored.dirty ? readEdit(stored.value) : { from: current, value: current };
  const save = (text: string, base: string | null) => {
    if (text === current && current === base) {
      stored.reset();
    } else {
      stored.set(JSON.stringify({ from: base, value: text }));
    }
  };
  return {
    from,
    value,
    conflict: from !== current,
    dirty: stored.dirty,
    reset: stored.reset,
    set: (text: string) => save(text, from),
    accept: () => save(value, current),
  };
}
