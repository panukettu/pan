import type { CodeViewLineSelection, FileDiffMetadata } from "@pierre/diffs";
import { useContext, useMemo, useSyncExternalStore } from "react";

import { parseJson, wire } from "../src/shared/wire.ts";
import type { LineAnchor, Review } from "../src/types.ts";
import type { ReviewDraft, ReviewEntry } from "./composer-types.ts";
import type { ReviewTarget, Workspace } from "./desk.ts";
import { focusWhenVisible } from "./focus.ts";
import { PullContext, TouchContext } from "./pull-session.ts";
import { SinceContext } from "./pull-since.ts";
import { code } from "./review-data.ts";

export function lineLabel({ side, startLine, line }: LineAnchor) {
  const range = startLine === line ? String(line) : `${startLine}-${line}`;
  return `${side} ${range}`;
}
export function position(anchor: LineAnchor) {
  return `${anchor.path} · ${lineLabel(anchor)}`;
}

export function selection(value: CodeViewLineSelection | null): LineAnchor | null {
  if (!value) {
    return null;
  }
  const {
    id,
    range: { start, end, side, endSide },
  } = value;
  if (!side || (endSide && side !== endSide)) {
    return null;
  }
  return {
    path: id,
    side: side === "deletions" ? "old" : "new",
    startLine: Math.min(start, end),
    line: Math.max(start, end),
  };
}

export function codeFence(text: string) {
  const ticks = text.match(/`+/gu) ?? [];
  let length = 3;
  for (const run of ticks) {
    length = Math.max(length, run.length + 1);
  }
  return "`".repeat(length);
}
function message(draft: ReviewDraft) {
  const fence = codeFence(draft.quote);
  return [position(draft), fence, draft.quote, fence, "", draft.text].join("\n");
}

function read(key: string) {
  const data = parseJson(localStorage.getItem(key) ?? "[]");
  return Array.isArray(data) ? wire<ReviewDraft[]>(data) : [];
}

class ReviewDrafts {
  private drafts: ReviewDraft[] = [];
  private readonly pending = new Map<string, string>();
  private focusId?: string;
  private timer?: ReturnType<typeof setTimeout>;
  private notify?: () => void;

  private readonly desk: Workspace;
  private readonly key: string;
  private readonly touch?: () => void;
  constructor(desk: Workspace, key: string, touch?: () => void) {
    this.desk = desk;
    this.key = key;
    this.touch = touch;
  }

  snapshot = () => this.drafts;
  subscribe = (notify: () => void) => {
    this.drafts = read(this.key);
    this.notify = notify;
    notify();
    globalThis.addEventListener("pagehide", this.flush);
    globalThis.addEventListener("blur", this.flush);
    document.addEventListener("visibilitychange", this.flush);
    return () => {
      this.flush();
      globalThis.removeEventListener("pagehide", this.flush);
      globalThis.removeEventListener("blur", this.flush);
      document.removeEventListener("visibilitychange", this.flush);
      this.notify = undefined;
    };
  };

  input = (draft: ReviewDraft) => this.pending.get(draft.id) ?? draft.input ?? "";
  type = (id: string, value: string) => {
    this.pending.set(id, value);
    clearTimeout(this.timer);
    this.timer = setTimeout(this.flush, 200);
  };
  flush = () => {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.persist();
    }
  };
  private write(drafts: ReviewDraft[]) {
    if (!drafts.length) {
      localStorage.removeItem(this.key);
      return;
    }
    const saved = drafts.map((d) => (d.input === undefined ? d : { ...d, input: this.input(d) }));
    localStorage.setItem(this.key, JSON.stringify(saved));
  }

  private persist() {
    try {
      this.write(this.drafts);
    } catch (error) {
      this.desk.report(error);
    }
  }

  focusOnMount = (control: HTMLElement | null) => {
    if (!control || this.focusId !== control.id) {
      return undefined;
    }
    this.focusId = undefined;
    return focusWhenVisible(control);
  };
  private update(drafts: ReviewDraft[], focus: string) {
    this.touch?.();
    this.focusId = focus;
    this.drafts = drafts;
    this.persist();
    this.notify?.();
  }
  change = (draft: ReviewDraft) => {
    this.pending.delete(draft.id);
    this.update(
      this.drafts.map((d) => (d.id === draft.id ? draft : d)),
      draft.id,
    );
  };
  clear = (ids: Set<string>) => {
    this.touch?.();
    const remaining = this.drafts.filter((d) => !ids.has(d.id));
    this.write(remaining);
    this.drafts = remaining;
    for (const id of ids) {
      this.pending.delete(id);
    }
    this.notify?.();
  };
  remove = (id: string) => {
    try {
      this.clear(new Set([id]));
    } catch (error) {
      this.desk.report(error);
    }
  };
  add = (anchor: LineAnchor, quote: string) => {
    const draft = { ...anchor, quote, text: "", input: "", id: crypto.randomUUID() };
    this.update([...this.drafts, draft], draft.id);
    return draft;
  };
}

function groupNotes(notes: ReviewEntry[], diffs: Map<string, FileDiffMetadata>, exact: boolean) {
  const current: ReviewEntry[] = [];
  const listed: ReviewEntry[] = [];
  for (const note of notes) {
    const quote = code(diffs.get(note.path), note);
    if (quote !== undefined && (!("quote" in note) || note.quote === quote)) {
      current.push(note);
    } else {
      listed.push(note);
    }
  }
  const outdated = new Set(
    listed
      .filter((note) => exact && diffs.has(note.path) && "quote" in note)
      .map((note) => note.id),
  );
  return { current, listed, outdated };
}

function comparisonPaths(review?: Review) {
  const paths = new Set(review?.mixed);
  for (const file of review?.files ?? []) {
    paths.add(file.path);
  }
  return paths;
}
function useThreads(files: string[], review?: Review) {
  const context = useContext(PullContext);
  const since = Boolean(useContext(SinceContext));
  const all = context?.moved ? undefined : context?.discussion?.threads;
  const threads = useMemo(() => {
    if (since) {
      const shown = comparisonPaths(review);
      return all?.filter((t) => shown.has(t.path) && t.anchor?.side === "new" && !t.outdated);
    }
    return files.length ? all?.filter((t) => files.includes(t.path)) : all;
  }, [files, all, since, review]);
  const inline = useMemo(
    () =>
      threads?.flatMap((thread) =>
        thread.anchor && !thread.outdated
          ? [{ ...thread.anchor, id: `thread-${thread.id}`, thread }]
          : [],
      ) ?? [],
    [threads],
  );
  const detached = threads?.filter((t) => t.outdated || !t.anchor);
  return { inline, detached };
}
export function useComments(
  desk: Workspace,
  key: string,
  target: ReviewTarget,
  diffs: Map<string, FileDiffMetadata>,
  exact: boolean,
  review?: Review,
) {
  const touch = useContext(TouchContext);
  const store = useMemo(() => new ReviewDrafts(desk, key, touch), [desk, key, touch]);
  const drafts = useSyncExternalStore(store.subscribe, store.snapshot);
  const { inline, detached } = useThreads(target.files, review);
  const all = useMemo(
    () => [
      ...target.notes.map((note, index) => ({ ...note, id: `agent-${index}` })),
      ...drafts,
      ...inline,
    ],
    [target, drafts, inline],
  );
  const groups = useMemo(() => groupNotes(all, diffs, exact), [all, diffs, exact]);
  const paths = new Set(target.files);
  const included = drafts.filter((d) => !paths.size || paths.has(d.path));
  return {
    ...groups,
    detached,
    ready: included.length > 0 && included.every((d) => d.input === undefined),
    compose: () => included.map(message).join("\n\n"),
    store,
    add: store.add,
    clear: () => store.clear(new Set(included.map((d) => d.id))),
  };
}
