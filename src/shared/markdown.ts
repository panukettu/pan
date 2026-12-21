import type { CodeBlock, Hex, MdBlock, MdSpan, MdStyle, Segment, Style } from "../types.ts";
import { highlight, type Token, type TokenKind } from "./highlight.ts";

/** An open fence: its marker run and indentation, and the block its lines go to. */
interface Fence {
  marker: string;
  indent: number;
  block: CodeBlock;
}

interface Parse {
  blocks: MdBlock[];
  fence: Fence | null;
}

type Groups = Partial<Record<string, string>>;

interface LineRule {
  pattern: RegExp;
  block: (groups: Groups) => MdBlock;
}

const FENCE_OPEN = /^(?<indent>\s*)(?<marker>`{3,}|~{3,})\s*(?<lang>[^\s`]*)[^`]*$/u;
const FENCE_CLOSE = /^\s*(?<marker>`{3,}|~{3,})\s*$/u;
const BULLETS = new Set(["-", "*", "+"]);
const SPACE: MdSpan = { text: " ", style: "plain" };

const CODE_PART = String.raw`\x60(?<code>[^\x60]+)\x60`;
const LINK_PART = String.raw`\[(?<label>[^\]]+)\]\((?<url>[^)\s]+)\)`;
export const MARKDOWN_LINK = new RegExp(LINK_PART, "gu");
const AUTO_PART = String.raw`<(?<auto>[a-z][a-z0-9+.-]*:\/\/[^>\s]+)>`;
const BARE_PART = String.raw`(?<bare>(?:https?|vscode|file):\/\/[^\s<>()]*[^\s<>().,;:!?'"])`;

const INLINE = new RegExp(
  [
    CODE_PART,
    String.raw`\*\*(?<bold>[^*]+)\*\*`,
    LINK_PART,
    String.raw`(?<![\w*])\*(?<star>[^*\s](?:[^*]*[^*\s])?)\*(?![\w*])`,
    String.raw`(?<!\w)_(?<under>[^_\s](?:[^_]*[^_\s])?)_(?!\w)`,
    AUTO_PART,
    BARE_PART,
  ].join("|"),
  "gu",
);

const NESTED = new RegExp([CODE_PART, LINK_PART, AUTO_PART, BARE_PART].join("|"), "gu");

const INLINE_STYLES: [string, MdStyle][] = [
  ["code", "code"],
  ["bold", "bold"],
  ["star", "italic"],
  ["under", "italic"],
];

const URI_SCHEME = /^(?:[a-z][a-z0-9+.-]*:\/\/|mailto:)/iu;

function hasControl(text: string) {
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

function linkSpans(text: string, rawUrl: string, base: MdStyle): MdSpan[] {
  if (!rawUrl || hasControl(rawUrl)) {
    return [{ text, style: "link" }];
  }
  if (URI_SCHEME.test(rawUrl)) {
    return [{ text, style: "link", url: rawUrl }];
  }
  if (text === rawUrl) {
    return [{ text, style: "link" }];
  }
  return [
    { text, style: "link" },
    { text: ` (${rawUrl})`, style: base },
  ];
}

function pushSpan(spans: MdSpan[], text: string, style: MdStyle) {
  if (text) {
    spans.push({ text, style });
  }
}

function matchSpans(groups: Groups, base: MdStyle): MdSpan[] {
  if (groups["label"] !== undefined && groups["url"] !== undefined) {
    return linkSpans(groups["label"], groups["url"], base);
  }
  const url = groups["auto"] ?? groups["bare"];
  if (url !== undefined) {
    return linkSpans(url, url, base);
  }
  for (const [name, style] of INLINE_STYLES) {
    const text = groups[name];
    if (text !== undefined) {
      return style === "code" ? [{ text, style }] : inlineSpans(text, NESTED, style);
    }
  }
  return [];
}

function inlineSpans(text: string, pattern: RegExp, base: MdStyle): MdSpan[] {
  const spans: MdSpan[] = [];
  let at = 0;
  for (const match of text.matchAll(pattern)) {
    pushSpan(spans, text.slice(at, match.index), base);
    spans.push(...matchSpans(match.groups ?? {}, base));
    at = match.index + match[0].length;
  }
  pushSpan(spans, text.slice(at), base);
  return spans;
}

/** Inline styles of one line: `code`, **bold**, *italic*, _italic_, and links (including inside bold/italic). */
function inline(text: string): MdSpan[] {
  return inlineSpans(text, INLINE, "plain");
}

const LINE_RULES: LineRule[] = [
  { pattern: /^\s*$/u, block: () => ({ kind: "blank" }) },
  {
    pattern: /^\s{0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/u,
    block: () => ({ kind: "rule" }),
  },
  {
    pattern: /^\s{0,3}(?<hashes>#{1,6})\s+(?<text>.*?)(?:\s+#+)?\s*$/u,
    block: (g) => ({
      kind: "heading",
      level: g["hashes"]?.length ?? 1,
      spans: inline(g["text"] ?? ""),
    }),
  },
  {
    pattern: /^(?<indent>\s*)(?<marker>[-*+]|\d{1,9}[.)])\s+(?<text>.*)$/u,
    block: (g) => ({
      kind: "item",
      depth: Math.floor((g["indent"] ?? "").length / 2),
      marker: BULLETS.has(g["marker"] ?? "") ? "•" : (g["marker"] ?? ""),
      spans: inline(g["text"] ?? ""),
    }),
  },
  {
    pattern: /^\s{0,3}>\s?(?<text>.*)$/u,
    block: (g) => ({ kind: "quote", spans: inline(g["text"] ?? "") }),
  },
];

function lineBlock(line: string): MdBlock {
  for (const rule of LINE_RULES) {
    const match = rule.pattern.exec(line);
    if (match) {
      return rule.block(match.groups ?? {});
    }
  }
  return { kind: "paragraph", spans: inline(line.trim()) };
}

/**
 * Whether `block` folds into what came before: blank lines collapse to one and never lead, an indented line under an
 * item continues it.
 */
function absorbed(blocks: MdBlock[], block: MdBlock, line: string) {
  const last = blocks.at(-1);
  if (block.kind === "blank") {
    return !last || last.kind === "blank";
  }
  if (block.kind === "paragraph" && last?.kind === "item" && /^\s/u.test(line)) {
    last.spans.push(SPACE, ...block.spans);
    return true;
  }
  return false;
}

function openFence(parse: Parse, line: string) {
  const groups = FENCE_OPEN.exec(line)?.groups;
  if (!groups) {
    return false;
  }
  const block: CodeBlock = { kind: "code", lang: groups["lang"] ?? "", lines: [] };
  parse.blocks.push(block);
  const marker = groups["marker"] ?? "";
  parse.fence = { marker, indent: (groups["indent"] ?? "").length, block };
  return true;
}

function closesFence(line: string, marker: string) {
  return FENCE_CLOSE.exec(line)?.groups?.["marker"]?.startsWith(marker) ?? false;
}

/** Source lines with fences preserved, for messages displayed verbatim. */
export function markdownSource(text: string) {
  let marker = "";
  return text
    .trimEnd()
    .split("\n")
    .map((line) => {
      const inside = Boolean(marker);
      if (!inside) {
        marker = FENCE_OPEN.exec(line)?.groups?.["marker"] ?? "";
      } else if (closesFence(line, marker)) {
        marker = "";
      }
      return { line, fenced: inside || Boolean(marker) };
    });
}

function fenceLine(parse: Parse, fence: Fence, line: string) {
  if (closesFence(line, fence.marker)) {
    parse.fence = null;
    return;
  }
  const indent = /^\s*/u.exec(line)?.[0].length ?? 0;
  fence.block.lines.push(line.slice(Math.min(indent, fence.indent)));
}

function step(parse: Parse, line: string) {
  if (parse.fence) {
    fenceLine(parse, parse.fence, line);
    return;
  }
  if (openFence(parse, line)) {
    return;
  }
  const block = lineBlock(line);
  if (!absorbed(parse.blocks, block, line)) {
    parse.blocks.push(block);
  }
}

/**
 * Markdown-lite, one block per source line: fenced code (an unterminated fence runs to the end, as while streaming),
 * headings, list items, quotes, rules and blank lines; inline code, bold, italic and links.
 */
export function parseMarkdown(text: string): MdBlock[] {
  const parse: Parse = { blocks: [], fence: null };
  for (const line of text.trimEnd().split("\n")) {
    step(parse, line);
  }
  return parse.blocks;
}

const CODE_COLOR: Hex = "#e0af68";
const HEADING_COLOR: Hex = "#bb9af7";
const LINK_COLOR: Hex = "#7aa2f7";
const TOKEN_COLORS: Record<TokenKind, Hex> = {
  plain: "#c0caf5",
  comment: "#8993b5",
  keyword: HEADING_COLOR,
  string: "#9ece6a",
  number: "#ff9e64",
  function: LINK_COLOR,
  type: "#2ac3de",
  property: "#7dcfff",
  operator: "#89ddff",
  added: "#9ece6a",
  removed: "#f7768e",
  hunk: LINK_COLOR,
};
/** Code lines sit behind this gutter instead of fences. */
export const CODE_GUTTER = "│ ";
const RULE = "┄";
const RULE_MAX = 40;
const DEPTH_INDENT = "  ";

const SPAN_STYLES: Record<MdStyle, Style[]> = {
  plain: [],
  bold: ["bold"],
  italic: ["italic"],
  code: [CODE_COLOR],
  link: [LINK_COLOR, "underline"],
};

function spanSegments(spans: MdSpan[], ...base: Style[]): Segment[] {
  return spans.map((span) => {
    const styles = [...base, ...SPAN_STYLES[span.style]];
    return span.url ? { text: span.text, styles, url: span.url } : { text: span.text, styles };
  });
}

function dim(text: string): Segment {
  return { text, styles: ["dim"] };
}

function appendToken(line: Segment[], text: string, kind: TokenKind) {
  if (text) {
    line.push({ text, styles: [TOKEN_COLORS[kind]] });
  }
}

function highlightedLines(tokens: Token[]): Segment[][] {
  let line = [dim(CODE_GUTTER)];
  const lines = [line];
  for (const { text, kind } of tokens) {
    const [head = "", ...rest] = text.split("\n");
    appendToken(line, head, kind);
    for (const part of rest) {
      line = [dim(CODE_GUTTER)];
      lines.push(line);
      appendToken(line, part, kind);
    }
  }
  return lines;
}

/** The language as a dim label, then each line behind a dim gutter. */
function codeLines(block: CodeBlock): Segment[][] {
  const label = block.lang ? [[dim(`╭ ${block.lang}`)]] : [];
  const tokens = highlight(block.lines.join("\n"), block.lang);
  if (tokens && block.lines.length) {
    return [...label, ...highlightedLines(tokens)];
  }
  const lines = block.lines.map((line) => [dim(CODE_GUTTER), { text: line, styles: [CODE_COLOR] }]);
  return [...label, ...lines];
}

function blockLines(block: MdBlock, width: number): Segment[][] {
  switch (block.kind) {
    case "paragraph": {
      return [spanSegments(block.spans)];
    }
    case "heading": {
      return [spanSegments(block.spans, "bold", HEADING_COLOR)];
    }
    case "item": {
      const marker = { text: `${DEPTH_INDENT.repeat(block.depth)}${block.marker} `, styles: [] };
      return [[marker, ...spanSegments(block.spans)]];
    }
    case "quote": {
      return [[dim("▎ "), ...spanSegments(block.spans, "italic")]];
    }
    case "code": {
      return codeLines(block);
    }
    case "rule": {
      return [[dim(RULE.repeat(Math.max(0, Math.min(width, RULE_MAX))))]];
    }
    default: {
      return [[]];
    }
  }
}

/** Blocks as lines of styled segments, the same in the CLI and the TUI; a rule is at most `width` cells. */
export function markdownLines(blocks: MdBlock[], width = RULE_MAX) {
  return blocks.flatMap((block) => blockLines(block, width));
}
