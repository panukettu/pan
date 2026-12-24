import { useLayoutEffect, useRef, useState } from "react";

import { Icon } from "./icons.tsx";

interface TextCursor {
  node: Node | null;
  start: number;
  walker: TreeWalker;
}

function seek(cursor: TextCursor, offset: number) {
  while (cursor.node) {
    const end = cursor.start + (cursor.node.textContent?.length ?? 0);
    if (offset < end) {
      return cursor.node;
    }
    cursor.start = end;
    cursor.node = cursor.walker.nextNode();
  }
  return null;
}

function ranges(element: Element, pattern: RegExp) {
  const text = (element.textContent ?? "").replaceAll("\n", " ");
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  const cursor: TextCursor = { node: walker.nextNode(), start: 0, walker };
  return Array.from(text.matchAll(pattern), (match) => rangeAt(cursor, match));
}

function rangeAt(cursor: TextCursor, match: RegExpExecArray) {
  const range = new Range();
  const start = seek(cursor, match.index);
  if (start) {
    range.setStart(start, match.index - cursor.start);
  }
  const after = match.index + match[0].length;
  const end = seek(cursor, after - 1);
  if (end) {
    range.setEnd(end, after - cursor.start);
  }
  return range;
}

function matches(root: Element, query: string) {
  if (!query) {
    return [];
  }
  const pattern = new RegExp(RegExp.escape(query), "giu");
  return [...root.querySelectorAll("[data-find]")].flatMap((element) => ranges(element, pattern));
}

function center(range: Range) {
  const node = range.startContainer.parentElement;
  const pane = node?.closest(".scroll");
  if (!pane) {
    return;
  }
  const bounds = range.getBoundingClientRect();
  const top = pane.getBoundingClientRect().top + pane.clientHeight / 2;
  pane.scrollTop += bounds.top + bounds.height / 2 - top;
  const scroller = node?.closest("pre,.trim,.thread-table");
  if (scroller && scroller.clientWidth < scroller.scrollWidth) {
    scroller.scrollLeft +=
      bounds.left - scroller.getBoundingClientRect().left - scroller.clientWidth / 2;
  }
}

interface FindProps {
  onClose: () => void;
  /** a search hit to open at: its matched text, and the id of its message */
  query: string;
  row: string | null;
}

function messageOf(root: Element, row: string | null) {
  return row ? root.querySelector(`[data-item="${CSS.escape(row)}"]`) : null;
}

/**
 * The matches with the message a search hit came from among them: where its formatting hides the text, its first
 * block stands for the match.
 */
function withMessage(root: Element, hits: Range[], row: string | null) {
  const message = messageOf(root, row);
  const block = message?.querySelector("[data-find]");
  if (!message || !block || hits.some((hit) => message.contains(hit.startContainer))) {
    return hits;
  }
  const whole = new Range();
  whole.selectNodeContents(block);
  const before = hits.filter((hit) => hit.compareBoundaryPoints(Range.START_TO_START, whole) < 0);
  return hits.toSpliced(before.length, 0, whole);
}

/** The first match inside the message a search hit came from, else the latest. */
function startIndex(root: Element, hits: Range[], row: string | null) {
  const message = messageOf(root, row);
  const at = message ? hits.findIndex((hit) => message.contains(hit.startContainer)) : -1;
  return at === -1 ? hits.length - 1 : at;
}

function highlightAll(hits: Range[]) {
  const highlight = new Highlight();
  for (const hit of hits) {
    highlight.add(hit);
  }
  CSS.highlights.set("thread-matches", highlight);
}

interface Found {
  query: string;
  hits: Range[];
}

const REFRESH_MS = 250;

/** Refreshes for changed output at most every REFRESH_MS, the last change included. */
function observe(root: Element, refresh: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let next = 0;
  const observer = new MutationObserver(() => {
    timer ??= setTimeout(() => {
      timer = undefined;
      next = performance.now() + REFRESH_MS;
      refresh();
    }, next - performance.now());
  });
  observer.observe(root, { childList: true, subtree: true, characterData: true });
  return () => {
    observer.disconnect();
    clearTimeout(timer);
  };
}

function useMatches(
  input: React.RefObject<HTMLInputElement | null>,
  query: string,
  row: string | null,
) {
  useLayoutEffect(() => input.current?.focus(), [input]);
  const [found, setFound] = useState<Found>({ query, hits: [] });
  const [index, setIndex] = useState(-1);
  useLayoutEffect(() => {
    const root = input.current?.closest(".thread")?.querySelector(".thread-history");
    if (!root) {
      return undefined;
    }
    const refresh = (reset: boolean) => {
      const hits = withMessage(root, matches(root, query), row);
      setFound({ query, hits });
      const start = reset ? startIndex(root, hits, row) : hits.length - 1;
      setIndex((previous) =>
        reset || previous === -1 ? start : Math.min(previous, hits.length - 1),
      );
      highlightAll(hits);
    };
    refresh(true);
    const stop = observe(root, () => refresh(false));
    return () => {
      stop();
      CSS.highlights.delete("thread-matches");
    };
  }, [input, query, row]);
  return { found, index, setIndex };
}

function direction({ key, shiftKey }: React.KeyboardEvent) {
  if (key === "Enter") {
    return shiftKey ? 1 : -1;
  }
  if (key === "ArrowUp") {
    return -1;
  }
  return key === "ArrowDown" ? 1 : 0;
}

function useHighlight({ query, hits }: Found, index: number) {
  const hit = hits[index];
  const target = `${index}:${query}`;
  const centered = useRef("");
  useLayoutEffect(() => {
    if (!hit) {
      return undefined;
    }
    CSS.highlights.set("thread-current", new Highlight(hit));
    if (centered.current !== target) {
      centered.current = target;
      center(hit);
    }
    return () => {
      CSS.highlights.delete("thread-current");
    };
  }, [hit, target]);
}

function useFind(hit: Pick<FindProps, "query" | "row">) {
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState(hit.query);
  const { found, index, setIndex } = useMatches(input, query, query === hit.query ? hit.row : null);
  const count = found.hits.length;

  useHighlight(found, index);
  const step = (delta: number) => setIndex((index + delta + count) % count);
  const change = (event: React.ChangeEvent<HTMLInputElement>) => {
    setQuery(event.target.value);
  };
  const keydown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    const delta = direction(event);
    if (delta && count) {
      event.preventDefault();
      step(delta);
    }
  };
  return { input, query, change, keydown, count, index, step };
}

export function Find({ onClose, ...hit }: FindProps) {
  const { input, query, change, keydown, count, index, step } = useFind(hit);
  return (
    <div className="thread-tools thread-find">
      <Icon name="search" size={16} />
      <input
        type="search"
        ref={input}
        aria-label="find in transcript"
        value={query}
        onChange={change}
        onKeyDown={keydown}
      />
      <output>
        {count ? count - index : 0}/{count}
      </output>
      <button type="button" aria-label="older match" disabled={!count} onClick={() => step(-1)}>
        ↑
      </button>
      <button type="button" aria-label="newer match" disabled={!count} onClick={() => step(1)}>
        ↓
      </button>
      <button type="button" aria-label="close find" onClick={onClose}>
        <Icon name="close" />
      </button>
    </div>
  );
}
