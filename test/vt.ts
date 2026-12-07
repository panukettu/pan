/**
 * A tiny terminal screen for PTY tests: enough of VT100/xterm (cursor moves, erase, SGR ignored, OSC/DCS/APC
 * skipped but the window title and Rex status reports kept, bells counted) to read back what a full-screen app like OpenTUI drew. Wide
 * characters take two cells.
 */
export class Screen {
  private rows: string[][];
  private row = 0;
  private col = 0;
  private pending = "";
  readonly cols: number;
  readonly height: number;
  /** the last window title set with OSC 0 or 2 */
  title = "";
  /** every window title set, oldest first */
  readonly titles: string[] = [];
  /** every OSC 7501 (Rex program status) report body, oldest first */
  readonly statuses: string[] = [];
  bells = 0;

  constructor(cols: number, rows: number) {
    this.cols = cols;
    this.height = rows;
    this.rows = Array.from({ length: rows }, () => this.blank());
  }

  /** Feed raw output; incomplete escape sequences are kept for the next chunk. */
  write(data: string) {
    let text = this.pending + data;
    this.pending = "";
    let i = 0;
    while (i < text.length) {
      const ch = text[i]!;
      if (ch === "\x1b") {
        const used = this.escape(text, i);
        if (used === 0) {
          this.pending = text.slice(i);
          return;
        }
        i += used;
        continue;
      }
      const cp = text.codePointAt(i)!;
      const glyph = String.fromCodePoint(cp);
      i += glyph.length;
      this.char(glyph);
    }
    text = "";
  }

  /** The screen as lines; wide characters appear once. */
  text() {
    return this.rows.map((r) => r.join("")).join("\n");
  }

  lines() {
    return this.rows.map((r) => r.join(""));
  }

  private blank() {
    return Array.from({ length: this.cols }, () => " ");
  }

  private char(glyph: string) {
    if (glyph === "\r") return void (this.col = 0);
    if (glyph === "\n") return void (this.row = Math.min(this.height - 1, this.row + 1));
    if (glyph === "\b") return void (this.col = Math.max(0, this.col - 1));
    if (glyph === "\x07") return void (this.bells += 1);
    if (glyph < " " || glyph === "\x7f") return;
    const width = Bun.stringWidth(glyph);
    const line = this.rows[this.row]!;
    if (width === 0) {
      const at = Math.max(0, this.col - 1);
      line[at] = (line[at] ?? "") + glyph;
      return;
    }
    if (this.col >= this.cols) return;
    line[this.col] = glyph;
    if (width === 2 && this.col + 1 < this.cols) line[this.col + 1] = "";
    this.col += width;
  }

  /** Returns how many chars the sequence at `i` spans, or 0 when it is incomplete. */
  private escape(text: string, i: number) {
    const kind = text[i + 1];
    if (kind === undefined) return 0;
    if (kind === "[") return this.csi(text, i);
    if (kind === "]") return this.osc(text, i);
    if (kind === "P" || kind === "_" || kind === "^") return this.stringSeq(text, i);
    return 2;
  }

  private osc(text: string, i: number) {
    const used = this.stringSeq(text, i);
    const seq = text.slice(i, i + used);
    const title = /^\x1b\][02];([^\x07\x1b]*)/u.exec(seq);
    if (title) {
      this.title = title[1] ?? "";
      this.titles.push(this.title);
    }
    const status = /^\x1b\]7501;([^?\x07\x1b][^\x07\x1b]*)/u.exec(seq);
    if (status) {
      this.statuses.push(status[1] ?? "");
    }
    return used;
  }

  private stringSeq(text: string, i: number) {
    for (let j = i + 2; j < text.length; j++) {
      if (text[j] === "\x07") return j - i + 1;
      if (text[j] === "\x1b" && text[j + 1] === "\\") return j - i + 2;
      if (text[j] === "\x1b" && text[j + 1] === undefined) return 0;
    }
    return 0;
  }

  private csi(text: string, i: number) {
    const match = /^\x1b\[([0-9;?<=>!$ ]*)([@-~])/u.exec(text.slice(i, i + 64));
    if (!match) return text.length - i < 64 ? 0 : 2;
    const [all, params = "", final = ""] = match;
    if (!/[?<=>!$ ]/u.test(params))
      this.apply(
        final,
        params.split(";").map((p) => Number(p) || 0),
      );
    return all.length;
  }

  private apply(final: string, args: number[]) {
    const [a = 0, b = 0] = args;
    const n = Math.max(1, a);
    const moves: Record<string, () => void> = {
      H: () => this.goto(n - 1, Math.max(1, b) - 1),
      f: () => this.goto(n - 1, Math.max(1, b) - 1),
      A: () => this.goto(this.row - n, this.col),
      B: () => this.goto(this.row + n, this.col),
      C: () => this.goto(this.row, this.col + n),
      D: () => this.goto(this.row, this.col - n),
      G: () => this.goto(this.row, n - 1),
      d: () => this.goto(n - 1, this.col),
      K: () => this.eraseLine(a),
      J: () => this.eraseScreen(a),
    };
    moves[final]?.();
  }

  private goto(row: number, col: number) {
    this.row = Math.max(0, Math.min(this.height - 1, row));
    this.col = Math.max(0, Math.min(this.cols - 1, col));
  }

  private eraseLine(mode: number) {
    const line = this.rows[this.row]!;
    const [from, to] =
      mode === 0 ? [this.col, this.cols] : mode === 1 ? [0, this.col + 1] : [0, this.cols];
    for (let c = from; c < to; c++) line[c] = " ";
  }

  private eraseScreen(mode: number) {
    if (mode === 2 || mode === 3) {
      this.rows = Array.from({ length: this.height }, () => this.blank());
      return;
    }
    this.eraseLine(mode);
    const rows = mode === 0 ? [this.row + 1, this.height] : [0, this.row];
    for (let r = rows[0]!; r < rows[1]!; r++) this.rows[r] = this.blank();
  }
}
