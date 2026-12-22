import {
  BoxRenderable,
  decodePasteBytes,
  InputRenderable,
  type RenderContext,
  type ScrollBoxRenderable,
  StyledText,
  type TextChunk,
  TextRenderable,
} from "@opentui/core";

import { cells, clipCells, clipStart } from "../native/cells.ts";
import { TONE, chunk } from "./theme.ts";

export type SearchMode = "find" | "history";

export function searchPane(ctx: RenderContext) {
  const bar = new BoxRenderable(ctx, {
    id: "search",
    height: 1,
    flexShrink: 0,
    flexDirection: "row",
    visible: false,
    backgroundColor: TONE.surface.color,
  });
  const label = new TextRenderable(ctx, { fg: TONE.accent.color, flexShrink: 0 });
  const input = new InputRenderable(ctx, {
    id: "query",
    flexGrow: 1,
    textColor: TONE.cream.color,
    cursorColor: TONE.accent.color,
    focusedBackgroundColor: TONE.surface.color,
  });
  const count = new TextRenderable(ctx, { fg: TONE.cyan.color, flexShrink: 0 });
  input.onPaste = (event) => {
    event.preventDefault();
    input.insertText(decodePasteBytes(event.bytes).replaceAll(/\r\n?|\n/gu, " "));
  };
  for (const part of [label, input, count]) {
    bar.add(part);
  }
  return { bar, label, input, count };
}

interface Match {
  index?: number;
  offset: number;
  length: number;
}

export interface Span {
  from: number;
  to: number;
}

function flattened(content: StyledText) {
  return content.chunks
    .map((part) => part.text)
    .join("")
    .replaceAll("\n", " ");
}

function matches(text: string, query: string, hits: Match[] = []) {
  if (!query) {
    return [];
  }
  const pattern = new RegExp(RegExp.escape(query), "giu");
  const last = hits.at(-1);
  if (last) {
    pattern.lastIndex = last.offset + last.length;
  }
  for (const match of text.matchAll(pattern)) {
    hits.push({ offset: match.index, length: match[0].length });
  }
  return hits;
}

function historyMatches(lines: string[], query: string) {
  const pattern = new RegExp(RegExp.escape(query), "iu");
  return lines.flatMap((line, index) => {
    const match = pattern.exec(line.replaceAll("\n", " "));
    return match ? [{ index, offset: match.index, length: match[0].length }] : [];
  });
}

function highlight(part: TextChunk, from: number, to: number) {
  if (from >= part.text.length || to <= 0) {
    return [part];
  }
  const start = Math.max(0, from);
  return [
    { ...part, text: part.text.slice(0, start) },
    { ...part, text: part.text.slice(start, to), bg: TONE.yellow.color, fg: TONE.night.color },
    { ...part, text: part.text.slice(to) },
  ].filter((c) => c.text);
}

function highlighted(content: StyledText, match: Match) {
  let { offset } = match;
  const chunks = content.chunks.flatMap((part) => {
    const from = offset;
    offset -= part.text.length;
    return highlight(part, from, from + match.length);
  });
  return new StyledText(chunks);
}

/** `line` cut to `room` cells around its highlighted match. */
export function matchChunks(line: string, match: Match, room: number) {
  const before = clipStart(line.slice(0, match.offset), Math.floor(room / 3));
  const rest = clipCells(line.slice(match.offset), room - cells(before));
  return [chunk(before), ...highlight(chunk(rest), 0, match.length)];
}

function preview(line: string, match: Match, width: number) {
  return new StyledText([TONE.accent.fg("› "), ...matchChunks(line, match, width - 2)]);
}

/** OpenTUI's lineStartCols counts line breaks as one cell and tabs as two. */
function columnAt(text: string, offset: number) {
  const prefix = text.slice(0, offset).replaceAll("\t", "  ");
  return Bun.stringWidth(prefix, { countAnsiEscapeCodes: true });
}

function center(log: TextRenderable, scroll: ScrollBoxRenderable, column: number) {
  const row = log.lineInfo.lineStartCols.findLastIndex((start) => start <= column);
  scroll.scrollTo(Math.max(0, row - Math.floor(scroll.height / 2)));
}

export class Search {
  private hits: Match[] = [];
  private at = -1;
  private query = "";
  private text = "";
  private content: StyledText;
  private centered: { column: number; width: number; height: number } | null = null;
  readonly mode: SearchMode;

  constructor(mode: SearchMode, content: StyledText, loaded: boolean) {
    this.mode = mode;
    this.content = content;
    if (mode === "find" && loaded) {
      this.text = flattened(content);
    }
  }

  update(query: string, lines: string[]) {
    this.centered = null;
    this.query = query;
    this.hits = this.mode === "history" ? historyMatches(lines, query) : matches(this.text, query);
    this.at = this.hits.length - 1;
  }

  refresh(content: StyledText, loaded: boolean) {
    this.content = content;
    const text = loaded ? flattened(content) : "";
    this.reindex(text);
    this.text = text;
    if (!this.hits.length) {
      this.at = loaded ? -1 : this.at;
      this.centered = null;
      return;
    }
    const last = this.hits.length - 1;
    this.at = this.at === -1 ? last : Math.min(this.at, last);
  }

  private reindex(text: string) {
    const prior = this.hits.at(-1);
    const prefix = prior ? this.text.slice(0, prior.offset + prior.length) : "";
    if (text.startsWith(prefix)) {
      this.hits = matches(text, this.query, this.hits);
      return;
    }
    const hit = this.hits[this.at];
    const count = this.hits.length;
    this.hits = matches(text, this.query);
    if (hit && text.endsWith(this.text.slice(hit.offset))) {
      const shifted = this.at + this.hits.length - count;
      if (this.hits[shifted]?.offset === hit.offset + text.length - this.text.length) {
        this.at = shifted;
      }
    }
  }

  step(delta: number) {
    this.centered = null;
    const count = this.hits.length;
    if (count) {
      this.at = (this.at + delta + count) % count;
    }
  }

  /**
   * Moves to the first match inside the message at `span` of the transcript's text. Where its formatting hides the
   * text, the message's first line stands for the match.
   */
  seek(span: Span) {
    let index = this.hits.findIndex((hit) => hit.offset >= span.from && hit.offset < span.to);
    if (index === -1) {
      index = this.hits.filter((hit) => hit.offset < span.from).length;
      this.hits.splice(index, 0, this.firstLine(span));
    }
    if (index !== this.at) {
      this.centered = null;
      this.at = index;
    }
  }

  private firstLine({ from, to }: Span): Match {
    const message = this.content.chunks
      .map((part) => part.text)
      .join("")
      .slice(from, to);
    const lead = message.length - message.trimStart().length;
    const [line = ""] = message.slice(lead).split("\n");
    return { offset: from + lead, length: line.trimEnd().length };
  }

  get counter() {
    const count = this.hits.length;
    return ` ${count ? count - this.at : 0}/${count} `;
  }

  get historyIndex() {
    return this.hits[this.at]?.index;
  }

  preview(lines: string[], width: number) {
    const hit = this.hits[this.at];
    const line = lines[this.historyIndex ?? -1];
    return hit && line ? preview(line, hit, width) : new StyledText([]);
  }

  draw(log: TextRenderable, scroll: ScrollBoxRenderable) {
    const hit = this.hits[this.at];
    const shown = hit ? highlighted(this.content, hit) : this.content;
    scroll.stickyScroll = !hit;
    log.content = shown;
    if (hit) {
      const column = columnAt(this.text, hit.offset);
      scroll.afterLayout(() => {
        const moved =
          this.centered?.column !== column ||
          this.centered.width !== log.width ||
          this.centered.height !== scroll.height;
        if (log.content === shown && moved) {
          center(log, scroll, column);
          this.centered = { column, width: log.width, height: scroll.height };
        }
      });
    }
  }

  close(log: TextRenderable, scroll: ScrollBoxRenderable) {
    if (this.mode === "find") {
      scroll.stickyScroll = true;
      log.content = this.content;
    }
  }
}
