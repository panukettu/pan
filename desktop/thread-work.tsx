import { Fragment, memo, useLayoutEffect, useMemo, useRef, useState } from "react";

import type { Item, TextItem, ToolAction, ToolItem } from "../src/client/client.ts";
import { stripTerminalEscapes } from "../src/shared/ansi.ts";
import { TOOL_MARK } from "../src/shared/format.ts";
import { clip } from "../src/shared/text.ts";
import { useAction } from "./actions.ts";
import { Icon } from "./icons.tsx";
import { Copy, Markdown } from "./thread-markdown.tsx";

interface Work {
  kind: "work";
  id: string;
  thoughts: TextItem[];
  runs: ToolItem[][];
}

const explore: [string, string] = ["exploring", "explored"];
const verbs: Record<ToolAction, [string, string]> = {
  read: explore,
  search: explore,
  edit: ["editing", "edited"],
  run: ["running", "ran"],
  web: ["browsing", "browsed"],
  delegate: ["delegating", "delegated"],
  other: ["calling", "called"],
};
const nouns: Record<ToolAction, string> = {
  read: "file",
  search: "search",
  edit: "file",
  run: "command",
  web: "page",
  delegate: "task",
  other: "tool",
};

function add(work: Work, item: ToolItem | TextItem) {
  if (item.kind !== "tool") {
    work.thoughts.push(item);
    return;
  }
  const run = work.runs.at(-1);
  const first = run?.[0];
  if (run && first && verbs[first.action] === verbs[item.action]) {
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

function target(action: ToolAction, value: string) {
  if (action === "read" || action === "edit") {
    return value.split("/").at(-1) || value;
  }
  return action === "run" ? value.replace(/^cd \S+ *(?:&&|;) */u, "") : value;
}

function tally(run: ToolItem[]) {
  const seen = new Map<string, number>();
  for (const tool of run) {
    const names = tool.targets.length ? tool.targets : [tool.summary || tool.name];
    for (const name of names) {
      const value = clip(target(tool.action, name), 36);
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
      const suffix = action === "search" ? "es" : "s";
      return `${n} ${nouns[action]}${n === 1 ? "" : suffix}`;
    })
    .join(", ");
}

interface CallProps {
  item: ToolItem;
}
export function Call({ item }: CallProps) {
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

function Failure({ item }: CallProps) {
  const lines = stripTerminalEscapes(item.output).trimEnd().split("\n");
  const shown =
    lines.length > 7
      ? [...lines.slice(0, 3), `… ${lines.length - 6} more lines`, ...lines.slice(-3)]
      : lines;
  return (
    <pre className="thread-failure failed" data-find>
      {[`${item.name} ${item.summary}`, ...shown].map((line) => clip(line, 140)).join("\n")}
    </pre>
  );
}

function status(run: ToolItem[]) {
  if (run.some((tool) => tool.status === "running")) {
    return "running";
  }
  return run.some((tool) => tool.status === "failed") ? "failed" : "done";
}

interface RunProps {
  run: ToolItem[];
  expanded: boolean;
}
function Run({ run, expanded }: RunProps) {
  const [open, setOpen] = useState(expanded);
  const state = status(run);
  const verb = verbs[run[0]?.action ?? "other"][state === "running" ? 0 : 1];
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

interface ThoughtsProps {
  thoughts: TextItem[];
  expanded: boolean;
}
function Thoughts({ thoughts, expanded }: ThoughtsProps) {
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
          {!open && clip(latest.text.replaceAll(/\*\*|`/gu, ""), 160)}
        </span>
        <Icon name="down" size={14} />
      </button>
      {open && thoughts.map((item) => <Markdown key={item.id} text={item.text} />)}
    </div>
  );
}

const clock = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" });
const fullTime = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "medium" });

export function Timestamp({ at }: Pick<Item, "at">) {
  if (!at) {
    return <time />;
  }
  return (
    <time dateTime={new Date(at).toISOString()} title={fullTime.format(at)}>
      {clock.format(at)}
    </time>
  );
}

interface MessageProps {
  item: Item;
  profile: string;
}
function Entry({ item, profile }: MessageProps) {
  if (item.kind === "notice") {
    return (
      <p data-find className={item.level}>
        {item.text}
      </p>
    );
  }
  if (item.kind === "user") {
    return (
      <article className="user">
        <Markdown text={item.text} />
        <Copy label="copy message" text={item.text} />
        <Timestamp at={item.at} />
      </article>
    );
  }
  if (item.kind === "assistant") {
    return (
      <article>
        <div className="thread-author">
          <b>{profile}</b>
          <Copy label="copy reply" text={item.text} />
          <Timestamp at={item.at} />
        </div>
        <Markdown text={item.text} />
      </article>
    );
  }
  return null;
}
const Message = memo(Entry);

const PAGE = 32;

interface Anchor {
  row: Element;
  top: number;
}

function restoreAnchor(pane: Element, anchor: Anchor | null) {
  if (anchor?.row.isConnected) {
    pane.scrollTop += anchor.row.getBoundingClientRect().top - anchor.top;
  }
}

function observeTop(row: Element, pane: Element, earlier: () => void) {
  const observer = new IntersectionObserver(
    ([entry]) => {
      if (entry?.isIntersecting && pane.clientHeight && row.isConnected) {
        earlier();
      }
    },
    { root: pane, rootMargin: "320px 0px 0px" },
  );
  observer.observe(row);
  return () => observer.disconnect();
}

function useEarlier(entries: (Item | Work)[]) {
  const count = entries.length;
  const history = useRef<HTMLDivElement>(null);
  const anchor = useRef<Anchor | null>(null);
  const [offset, setOffset] = useState(() => Math.max(0, count - PAGE));
  const start = Math.min(offset, Math.max(0, count - PAGE));
  const first = entries[start]?.id;
  useAction((id) => {
    const row = history.current?.firstElementChild;
    if (id === "thread.find" && start && row) {
      anchor.current = { row, top: row.getBoundingClientRect().top };
      setOffset(0);
    }
  });
  useLayoutEffect(() => {
    const row = history.current?.firstElementChild;
    const pane = row?.closest(".thread-scroll");
    if (!row || !pane) {
      return undefined;
    }
    restoreAnchor(pane, anchor.current);
    anchor.current = null;
    if (!start) {
      return undefined;
    }
    return observeTop(row, pane, () => {
      anchor.current = { row, top: row.getBoundingClientRect().top };
      setOffset((before) => Math.min(before, Math.max(0, start - PAGE)));
    });
  }, [start, first]);
  return { history, start };
}

interface HistoryProps {
  items: Item[];
  profile: string;
  expanded: boolean;
}
function Transcript({ items, profile, expanded }: HistoryProps) {
  const entries = useMemo(() => collect(items), [items]);
  const { history, start } = useEarlier(entries);
  return (
    <div className="thread-history" ref={history}>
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
          <Message item={entry} key={entry.id} profile={profile} />
        ),
      )}
    </div>
  );
}

export const History = memo(Transcript);
