import type { Selection, TextChunk, TextRenderable } from "@opentui/core";

import { cells } from "../native/cells.ts";

const graphemes = new Intl.Segmenter();

export interface CopyChunk extends TextChunk {
  /** Text copied when selected; omitted means `text` itself. */
  copy?: string;
}

export function chrome(input: TextChunk): CopyChunk {
  return { ...input, copy: "" };
}

export function softBreak(glue: string): CopyChunk {
  return { __isChunk: true, text: "\n", copy: glue };
}

export function keepCopy(from: CopyChunk, to: TextChunk): CopyChunk {
  return from.copy === undefined ? to : { ...to, copy: from.copy };
}

/** OpenTUI counts a line break as one column and a tab as two. */
export function bufferCells(text: string) {
  const flat = text.replaceAll("\n", " ").replaceAll("\t", "  ");
  return flat.includes("\u001b")
    ? Bun.stringWidth(flat, { countAnsiEscapeCodes: true })
    : cells(flat);
}

function segmentCells(segment: string) {
  if (segment === "\n") {
    return 1;
  }
  return segment === "\t" ? 2 : cells(segment);
}

function sliceBufferCells(text: string, start: number, end: number) {
  let out = "";
  let pos = 0;
  for (const { segment } of graphemes.segment(text)) {
    const step = segmentCells(segment);
    if (pos < end && pos + step > start) {
      out += segment;
    }
    pos += step;
    if (pos >= end) {
      break;
    }
  }
  return out;
}

function chunkSlice(part: CopyChunk, from: number, to: number, width: number) {
  if (from >= width || to <= 0) {
    return "";
  }
  if (part.copy !== undefined) {
    return part.copy;
  }
  if (from <= 0 && to >= width) {
    return part.text;
  }
  return sliceBufferCells(part.text, Math.max(0, from), Math.min(width, to));
}

function copyRange(chunks: readonly CopyChunk[], start: number, end: number) {
  let out = "";
  let at = 0;
  for (const part of chunks) {
    const width = bufferCells(part.text);
    out += chunkSlice(part, start - at, end - at, width);
    at += width;
    if (at >= end) {
      break;
    }
  }
  return out;
}

export function selectedLogText(log: TextRenderable) {
  const range = log.getSelection();
  if (!range || range.end <= range.start) {
    return "";
  }
  return copyRange(log.content.chunks, range.start, range.end);
}

export function cleanSelectionText(selection: Selection, log: TextRenderable) {
  const { selectedRenderables } = selection;
  if (selectedRenderables.length === 1 && selectedRenderables[0] === log) {
    return selectedLogText(log);
  }
  return selection.getSelectedText();
}
