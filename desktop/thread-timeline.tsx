import { useLayoutEffect, useRef, useState } from "react";

import type { Item } from "../src/client/client.ts";
import { stripTerminalEscapes } from "../src/shared/ansi.ts";
import { TOOL_MARK } from "../src/shared/format.ts";
import { containsId, steps, type Step } from "../src/shared/timeline.ts";
import { Icon } from "./icons.tsx";
import { Copy, Markdown } from "./thread-markdown.tsx";
import { Call } from "./thread-work.tsx";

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
      {item.kind === "assistant" || item.kind === "reasoning" ? (
        <Markdown text={item.text} />
      ) : (
        <div className="thread-plain">{item.text}</div>
      )}
    </div>
  );
}

const clock = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" });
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
      <time>{step.at ? clock.format(step.at) : ""}</time>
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

function useActive(index: number, open: boolean, id?: string, showTools?: boolean) {
  const active = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => active.current?.focus({ preventScroll: true }), []);
  useLayoutEffect(() => {
    const button = active.current;
    if (
      document.activeElement === document.body ||
      document.activeElement?.closest(".thread-steps")
    ) {
      button?.focus({ preventScroll: true });
    }
    button?.parentElement?.scrollIntoView({ block: "nearest" });
  }, [index, open, id, showTools]);
  return active;
}

function navigate(
  event: React.KeyboardEvent<HTMLButtonElement>,
  open: boolean,
  index: number,
  onMove: (index: number) => void,
) {
  const delta = distance(event, open);
  if (delta !== undefined) {
    event.preventDefault();
    if (delta) {
      onMove(index + delta);
    }
  }
}

interface StepsProps {
  rows: Step[];
  index: number;
  open: boolean;
  showTools: boolean;
  onMove: (index: number) => void;
  onToggle: (step: Step) => void;
  onToggleTools: () => void;
}

function Steps({ rows, index, open, onMove, onToggle, showTools, onToggleTools }: StepsProps) {
  const active = useActive(index, open, rows[index]?.id, showTools);
  return (
    <div className="thread-steps">
      {rows.map((step, i) => {
        const current = i === index;
        return (
          <div key={step.id}>
            <button
              type="button"
              ref={current ? active : undefined}
              tabIndex={current ? 0 : -1}
              aria-current={current}
              aria-expanded={current && open}
              onClick={() => onToggle(step)}
              onKeyDown={(event) => {
                toolKey(event, onToggleTools);
                navigate(event, open, index, onMove);
              }}
            >
              <Icon name="down" size={14} />
              <Preview step={step} />
            </button>
            {current && open && step.kind !== "more" && step.kind !== "tools" && (
              <div className="thread-step-body">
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

export function Timeline({ items, onClose, notice }: TimelineProps) {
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
      <Steps {...view} />
    </section>
  );
}
