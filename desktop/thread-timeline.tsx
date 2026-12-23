import { useContext, useLayoutEffect, useRef, useState } from "react";

import type { Item } from "../src/client/client.ts";
import { stripTerminalEscapes } from "../src/shared/ansi.ts";
import { TOOL_MARK } from "../src/shared/format.ts";
import { containsId, steps, stepText, type Step } from "../src/shared/timeline.ts";
import { focusTimeline } from "./focus.ts";
import { Icon } from "./icons.tsx";
import { Clipboard } from "./thread-clipboard.ts";
import { Copy, Markdown } from "./thread-markdown.tsx";
import { Call, Timestamp } from "./thread-work.tsx";

interface Position {
  folded?: boolean;
  id: string;
  open: boolean;
}
interface Cursor {
  selected: Position | null;
  revealed: string[];
  showTools: boolean;
}

interface DetailsProps {
  item: Item;
}
function Details({ item }: DetailsProps) {
  if (item.kind === "tool") {
    return <Call item={item} />;
  }
  return (
    <div className="thread-detail">
      <Copy label="copy step" text={item.text} />
      {item.kind !== "notice" ? (
        <Markdown text={item.text} />
      ) : (
        <div className="thread-plain">{item.text}</div>
      )}
    </div>
  );
}

function label(item: Item) {
  if (item.kind === "tool") {
    return `${TOOL_MARK[item.status].text} ${item.name}`;
  }
  if (item.kind === "notice") {
    return item.level;
  }
  return item.kind === "user" ? "you" : item.kind;
}

interface PreviewProps {
  step: Step;
}
interface FoldProps {
  step: Exclude<Step, Item>;
}
function FoldPreview({ step }: FoldProps) {
  const more = step.kind === "more";
  const count = more ? step.hidden.length : step.tools.length;
  const noun = count === 1 ? "tool call" : "tool calls";
  return (
    <>
      {!more && <span className={step.status}>{TOOL_MARK[step.status].text}</span>}
      <span>
        {count} {more ? "more calls" : noun}
      </span>
      {step.failed > 0 && <span className="failed">{step.failed} failed</span>}
    </>
  );
}
function Preview({ step }: PreviewProps) {
  if (step.kind === "more" || step.kind === "tools") {
    return <FoldPreview step={step} />;
  }
  const text = step.kind === "tool" ? step.summary : step.text;
  const preview = stripTerminalEscapes(text.trimStart().split("\n", 1)[0] ?? "").replace(
    /^#{1,6}\s+/u,
    "",
  );
  return (
    <>
      <Timestamp at={step.at} />
      <span className={`trim step-label ${step.kind === "tool" ? step.status : label(step)}`}>
        {label(step)}
      </span>
      <span className="trim">{preview}</span>
    </>
  );
}

const movement = new Map([
  ["j", 1],
  ["k", -1],
  ["ArrowDown", 1],
  ["ArrowUp", -1],
  ["Home", -Infinity],
  ["End", Infinity],
]);

function distance(event: React.KeyboardEvent<HTMLButtonElement>, open: boolean) {
  const { key, currentTarget } = event;
  if (event.altKey || event.metaKey || event.ctrlKey) {
    return undefined;
  }
  if (key !== "PageDown" && key !== "PageUp") {
    return movement.get(key);
  }
  return page(currentTarget, key === "PageDown" ? 1 : -1, open);
}
function page(currentTarget: HTMLButtonElement, direction: number, open: boolean) {
  const body = currentTarget.nextElementSibling;
  if (open && body) {
    body.scrollBy(0, direction * body.clientHeight);
    return 0;
  }
  const height = currentTarget.closest(".thread-steps")?.clientHeight ?? 0;
  return direction * Math.max(1, Math.floor(height / currentTarget.clientHeight) - 1);
}

function useActive({ rows, index, open, opening, showTools }: StepsProps) {
  const active = useRef<HTMLButtonElement>(null);
  const focusOnOpen = useRef(opening);
  const id = rows[index]?.id;
  useLayoutEffect(() => {
    const button = active.current;
    focusTimeline(button, focusOnOpen.current);
    focusOnOpen.current = false;
    button?.parentElement?.scrollIntoView({ block: "nearest" });
  }, [index, open, id, showTools]);
  return active;
}

function stepKey(
  event: React.KeyboardEvent<HTMLButtonElement>,
  { open, index, onMove, onToggleTools }: StepsProps,
) {
  if (event.defaultPrevented) {
    return;
  }
  toolKey(event, onToggleTools);
  const delta = distance(event, open);
  if (delta !== undefined) {
    event.preventDefault();
    if (delta) {
      onMove(index + delta);
    }
  }
}

interface StepsProps {
  opening: boolean;
  rows: Step[];
  index: number;
  open: boolean;
  showTools: boolean;
  onMove: (index: number) => void;
  onToggle: (step: Step) => void;
  onToggleTools: () => void;
}

function copyStep(
  event: React.KeyboardEvent,
  step: Step,
  copy: React.ContextType<typeof Clipboard>,
) {
  if (
    event.defaultPrevented ||
    !copy ||
    !event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey
  ) {
    return;
  }
  if (event.code === "KeyC") {
    event.preventDefault();
    copy(stepText(step));
  }
}

function Steps(props: StepsProps) {
  const { rows, index, open, onToggle } = props;
  const active = useActive(props);
  const copy = useContext(Clipboard);
  return (
    <div className="thread-steps">
      {rows.map((step, i) => {
        const current = i === index;
        return (
          <div key={step.id} onKeyDownCapture={(event) => copyStep(event, step, copy)}>
            <button
              type="button"
              ref={current ? active : undefined}
              tabIndex={current ? 0 : -1}
              aria-current={current}
              aria-expanded={current && open}
              aria-keyshortcuts="Alt+C"
              onClick={() => onToggle(step)}
              onKeyDown={(event) => stepKey(event, props)}
            >
              <Icon name="down" size={14} />
              <Preview step={step} />
            </button>
            {current && open && step.kind !== "more" && step.kind !== "tools" && (
              <div className="thread-step-body" tabIndex={-1}>
                <Details item={step} />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

interface TimelineProps {
  opening: boolean;
  items: Item[];
  onClose: () => void;
  notice: string;
}

function toggleMode(cursor: Cursor, row?: Step): Cursor {
  const showTools = !cursor.showTools;
  if (!row || !cursor.selected) {
    return { selected: null, revealed: [], showTools };
  }
  const collapse = !showTools && (row.kind === "tool" || row.kind === "more");
  const selected = collapse ? { id: row.id, open: false } : cursor.selected;
  return { selected, revealed: [], showTools };
}

function pinnedCall({ showTools, selected }: Cursor) {
  return showTools && selected && !selected.folded ? selected.id : undefined;
}

function timelineRows(items: Item[], cursor: Cursor) {
  const { selected, revealed, showTools } = cursor;
  const pinned = pinnedCall(cursor);
  const expanded = new Set(revealed);
  const rows = steps(items, { showTools, open: expanded, pinned });
  const position = selected ? rows.findIndex((row) => containsId(row, selected.id)) : -1;
  const index = position === -1 ? rows.length - 1 : position;
  return {
    rows,
    index,
    revealed: [...expanded],
    open: position !== -1 && Boolean(selected && selected.open),
  };
}

function useSteps(items: Item[]) {
  const [cursor, setCursor] = useState<Cursor>({ selected: null, revealed: [], showTools: false });
  const { selected, showTools } = cursor;
  const { rows, index, open, revealed } = timelineRows(items, cursor);
  const move = (at: number) => {
    const row = rows[Math.max(0, at)];
    const next =
      row && at < rows.length - 1 ? { id: row.id, open: false, folded: row.kind === "more" } : null;
    setCursor({ showTools, revealed, selected: next });
  };
  const toggle = (step: Step) => {
    const { id } = step;
    if (step.kind === "more" || step.kind === "tools") {
      setCursor({ showTools, revealed: [...revealed, id], selected: { id, open: false } });
    } else {
      const show = id !== selected?.id || !open;
      const follow = !show && rows.at(-1) === step;
      setCursor({ showTools, revealed, selected: follow ? null : { id, open: show } });
    }
  };
  const onToggleTools = () => setCursor(toggleMode(cursor, rows[index]));
  return { rows, index, open, onMove: move, onToggle: toggle, showTools, onToggleTools };
}

function toolKey(event: React.KeyboardEvent, toggle: () => void) {
  if (event.key === "e" && !event.metaKey && !event.ctrlKey && !event.altKey) {
    event.preventDefault();
    toggle();
  }
}

export function Timeline({ items, onClose, notice, opening }: TimelineProps) {
  const view = useSteps(items);
  return (
    <section className="thread-timeline" aria-label="timeline">
      <div className="thread-tools">
        <strong>timeline</strong>
        <small>
          {view.index + 1}/{view.rows.length}
        </small>
        <small role="status">{notice}</small>
        <button
          type="button"
          className="thread-tools-toggle"
          aria-pressed={view.showTools}
          aria-keyshortcuts="e"
          onKeyDown={(event) => toolKey(event, view.onToggleTools)}
          onClick={() => view.onToggleTools()}
        >
          tool calls <kbd>e</kbd>
        </button>
        <button type="button" aria-label="close timeline" onClick={onClose}>
          <Icon name="close" />
        </button>
      </div>
      <Steps {...view} opening={opening} />
    </section>
  );
}
