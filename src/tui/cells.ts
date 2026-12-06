/** Terminal-cell widths: CJK and emoji take two cells, combining marks none. */
const graphemes = new Intl.Segmenter();

export function cells(text: string) {
  return Bun.stringWidth(text);
}

/** One line: newlines and tabs become spaces. */
function flat(text: string) {
  return text.replaceAll(/\s+/gu, " ");
}

/** The longest grapheme prefix of `line` that fits in `width` cells. */
function prefix(line: string, width: number) {
  let out = "";
  let used = 0;
  for (const { segment } of graphemes.segment(line)) {
    used += cells(segment);
    if (used > width) {
      break;
    }
    out += segment;
  }
  return out;
}

/** At most `width` cells, ending in … when cut; never splits a grapheme. */
export function clipCells(text: string, width: number) {
  const line = flat(text);
  if (width <= 0) {
    return "";
  }
  return cells(line) <= width ? line : `${prefix(line, width - 1)}…`;
}

/** `line` cut into rows of at most `width` cells; never splits a grapheme. */
export function wrapCells(line: string, width: number) {
  const rows: string[] = [];
  let row = "";
  for (const { segment } of graphemes.segment(line)) {
    if (row && cells(row + segment) > width) {
      rows.push(row);
      row = "";
    }
    row += segment;
  }
  return [...rows, row];
}

/** Exactly `width` cells: clipped, then padded with spaces. */
export function fit(text: string, width: number) {
  const clipped = clipCells(text, width);
  return clipped + " ".repeat(Math.max(0, width - cells(clipped)));
}

/** `line` cut after the graphemes that fit in `width` cells. */
export function splitCells(line: string, width: number): [string, string] {
  const head = prefix(line, width);
  return [head, line.slice(head.length)];
}

/** At most `width` cells, starting with … when cut: a path keeps its end. */
export function clipStart(text: string, width: number) {
  const line = flat(text);
  if (width <= 0) {
    return "";
  }
  const kept = [...graphemes.segment(line)].map((g) => g.segment);
  if (cells(line) <= width) {
    return line;
  }
  while (cells(kept.join("")) > width - 1) {
    kept.shift();
  }
  return `…${kept.join("")}`;
}

/** `line` in rows of at most `width` cells, broken at spaces; a longer word is cut by cell. */
export function wrapWords(line: string, width: number) {
  const rows: string[] = [];
  let row = "";
  for (const word of line.split(" ")) {
    const next = row ? `${row} ${word}` : word;
    if (cells(next) <= width) {
      row = next;
    } else {
      const parts = wrapCells(word, width);
      rows.push(...(row ? [row] : []), ...parts.slice(0, -1));
      row = parts.at(-1) ?? "";
    }
  }
  return [...rows, row];
}
