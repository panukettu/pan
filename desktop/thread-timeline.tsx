import { useLayoutEffect, useRef, useState } from "react";

import type { Item, ToolItem } from "../src/client/client.ts";
import { stripTerminalEscapes } from "../src/shared/ansi.ts";
import { TOOL_MARK } from "../src/shared/format.ts";
import { Icon } from "./icons.tsx";
import { Copy, Markdown } from "./thread-markdown.tsx";
import { Call } from "./thread-work.tsx";

interface More {
  kind: "more";
  id: string;
  first: string;
  count: number;
  failed: number;
}

type Step = Item | More;

interface Position {
  id: string;
  open: boolean;
}
interface Cursor {
  selected: Position | null;
  revealed: string[];
}

function compact(run: ToolItem[], { selected, revealed }: Cursor): Step[] {
  const first = run.at(2);
  if (!first || run.length <= 6 || revealed.includes(first.id)) {
    return run;
  }
  const hidden = run.slice(2, -2);
  if (hidden.some((item) => item.id === selected?.id)) {
    return run;
  }
  const failed = hidden.filter((item) => item.status === "failed").length;
  const more: More = {
    kind: "more",
    id: `hidden:${first.id}`,
    first: first.id,
    count: hidden.length,
    failed,
  };
  return [...run.slice(0, 2), more, ...run.slice(-2)];
}

function steps(items: Item[], cursor: Cursor) {
  const rows: Step[] = [];
  let run: ToolItem[] = [];
  for (const item of items) {
    if (item.kind === "tool") {
      run.push(item);
    } else if (item.text.trim()) {
      rows.push(...compact(run, cursor), item);
      run = [];
    }
  }
  return [...rows, ...compact(run, cursor)];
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
function Preview({ step }: PreviewProps) {
  if (step.kind === "more") {
    return (
      <>
        <span>{step.count} more calls</span>
        {step.failed > 0 && <span className="failed">{step.failed} failed</span>}
      </>
    );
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

function useActive(index: number, open: boolean, id?: string) {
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
  }, [index, open, id]);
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
  onMove: (index: number) => void;
  onToggle: (step: Step) => void;
}

function Steps({ rows, index, open, onMove, onToggle }: StepsProps) {
  const active = useActive(index, open, rows[index]?.id);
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
              onKeyDown={(event) => navigate(event, open, index, onMove)}
            >
              <Icon name="down" size={14} />
              <Preview step={step} />
            </button>
            {current && open && step.kind !== "more" && (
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

function useSteps(items: Item[]) {
  const [cursor, setCursor] = useState<Cursor>({ selected: null, revealed: [] });
  const { selected, revealed } = cursor;
  const rows = steps(items, cursor);
  const position = rows.findIndex((row) => row.id === selected?.id);
  const index = position === -1 ? rows.length - 1 : position;
  const open = position !== -1 && Boolean(selected?.open);
  const move = (at: number) => {
    const row = rows[Math.max(0, at)];
    const next = row && at < rows.length - 1 ? { id: row.id, open: false } : null;
    setCursor({ revealed, selected: next });
  };
  const toggle = (step: Step) => {
    if (step.kind === "more") {
      const id = step.first;
      setCursor({ revealed: [...revealed, id], selected: { id, open: false } });
    } else {
      const show = step.id !== selected?.id || !open;
      const follow = !show && rows.at(-1) === step;
      setCursor({ revealed, selected: follow ? null : { id: step.id, open: show } });
    }
  };
  return { rows, index, open, onMove: move, onToggle: toggle };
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
        <button type="button" aria-label="close timeline" onClick={onClose}>
          <Icon name="close" />
        </button>
      </div>
      <Steps {...view} />
    </section>
  );
}
