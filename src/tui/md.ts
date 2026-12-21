import type { TextChunk } from "@opentui/core";

import { cells, wrapCells, wrapWords } from "../native/cells.ts";
import { CODE_GUTTER, markdownLines, markdownSource } from "../shared/markdown.ts";
import type { CodeBlock, MdBlock, Segment, SessionInfo } from "../types.ts";
import { chrome } from "./copy.ts";
import { inlineChunks, sourceChunks } from "./session-links.ts";
import { chunk, expandOversizeLinks, segmentChunk } from "./theme.ts";

export const TAB = "    ";

export interface WrappedRow {
  chunks: TextChunk[];
  /** Glue restored between this row and the next when it soft-wrapped. */
  wrap?: string;
}

function sliceChunks(parts: TextChunk[], start: number, end: number) {
  let at = 0;
  return parts.flatMap((part) => {
    const from = start - at;
    const to = end - at;
    at += part.text.length;
    return from < part.text.length && to > 0
      ? [{ ...part, text: part.text.slice(Math.max(0, from), to) }]
      : [];
  });
}

/** Match before word wrapping so a long id stays clickable on both sides of the break. */
export function userWrappedRows(
  text: string,
  width: number,
  sessions: readonly SessionInfo[],
): WrappedRow[] {
  return markdownSource(text).flatMap(({ line, fenced }) => {
    const source = line.replaceAll("\t", TAB);
    const parts = fenced ? [chunk(source)] : sourceChunks(source, sessions);
    let at = 0;
    const spans = wrapWords(source, width).map((row) => {
      const start = source.indexOf(row, at);
      at = start + row.length;
      return { start, end: at };
    });
    return spans.map(({ start, end }, i) => {
      const next = spans[i + 1];
      const chunks = sliceChunks(parts, start, end);
      return next ? { chunks, wrap: source.slice(end, next.start) } : { chunks };
    });
  });
}

interface CodeCursor {
  parts: TextChunk[];
  index: number;
  offset: number;
}

function takeChunks(cursor: CodeCursor, length: number) {
  const row: TextChunk[] = [];
  let remaining = length;
  for (
    let part = cursor.parts[cursor.index];
    part && remaining > 0;
    part = cursor.parts[cursor.index]
  ) {
    const text = part.text.slice(cursor.offset, cursor.offset + remaining);
    row.push({ ...part, text });
    remaining -= text.length;
    cursor.offset += text.length;
    if (cursor.offset === part.text.length) {
      cursor.index += 1;
      cursor.offset = 0;
    }
  }
  return row;
}

/** Wrap the full line by grapheme, then cut the colored chunks at those boundaries. */
function codeWrappedRows(block: CodeBlock, width: number): WrappedRow[] {
  return markdownLines([block], width).flatMap((line) => {
    const [gutter, ...body] = line;
    if (gutter?.text !== CODE_GUTTER) {
      return wrapChunks(line, line.map(segmentChunk), width);
    }
    const lead = chrome(segmentChunk(gutter));
    const parts = body.map((s) => segmentChunk({ ...s, text: s.text.replaceAll("\t", TAB) }));
    const source = parts.map((part) => part.text).join("");
    const available = width - cells(CODE_GUTTER);
    if (cells(source) <= available) {
      return [{ chunks: [lead, ...parts] }];
    }
    const cursor = { parts, index: 0, offset: 0 };
    const rows = wrapCells(source, available);
    return rows.map((row, i) => ({
      chunks: [lead, ...takeChunks(cursor, row.length)],
      ...(i < rows.length - 1 ? { wrap: "" } : {}),
    }));
  });
}

function lineParts(block: MdBlock, line: Segment[], sessions: readonly SessionInfo[]) {
  const parts = line.flatMap((s) => inlineChunks(s, sessions));
  if (block.kind === "quote" && parts[0]) {
    parts[0] = chrome(parts[0]);
  }
  return parts;
}

/** Markdown as wrapped rows that fit `width`, marking soft wraps and gutters for clean copy. */
export function markdownWrappedRows(
  blocks: MdBlock[],
  width: number,
  sessions: readonly SessionInfo[],
): WrappedRow[] {
  return blocks.flatMap((block) => {
    if (block.kind === "code") {
      return codeWrappedRows(block, width);
    }
    return markdownLines([block], width)
      .map(expandOversizeLinks)
      .flatMap((line) => wrapChunks(line, lineParts(block, line, sessions), width));
  });
}

/** Markdown as rows of chunks that fit `width`; other lines than code break at spaces. */
export function markdownRows(blocks: MdBlock[], width: number, sessions: readonly SessionInfo[]) {
  return markdownWrappedRows(blocks, width, sessions).map((row) => row.chunks);
}

/** A line's chunks cut where its words wrap, so a link cut in two stays one on both rows; row-ending spaces go. */
function wrapChunks(line: Segment[], parts: TextChunk[], width: number): WrappedRow[] {
  let at = 0;
  const wrapped = wrapLine(line, width);
  return wrapped.map((row, i) => {
    const text = row.map((s) => s.text).join("");
    const trimmed = text.trimEnd();
    const start = at;
    at += text.length;
    const chunks = sliceChunks(parts, start, start + trimmed.length);
    return i < wrapped.length - 1 ? { chunks, wrap: text.slice(trimmed.length) } : { chunks };
  });
}

/** A line's words, each with the spaces around it, cut where one is wider than `width`. */
function words(line: Segment[], width: number): Segment[] {
  return line.flatMap((s) =>
    (s.text.match(/ *\S+ *| +/gu) ?? []).flatMap((word) =>
      wrapCells(word, width).map((text) => ({ ...s, text })),
    ),
  );
}

function rowCells(row: Segment[]) {
  return cells(
    row
      .map((s) => s.text)
      .join("")
      .trimEnd(),
  );
}

function pack(rows: Segment[][], word: Segment, width: number) {
  const last = rows.at(-1) ?? [];
  const fits = last.length === 0 || rowCells([...last, word]) <= width;
  return fits ? [...rows.slice(0, -1), [...last, word]] : [...rows, [word]];
}

function wrapLine(line: Segment[], width: number) {
  let rows: Segment[][] = [[]];
  for (const word of words(line, width)) {
    rows = pack(rows, word, width);
  }
  return rows;
}

/** Markdown as rows of chunks that fit `width`, lines broken at spaces: for a text that doesn't wrap itself. */
export function wrappedMarkdownRows(blocks: MdBlock[], width: number) {
  return blocks.flatMap((block) => {
    if (block.kind === "code") {
      return codeWrappedRows(block, width).map((row) => row.chunks);
    }
    return markdownLines([block], width)
      .map(expandOversizeLinks)
      .flatMap((line) => wrapLine(line, width))
      .map((row) => row.map(segmentChunk));
  });
}
