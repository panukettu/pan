import {
  parseDiffFromFile,
  type CodeView as DiffView,
  type CodeViewDiffItem,
  type CodeViewLineSelection,
} from "@pierre/diffs";
import {
  CodeView,
  WorkerPoolContextProvider,
  type CodeViewHandle,
  type CodeViewAnnotationArgs,
  type CodeViewReactOptions,
} from "@pierre/diffs/react";
import {
  useRef,
  useEffect,
  useMemo,
  useState,
  useCallback,
  type PropsWithChildren,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";

import type { ReviewFile } from "../src/types.ts";
import type { ReviewEntry } from "./composer-types.ts";
import { Icon } from "./icons.tsx";
import { FileActions } from "./pull-file.tsx";
import { Note } from "./review-comments.tsx";
import { direction, fileLabel, sideOf, type useReview } from "./review-data.ts";
import type { useComments } from "./review-notes.ts";
import { modified } from "./sidebar-ops.ts";

const poolOptions = {
  poolSize: 2,
  mainThreadMaxCharacters: 0,
  workerFactory: () => new Worker(new URL("review-worker.js", location.href)),
};
const highlighterOptions = { preferredHighlighter: "shiki-js", lineDiffType: "none" } as const;
const unsafeCSS = `
 :host,pre,[data-diffs-header]{
  --diffs-bg:var(--base)!important;
  --diffs-dark:var(--ink)!important;
  --diffs-light:var(--ink)!important;
  --diffs-fg:var(--ink)!important;
 }
 pre {
   background:var(--base)!important;
   color:var(--ink)!important;
   font-weight:var(--diffs-font-weight, inherit);
 }
 [data-gutter] {
   -webkit-user-select:none;
   user-select:none;
 }
 [data-column-number]:is(:hover,[data-hovered],:focus-visible) {
   position:relative;
   cursor:pointer;
 }
 [data-column-number]:is(:hover,[data-hovered],:focus-visible)::after {
   content:"+";
   position:absolute;
   inset:2px auto auto 1px;
   background:var(--mint);
   color:var(--base);
   width:13px;
   border-radius:4px;
   text-align:center;
   font:bold 14px/16px var(--font);
   pointer-events:none;
 }
`;

export function Counts({
  additions,
  deletions,
  binary,
}: Pick<ReviewFile, "additions" | "deletions"> & Partial<Pick<ReviewFile, "binary">>) {
  if (binary) {
    return null;
  }
  return (
    <span className="review-counts">
      <span>+{additions}</span>
      <span>−{deletions}</span>
    </span>
  );
}

type Change = ReturnType<typeof useReview>["changes"][number];
interface HeadingProps {
  change: Change;
  collapsed: boolean;
  toggle: () => void;
}

function FilePath(file: Change["file"]) {
  return (
    <span className="review-path">
      <span dir="ltr">
        {file.oldPath && (
          <>
            <bdi>{file.oldPath}</bdi> →{" "}
          </>
        )}
        <bdi>{file.path}</bdi>
      </span>
    </span>
  );
}
function Heading({ change, collapsed, toggle }: HeadingProps) {
  const { file, label, diff } = change;
  const name = fileLabel(file);
  const expandable = Boolean(diff?.hunks.length);
  return (
    <button
      type="button"
      className="review-heading"
      title={name}
      onClick={toggle}
      disabled={!expandable}
      aria-expanded={expandable ? !collapsed : undefined}
    >
      <Icon name={expandable ? "down" : "file"} size={15} />
      <FilePath {...file} />
      {(direction.test(name) || ("warning" in change && change.warning)) && (
        <strong className="review-bidi" title="bidirectional control characters">
          <Icon name="warning" size={13} /> bidirectional controls
        </strong>
      )}
      {label && (
        <span className="review-label" title={label}>
          {label}
        </span>
      )}
      <Counts {...file} />
    </button>
  );
}

interface DiffProps {
  changes: Change[];
  comments: ReturnType<typeof useComments>;
  viewer: RefObject<CodeViewHandle<string, undefined> | null>;
  collapsed: Set<string>;
  toggle: (path: string) => void;
  split: boolean;
  wrap: boolean;
  select: (value: CodeViewLineSelection | null) => void;
  scroll: (top: number, view: DiffView<string>) => void;
}

interface CachedItem {
  item: CodeViewDiffItem<string>;
  notes: ReviewEntry[];
}

function sameNotes(a: ReviewEntry[], b: ReviewEntry[]) {
  return a.length === b.length && a.every((note, index) => note === b[index]);
}

function fileDiff(change: Change, previous?: CodeViewDiffItem<string>) {
  const empty = { name: change.file.path, contents: "", lang: "text" };
  return change.diff ?? previous?.fileDiff ?? parseDiffFromFile(empty, empty);
}

class ItemCache {
  private readonly files = new WeakMap<Change, CachedItem>();
  get(change: Change, collapsed: boolean, notes: ReviewEntry[]) {
    const cached = this.files.get(change);
    if (cached && cached.item.collapsed === collapsed && sameNotes(cached.notes, notes)) {
      return cached.item;
    }
    const previous = cached?.item;
    const id = change.file.path;
    const item: CodeViewDiffItem<string> = {
      id,
      type: "diff",
      collapsed,
      fileDiff: fileDiff(change, previous),
      version: (previous?.version ?? 0) + 1,
      annotations: notes.map((note) => ({
        side: sideOf(note),
        lineNumber: note.line,
        metadata: note.id,
      })),
    };
    this.files.set(change, { item, notes });
    return item;
  }
}

function useItems({ changes, collapsed, comments }: DiffProps) {
  const cache = useMemo(() => new ItemCache(), []);
  const { current } = comments;
  return useMemo(() => {
    const grouped = Map.groupBy(current, (note) => note.path);
    return changes.map((change) =>
      cache.get(change, collapsed.has(change.file.path), grouped.get(change.file.path) ?? []),
    );
  }, [changes, collapsed, current, cache]);
}

export function ReviewWorkers({ children }: PropsWithChildren) {
  const [started, setStarted] = useState(false);
  if (!started && children) {
    setStarted(true);
  }
  if (!started) {
    return null;
  }
  return (
    <WorkerPoolContextProvider poolOptions={poolOptions} highlighterOptions={highlighterOptions}>
      {children}
    </WorkerPoolContextProvider>
  );
}

function moveGutter(line: HTMLElement, step: number) {
  const lines = [
    ...(line.parentElement?.querySelectorAll<HTMLElement>("[data-column-number]") ?? []),
  ];
  const next = lines[lines.indexOf(line) + step];
  if (next) {
    if (next.tabIndex !== 0) {
      next.tabIndex = -1;
    }
    next.focus();
  }
}

function selectGutter(line: HTMLElement, viewer: DiffProps["viewer"]) {
  const id = line.parentElement?.dataset["path"];
  if (!id) {
    return;
  }
  const number = Number(line.dataset["columnNumber"]);
  const old = line.matches('[data-line-type="change-deletion"], [data-deletions] *');
  const side = old ? "deletions" : "additions";
  flushSync(() =>
    viewer.current?.setSelectedLines({ id, range: { start: number, end: number, side } }),
  );
  document.querySelector<HTMLButtonElement>(".review-add")?.focus();
}

function gutterLine(event: KeyboardEvent) {
  if (event.defaultPrevented || modified(event)) {
    return undefined;
  }
  const [line] = event.composedPath();
  return line instanceof HTMLElement && line.matches("[data-column-number]") ? line : undefined;
}

function gutterKey(event: KeyboardEvent, viewer: DiffProps["viewer"]) {
  const line = gutterLine(event);
  if (!line) {
    return;
  }
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    selectGutter(line, viewer);
  } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    moveGutter(line, event.key === "ArrowDown" ? 1 : -1);
  }
}

function useGutterKeys(viewer: DiffProps["viewer"]) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = ref.current;
    const press = (event: KeyboardEvent) => gutterKey(event, viewer);
    node?.addEventListener("keydown", press);
    return () => node?.removeEventListener("keydown", press);
  }, [viewer]);
  return ref;
}

function enableGutters(node: HTMLElement, id: string) {
  for (const gutter of node.shadowRoot?.querySelectorAll<HTMLElement>("[data-gutter]") ?? []) {
    const first = gutter.querySelector<HTMLElement>("[data-column-number]");
    if (first) {
      first.tabIndex = 0;
      gutter.title = "select lines to comment";
      gutter.dataset["path"] = id;
    }
  }
}

function options(
  split: boolean,
  wrap: boolean,
  lineHeight?: number,
): CodeViewReactOptions<string, undefined> {
  return {
    itemMetrics: { lineHeight },
    themeType: "dark",
    diffStyle: split ? "split" : "unified",
    overflow: wrap ? "wrap" : "scroll",
    enableLineSelection: true,
    lineHoverHighlight: "number",
    onPostRender(node, _instance, phase, context) {
      if (phase !== "unmount") {
        enableGutters(node, context.item.id);
      }
    },
    pointerEventsOnScroll: true,
    tokenizeMaxLength: 5000,
    lineDiffType: "none",
    unsafeCSS,
    searchOptions: { disableShortcuts: true },
  };
}

function useRenderers({ changes, comments, collapsed, toggle }: DiffProps) {
  const byId = useMemo(() => new Map(changes.map((c) => [c.file.path, c])), [changes]);
  const { current, store } = comments;
  const notes = useMemo(() => new Map(current.map((n) => [n.id, n])), [current]);
  const header = useCallback(
    ({ id }: Pick<CodeViewDiffItem<string>, "id">) => {
      const change = byId.get(id);
      return (
        change && (
          <div className="review-file">
            <Heading change={change} collapsed={collapsed.has(id)} toggle={() => toggle(id)} />
            <FileActions path={id} />
          </div>
        )
      );
    },
    [byId, collapsed, toggle],
  );
  const annotation = useCallback(
    (...args: CodeViewAnnotationArgs<string>) => {
      const [{ metadata }] = args;
      const note = notes.get(metadata);
      return note && <Note key={metadata} note={note} store={store} />;
    },
    [notes, store],
  );
  return { header, annotation };
}

export function ReviewDiff(props: DiffProps) {
  const { viewer, split, wrap, select, scroll } = props;
  const items = useItems(props);
  const [lineHeight, setLineHeight] = useState<number>();
  const measure = useCallback((line: HTMLSpanElement | null) => {
    if (!line) {
      return undefined;
    }
    const observer = new ResizeObserver(([entry]) => {
      if (entry?.contentRect.height) {
        setLineHeight(entry.contentRect.height);
      }
    });
    observer.observe(line);
    return () => observer.disconnect();
  }, []);
  const settings = useMemo(() => options(split, wrap, lineHeight), [split, wrap, lineHeight]);
  const { header, annotation } = useRenderers(props);
  return (
    <>
      <span ref={measure} className="review-line-height" aria-hidden="true" />
      <CodeView<string>
        ref={viewer}
        containerRef={useGutterKeys(viewer)}
        className="review-code"
        options={settings}
        items={items}
        onSelectedLinesChange={select}
        onScroll={scroll}
        renderCustomHeader={header}
        renderAnnotation={annotation}
      />
    </>
  );
}
