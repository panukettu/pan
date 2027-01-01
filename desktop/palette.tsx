import { useLayoutEffect, useMemo, useRef, useState } from "react";

import type { SessionInfo } from "../src/client/client.ts";
import { shortcutLabel } from "../src/shared/format.ts";
import { visibleRequest } from "./actions.ts";
import type { Controls } from "./controls.ts";
import { title } from "./desk.ts";
import { Icon, Mark } from "./icons.tsx";
import { commands, labels, type Command } from "./keys.ts";

interface PaletteProps {
  commandsFirst: boolean;
  github: boolean;
  files: boolean;
  review: boolean;
  reviewing: boolean;
  pull: boolean;
  sessions: SessionInfo[];
  controls: Controls;
}
interface Choice {
  id: string;
  name: string;
  extra: string;
  profile?: SessionInfo;
  action: () => void;
}

const answers = new Set<Command>(["prompt.accept", "prompt.deny"]);

/** Answers go only to the request `seen` before the palette covered it. */
function choices(
  { controls, sessions, github, files, review, reviewing, pull }: PaletteProps,
  mode: boolean,
  seen: string,
): Choice[] {
  if (mode) {
    return commands
      .filter((id) => id !== "palette.commands")
      .filter((id) => id !== "view.pulls" || github)
      .filter((id) => id !== "view.review" || review)
      .filter((id) => id !== "view.files" || files)
      .filter(
        (id) =>
          !id.startsWith("review.") || (review && reviewing) || (pull && id === "review.tree"),
      )
      .map((id) => ({
        id,
        name: labels[id],
        extra: shortcutLabel(controls.bindings[id]),
        action: () => controls.run(id, answers.has(id) ? seen : undefined),
      }));
  }
  return sessions.map((session) => ({
    id: session.id,
    name: title(session),
    profile: session,
    extra: [session.profile, session.cwd.split("/").at(-1)].join(" · "),
    action: () => controls.select(session.id),
  }));
}

function score(choice: Choice, query: string) {
  const name = choice.name.toLowerCase();
  if (name.startsWith(query)) {
    return 3;
  }
  const haystack = `${name} ${choice.extra} ${choice.id}`.toLowerCase();
  if (haystack.includes(query)) {
    return 2;
  }
  return fuzzy(haystack, query);
}

function fuzzy(haystack: string, query: string) {
  let index = 0;
  for (const char of query) {
    index = haystack.indexOf(char, index);
    if (index === -1) {
      return 0;
    }
    index += 1;
  }
  return 1;
}

function results(options: Choice[], query: string) {
  if (!query) {
    return options;
  }
  return options
    .map((option) => ({ option, rank: score(option, query) }))
    .filter(({ rank }) => rank > 0)
    .toSorted((a, b) => b.rank - a.rank)
    .map(({ option }) => option);
}

const caret = (
  <span className="caret" aria-hidden="true">
    ❯
  </span>
);

interface ListProps {
  options: Choice[];
  selected: number;
  setIndex: (value: number) => void;
}
function List({ options, selected, setIndex }: ListProps) {
  const active = useRef<HTMLButtonElement>(null);
  const id = options[selected]?.id;
  useLayoutEffect(() => {
    active.current?.scrollIntoView({ block: "nearest" });
  }, [id]);
  return (
    <div role="listbox" id="matches" aria-label="matches">
      {options.map(({ id, name, extra, profile, action }, index) => (
        <button
          type="button"
          role="option"
          key={id}
          id={`choice-${index}`}
          tabIndex={-1}
          ref={selected === index ? active : null}
          aria-selected={selected === index}
          onMouseDown={(event) => event.preventDefault()}
          onMouseMove={(event) => {
            if (event.movementX || event.movementY) {
              setIndex(index);
            }
          }}
          onClick={action}
        >
          {profile ? <Mark provider={profile.provider} /> : caret}
          <span className="trim">{name}</span>
          {profile ? <small className="trim">{extra}</small> : <kbd>{extra}</kbd>}
        </button>
      ))}
      {!options.length && <p>no matches</p>}
    </div>
  );
}

function navigate(event: React.KeyboardEvent, list: ListProps) {
  const { options, selected, setIndex } = list;
  if (event.nativeEvent.isComposing || !options.length) {
    return;
  }
  if (event.key === "Enter") {
    event.preventDefault();
    options[selected]?.action();
  }
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    const step = event.key === "ArrowDown" ? 1 : -1;
    setIndex((selected + step + options.length) % options.length);
  }
}

/** WebKit focuses a filled input with the cursor at its start. */
function cursorToEnd({ target }: React.FocusEvent<HTMLInputElement>) {
  target.setSelectionRange(target.value.length, target.value.length);
}

export function Palette(props: PaletteProps) {
  const [query, setQuery] = useState(props.commandsFirst ? ">" : "");
  const [index, setIndex] = useState(0);
  const seen = useMemo(() => visibleRequest(), []);
  const mode = query.startsWith(">");
  const term = query.replace(/^>/u, "").trim().toLowerCase();
  const options = results(choices(props, mode, seen), term);
  const selected = Math.min(index, options.length - 1);
  const list = { options, selected, setIndex };
  return (
    <>
      <label>
        <Icon name="search" />
        <input
          role="combobox"
          aria-label={mode ? "commands" : "sessions"}
          aria-expanded="true"
          aria-controls="matches"
          aria-activedescendant={selected < 0 ? undefined : `choice-${selected}`}
          spellCheck={false}
          autoComplete="off"
          placeholder="switch session"
          value={query}
          onFocus={cursorToEnd}
          onChange={(event) => {
            setQuery(event.target.value);
            setIndex(0);
          }}
          onKeyDown={(event) => navigate(event, list)}
        />
        <span>{mode ? "commands" : "sessions"}</span>
      </label>
      <List {...list} />
    </>
  );
}
