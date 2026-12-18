import { cells, wrapCells } from "../native/cells.ts";
import { CODE_GUTTER, markdownLines } from "../shared/markdown.ts";
import type { CodeBlock, MdBlock, Segment } from "../types.ts";
import { expandOversizeLinks, segmentChunk } from "./theme.ts";

export const TAB = "    ";

/** Code lines wrap to rows that fit behind the gutter; tabs become spaces. */
function wrapCode(block: CodeBlock, width: number): CodeBlock {
  const lines = block.lines.flatMap((line) =>
    wrapCells(line.replaceAll("\t", TAB), width - cells(CODE_GUTTER)),
  );
  return { ...block, lines };
}

function markdownSegments(blocks: MdBlock[], width: number) {
  const wrapped = blocks.map((b) => (b.kind === "code" ? wrapCode(b, width) : b));
  return markdownLines(wrapped, width).map(expandOversizeLinks);
}

/** Markdown as rows of chunks: code rows fit `width`, other lines wrap where they're shown. */
export function markdownRows(blocks: MdBlock[], width: number) {
  return markdownSegments(blocks, width).map((line) => line.map(segmentChunk));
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
  return markdownSegments(blocks, width)
    .flatMap((line) => wrapLine(line, width))
    .map((row) => row.map(segmentChunk));
}
