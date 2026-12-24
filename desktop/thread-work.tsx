import {
  Fragment,
  memo,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import type { Item, TextItem, ToolAction, ToolItem } from "../src/client/client.ts";
import { stripTerminalEscapes } from "../src/shared/ansi.ts";
import { TOOL_MARK, clockTime } from "../src/shared/format.ts";
import { clip } from "../src/shared/text.ts";
import { TOOL_GROUP, TOOL_NOUN, TOOL_VERB, runStatus, shortTarget } from "../src/shared/work.ts";
import { useAction } from "./actions.ts";
import { Icon } from "./icons.tsx";
import { Copy, Markdown } from "./thread-markdown.tsx";

interface Work {
  kind: "work";
  id: string;
  thoughts: TextItem[];
  runs: ToolItem[][];
}

function add(work: Work, item: ToolItem | TextItem) {
  if (item.kind !== "tool") {
    work.thoughts.push(item);
    return;
  }
  const run = work.runs.at(-1);
  const first = run?.[0];
  if (run && first && TOOL_GROUP[first.action] === TOOL_GROUP[item.action]) {
    run.push(item);
  } else {
    work.runs.push([item]);
  }
}

function workAtEnd(entries: (Item | Work)[], id: string) {
  const last = entries.at(-1);
  if (last?.kind === "work") {
    return last;
  }
  const work: Work = { kind: "work", id, thoughts: [], runs: [] };
  entries.push(work);
  return work;
}

function collect(items: Item[]) {
  const entries: (Item | Work)[] = [];
  for (const item of items.filter((value) => value.kind === "tool" || value.text.trim())) {
    if (item.kind === "tool" || item.kind === "reasoning") {
      add(workAtEnd(entries, item.id), item);
    } else {
      entries.push(item);
    }
  }
  return entries;
}

function tally(run: ToolItem[]) {
  const seen = new Map<string, number>();
  for (const tool of run) {
    const names = tool.targets.length ? tool.targets : [tool.summary || tool.name];
    for (const name of names) {
      const value = clip(shortTarget(tool.action, name), 36);
      seen.set(value, (seen.get(value) ?? 0) + 1);
    }
  }
  return [...seen].map(([name, n]) => (n > 1 ? `${name} ×${n}` : name)).join(" · ");
}

function counts(run: ToolItem[]) {
  const totals = new Map<ToolAction, number>();
  for (const { action, targets } of run) {
    totals.set(action, (totals.get(action) ?? 0) + Math.max(1, targets.length));
  }
  return [...totals]
    .map(([action, n]) => {
      const [one, many] = TOOL_NOUN[action];
      return `${n} ${n === 1 ? one : many}`;
    })
    .join(", ");
}

interface CallProps {
  item: ToolItem;
}
function CallView({ item }: CallProps) {
  const text = stripTerminalEscapes(item.output).trimEnd();
  return (
    <div className={`thread-call ${item.status}`}>
      <div>
        <span data-find>
          <b>{item.name}</b> {stripTerminalEscapes(item.summary)}
        </span>
        <Copy label="copy output" text={text} />
      </div>
      {text && <pre data-find>{text}</pre>}
    </div>
  );
}

export const Call = memo(CallView);

function sameItems<T>(before: T[], after: T[]) {
  return before.length === after.length && before.every((item, index) => item === after[index]);
}

const FAILURE_LINES = 7;
const LINE_CHARS = 140;
const THOUGHT_CHARS = 160;

function Failure({ item }: CallProps) {
  const lines = stripTerminalEscapes(item.output).trimEnd().split("\n");
  const shown =
    lines.length > FAILURE_LINES
      ? [...lines.slice(0, 3), `… ${lines.length - 6} more lines`, ...lines.slice(-3)]
      : lines;
  return (
    <pre className="thread-failure failed" data-find>
      {[`${item.name} ${item.summary}`, ...shown].map((line) => clip(line, LINE_CHARS)).join("\n")}
    </pre>
  );
}

interface RunProps {
  run: ToolItem[];
  expanded: boolean;
}
function RunView({ run, expanded }: RunProps) {
  const [open, setOpen] = useState(expanded);
  const state = runStatus(run);
  const verb =
    TOOL_VERB[TOOL_GROUP[run[0]?.action ?? "other"]][state === "running" ? 0 : 1].toLowerCase();
  return (
    <div className="thread-run">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className={state} role="img" aria-label={state}>
          {TOOL_MARK[state].text}
        </span>
        <span data-find>
          {verb} {counts(run)}
        </span>
        <span className="trim" data-find>
          {tally(run)}
        </span>
        <Icon name="down" size={14} />
      </button>
      {open
        ? run.map((item) => <Call key={item.id} item={item} />)
        : run
            .filter((tool) => tool.status === "failed")
            .map((item) => <Failure key={item.id} item={item} />)}
    </div>
  );
}

const Run = memo(
  RunView,
  (before, after) => before.expanded === after.expanded && sameItems(before.run, after.run),
);

interface ThoughtsProps {
  thoughts: TextItem[];
  expanded: boolean;
}
function ThoughtsView({ thoughts, expanded }: ThoughtsProps) {
  const [open, setOpen] = useState(expanded);
  const latest = thoughts.at(-1);
  if (!latest) {
    return null;
  }
  return (
    <div className="thread-run thoughts">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span>∴</span>
        <span>thinking</span>
        <span className="trim" data-find>
          {!open && clip(latest.text.replaceAll(/\*\*|`/gu, ""), THOUGHT_CHARS)}
        </span>
        <Icon name="down" size={14} />
      </button>
      {open && thoughts.map((item) => <Markdown key={item.id} text={item.text} />)}
    </div>
  );
}

const Thoughts = memo(
  ThoughtsView,
  (before, after) =>
    before.expanded === after.expanded && sameItems(before.thoughts, after.thoughts),
);

const fullTime = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "medium" });

export function Timestamp({ at }: Pick<Item, "at">) {
  if (!at) {
    return <time />;
  }
  const date = new Date(at);
  return (
    <time dateTime={date.toISOString()} title={fullTime.format(date)}>
      {clockTime(date)}
    </time>
  );
}

interface MessageProps {
  item: Item;
  profile: string;
  streaming: boolean;
}
function Entry({ item, profile, streaming }: MessageProps) {
  if (item.kind === "notice") {
    return (
      <p data-find className={`${item.level} thread-plain`}>
        {item.text}
      </p>
    );
  }
  if (item.kind === "user") {
    return (
      <article className="user" data-item={item.id}>
        <Markdown text={item.text} />
        <Copy label="copy message" text={item.text} />
        <Timestamp at={item.at} />
      </article>
    );
  }
  if (item.kind === "assistant") {
    return (
      <article className="assistant" data-item={item.id}>
        <div className="thread-author">
          <b>{profile}</b>
          <Copy label="copy reply" text={item.text} />
          <Timestamp at={item.at} />
        </div>
        <Markdown text={item.text} streaming={streaming} />
      </article>
    );
  }
  return null;
}
const Message = memo(Entry);

const PAGE = 32;
const PAGE_CHARS = 80_000;

function chars(item: Item) {
  return item.kind === "tool" ? item.summary.length + item.output.length : item.text.length;
}

function shownChars(tool: ToolItem) {
  const failure =
    tool.status === "failed" ? Math.min(tool.output.length, FAILURE_LINES * LINE_CHARS) : 0;
  return tool.summary.length + failure;
}

function size(entry: Item | Work, expanded: boolean) {
  if (entry.kind !== "work") {
    return chars(entry);
  }
  if (expanded) {
    return [...entry.thoughts, ...entry.runs.flat()].reduce((sum, item) => sum + chars(item), 0);
  }
  const thought = Math.min(entry.thoughts.at(-1)?.text.length ?? 0, THOUGHT_CHARS);
  return entry.runs.flat().reduce((sum, tool) => sum + shownChars(tool), thought);
}

/** The first entry of the page ending before `end`: at least one, at most PAGE entries or PAGE_CHARS. */
function pageStart(sizes: number[], end: number) {
  let start = end - 1;
  let total = sizes[start] ?? 0;
  while (start > 0 && end - start < PAGE && total + (sizes[start - 1] ?? 0) <= PAGE_CHARS) {
    start -= 1;
    total += sizes[start] ?? 0;
  }
  return Math.max(0, start);
}

interface Anchor {
  row: Element;
  top: number;
}

function restoreAnchor(pane: Element, anchor: Anchor | null) {
  if (anchor?.row.isConnected) {
    pane.scrollTop += anchor.row.getBoundingClientRect().top - anchor.top;
  }
}

function observeTop(sentinel: Element, pane: Element, earlier: () => void) {
  const observer = new IntersectionObserver(
    ([entry]) => {
      if (entry?.isIntersecting && pane.clientHeight && sentinel.isConnected) {
        earlier();
      }
    },
    { root: pane, rootMargin: "320px 0px 0px" },
  );
  observer.observe(sentinel);
  return () => observer.disconnect();
}

function anchorAt(row: Element): Anchor {
  return { row, top: row.getBoundingClientRect().top };
}

function nearBottom(pane: Element) {
  return pane.scrollHeight - pane.clientHeight - pane.scrollTop < pane.clientHeight;
}

interface FindWindow {
  history: React.RefObject<HTMLDivElement | null>;
  sentinel: React.RefObject<HTMLDivElement | null>;
  tail: number;
  setOffset: (offset: number) => void;
}

/** Find mounts the whole transcript; closing it at the latest reply returns to the tail page. */
function useFindWindow(finding: boolean, { history, sentinel, tail, setOffset }: FindWindow) {
  const anchor = useRef<Anchor | null>(null);
  const wasFinding = useRef(finding);
  useAction((id) => {
    const row = sentinel.current?.nextElementSibling;
    if (id === "thread.find" && row) {
      anchor.current = anchorAt(row);
      setOffset(0);
    }
  });
  useLayoutEffect(() => {
    const closed = wasFinding.current && !finding;
    wasFinding.current = finding;
    const pane = history.current?.closest(".thread-scroll");
    const row = history.current?.lastElementChild;
    if (closed && pane && row && nearBottom(pane)) {
      anchor.current = anchorAt(row);
      setOffset(tail);
    }
  }, [finding, history, tail, setOffset]);
  return anchor;
}

function useEarlier(entries: (Item | Work)[], expanded: boolean, finding: boolean) {
  const sizes = useMemo(() => entries.map((entry) => size(entry, expanded)), [entries, expanded]);
  const history = useRef<HTMLDivElement>(null);
  const sentinel = useRef<HTMLDivElement>(null);
  const tail = pageStart(sizes, sizes.length);
  const [offset, setOffset] = useState(finding ? 0 : tail);
  const anchorRef = useFindWindow(finding, { history, sentinel, tail, setOffset });
  const start = Math.min(offset, tail);
  const first = entries[start]?.id;
  const earlier = pageStart(sizes, start);
  useLayoutEffect(() => {
    const pane = history.current?.closest(".thread-scroll");
    const top = sentinel.current;
    const row = top?.nextElementSibling;
    if (!pane) {
      return undefined;
    }
    restoreAnchor(pane, anchorRef.current);
    anchorRef.current = null;
    if (!top || !row) {
      return undefined;
    }
    return observeTop(top, pane, () => {
      anchorRef.current = anchorAt(row);
      setOffset((before) => Math.min(before, earlier));
    });
  }, [anchorRef, start, first, earlier]);
  const showPage: ShowPage = (edge) => {
    anchorRef.current = null;
    setOffset(edge === "latest" && !finding ? tail : 0);
  };
  return { history, sentinel, start, showPage };
}

export type ShowPage = (edge: "first" | "latest") => void;

interface HistoryProps {
  ref: React.Ref<ShowPage>;
  items: Item[];
  profile: string;
  expanded: boolean;
  finding: boolean;
  live: boolean;
}
function Transcript({ items, profile, expanded, finding, live, ref }: HistoryProps) {
  const entries = useMemo(() => collect(items), [items]);
  const { history, sentinel, start, showPage } = useEarlier(entries, expanded, finding);
  useImperativeHandle(ref, () => showPage);
  return (
    <div className="thread-history" ref={history}>
      {start > 0 && <div className="thread-sentinel" ref={sentinel} aria-hidden="true" />}
      {entries.slice(start).map((entry) =>
        entry.kind === "work" ? (
          <div key={entry.id}>
            <Fragment key={String(expanded)}>
              <Thoughts thoughts={entry.thoughts} expanded={expanded} />
              {entry.runs.map((run) => (
                <Run key={run[0]?.id} run={run} expanded={expanded} />
              ))}
            </Fragment>
          </div>
        ) : (
          <Message
            item={entry}
            key={entry.id}
            profile={profile}
            streaming={live && entry === entries.at(-1)}
          />
        ),
      )}
    </div>
  );
}

export const History = memo(Transcript);
