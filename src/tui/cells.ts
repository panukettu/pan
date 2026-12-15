/** Terminal-cell widths: CJK and emoji take two cells, combining marks none. */
const graphemes = new Intl.Segmenter();

export function cells(text: string) {
  return Bun.stringWidth(text);
}

/** One line: each newline or tab becomes a space, so indentation keeps its width. */
function flat(text: string) {
  return text.replaceAll(/\s/gu, " ");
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
  if (cells(line) <= width) {
    return [line];
  }
  const rows: string[] = [];
  let [row, used] = ["", 0];
  for (const { segment } of graphemes.segment(line)) {
    const step = cells(segment);
    if (row && used + step > width) {
      rows.push(row);
      [row, used] = ["", 0];
    }
    row += segment;
    used += step;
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

function tailSlice(parts: string[], limit: number) {
  let [used, from] = [0, parts.length];
  while (from > 0) {
    const step = cells(parts[from - 1] ?? "");
    if (used + step > limit) {
      break;
    }
    used += step;
    from -= 1;
  }
  return parts.slice(from).join("");
}

/** At most `width` cells, starting with … when cut: a path keeps its end. */
export function clipStart(text: string, width: number) {
  const line = flat(text);
  if (width <= 0) {
    return "";
  }
  if (cells(line) <= width) {
    return line;
  }
  const parts = [...graphemes.segment(line)].map((g) => g.segment);
  return `…${tailSlice(parts, width - 1)}`;
}

/** The spaces `line` starts with, when the first row has room for them and more. */
function leadingSpaces(line: string, width: number) {
  const spaces = line.length - line.trimStart().length;
  return spaces < width ? " ".repeat(spaces) : "";
}

/** `line` in rows of at most `width` cells, broken at spaces, its indentation kept; a longer word is cut by cell. */
export function wrapWords(line: string, width: number) {
  const indent = leadingSpaces(line, width);
  const rows: string[] = [];
  let row = indent;
  for (const word of line.slice(indent.length).split(" ")) {
    const next = row.trim() ? `${row} ${word}` : row + word;
    if (cells(next) <= width) {
      row = next;
    } else {
      const parts = wrapCells(word, width);
      rows.push(...(row.trim() ? [row] : []), ...parts.slice(0, -1));
      row = parts.at(-1) ?? "";
    }
  }
  return [...rows, row];
}
