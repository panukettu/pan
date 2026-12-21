import { useEffect, useRef, useState, type KeyboardEvent } from "react";

import type { DraftAttachment } from "../src/shared/drafts.ts";
import { SUGGESTIONS_ID } from "./composer-slash.ts";
import type { Suggestion } from "./composer-types.ts";
import { Icon } from "./icons.tsx";

const glyphs = {
  spark:
    "M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8zM19 16l.7 1.9 1.8.6-1.8.7L19 21l-.7-1.8-1.8-.7 1.8-.6z",
  history: "M4 12a8 8 0 1 0 2.4-5.7L4 8.5M4 4v4.5h4.5M12 8v4l3 2",
};

interface GlyphProps {
  name: keyof typeof glyphs;
  size?: number;
}

/** Composer-only strokes, drawn like the shared icons. */
export function Glyph({ name, size = 17 }: GlyphProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={glyphs[name]} />
    </svg>
  );
}

interface SuggestionsProps {
  rows: Suggestion[];
  active: number;
  onPick: (row: Suggestion) => void;
}

export function Suggestions({ rows, active, onPick }: SuggestionsProps) {
  return (
    <div className="suggestions" role="listbox" id={SUGGESTIONS_ID} aria-label="suggestions">
      {rows.map((row, index) => (
        <button
          type="button"
          tabIndex={-1}
          key={row.key}
          id={`${SUGGESTIONS_ID}-${index}`}
          role="option"
          aria-selected={index === active}
          ref={(node) => {
            if (node && index === active) {
              node.scrollIntoView({ block: "nearest" });
            }
          }}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => onPick(row)}
        >
          <span className="name trim" title={row.label}>
            {row.label}
          </span>
          {row.hint && <span className="usage">{row.hint}</span>}
          <span className="about trim">{row.about}</span>
          {row.session && <span className="tag">session</span>}
        </button>
      ))}
    </div>
  );
}

interface HistoryProps {
  lines: string[];
  onPick: (line: string) => void;
  onClose: () => void;
}

interface MatchesProps {
  found: string[];
  active: number;
  onPick: (line: string) => void;
}

function Matches({ found, active, onPick }: MatchesProps) {
  const selected = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    selected.current?.scrollIntoView({ block: "nearest" });
  }, [active]);
  if (!found.length) {
    return <p className="empty">no matches</p>;
  }
  return (
    <div role="listbox" aria-label="sent prompts">
      {found.map((line, index) => (
        <button
          type="button"
          tabIndex={-1}
          role="option"
          key={line}
          ref={index === active ? selected : null}
          aria-selected={index === active}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => onPick(line)}
        >
          <span className="trim">{line.replaceAll("\n", " ⏎ ")}</span>
        </button>
      ))}
    </div>
  );
}

function searchKey(event: KeyboardEvent, actions: Record<string, () => void>) {
  const name = event.key === "r" && event.ctrlKey ? "ArrowDown" : event.key;
  const action = actions[name];
  if (action) {
    event.preventDefault();
    event.stopPropagation();
    action();
  }
}

function useSearch({ lines, onPick, onClose }: HistoryProps) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const needle = query.toLowerCase();
  const found = lines.filter((line) => line.toLowerCase().includes(needle)).slice(0, 40);
  const move = (step: number) =>
    setActive((index) => Math.max(0, Math.min(found.length - 1, index + step)));
  const pick = () => {
    const line = found[active];
    if (line !== undefined) {
      onPick(line);
    }
  };
  const change = (value: string) => {
    setQuery(value);
    setActive(0);
  };
  const actions = {
    ArrowUp: () => move(-1),
    ArrowDown: () => move(1),
    Escape: onClose,
    Enter: pick,
  };
  return { query, change, found, active, actions };
}

/** Sent prompts filtered as you type; enter recalls the highlighted one. */
export function HistorySearch(props: HistoryProps) {
  const { query, change, found, active, actions } = useSearch(props);
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => field.current?.focus(), []);
  return (
    <section className="recall" aria-label="prompt history">
      <input
        ref={field}
        type="search"
        aria-label="search prompts"
        placeholder="search sent prompts…"
        value={query}
        onChange={(event) => change(event.target.value)}
        onBlur={props.onClose}
        onKeyDown={(event) => searchKey(event, actions)}
      />
      <Matches found={found} active={active} onPick={props.onPick} />
    </section>
  );
}

interface ReviewProps {
  pending: boolean;
  onKeep: () => void;
  onRestore: () => void;
}

export function Review({ pending, onKeep, onRestore }: ReviewProps) {
  return (
    <section className="review" aria-label="enhanced prompt" aria-busy={pending}>
      <Glyph name="spark" size={15} />
      <span className="title">{pending ? "enhancing…" : "enhanced prompt"}</span>
      {!pending && (
        <>
          <button type="button" onClick={onKeep}>
            keep
          </button>
          <button type="button" onClick={onRestore}>
            restore <kbd>esc</kbd>
          </button>
        </>
      )}
    </section>
  );
}

interface AttachmentsProps {
  items: DraftAttachment[];
  onRemove: (item: DraftAttachment) => void;
}

export function Attachments({ items, onRemove }: AttachmentsProps) {
  return (
    <ul className="attachments" aria-label="attachments">
      {items.map((item) => (
        <li key={item.path} title={item.path}>
          {item.preview ? <img src={item.preview} alt="" /> : <span aria-hidden="true">▣</span>}
          <span className="trim">{item.name}</span>
          <button type="button" aria-label={`remove ${item.name}`} onClick={() => onRemove(item)}>
            <Icon name="close" size={12} />
          </button>
        </li>
      ))}
    </ul>
  );
}
