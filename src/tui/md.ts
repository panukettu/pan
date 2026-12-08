import { CODE_GUTTER, markdownLines } from "../shared/markdown.ts";
import type { CodeBlock, MdBlock } from "../types.ts";
import { cells, wrapCells } from "./cells.ts";
import { segmentChunk } from "./theme.ts";

export const TAB = "    ";

/** Code lines wrap to rows that fit behind the gutter; tabs become spaces. */
function wrapCode(block: CodeBlock, width: number): CodeBlock {
  const lines = block.lines.flatMap((line) =>
    wrapCells(line.replaceAll("\t", TAB), width - cells(CODE_GUTTER)),
  );
  return { ...block, lines };
}

/** Markdown as rows of chunks that fit `width`. */
export function markdownRows(blocks: MdBlock[], width: number) {
  const wrapped = blocks.map((b) => (b.kind === "code" ? wrapCode(b, width) : b));
  return markdownLines(wrapped, width).map((line) => line.map(segmentChunk));
}
