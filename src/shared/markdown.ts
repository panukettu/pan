import type { CodeBlock, Hex, MdBlock, MdSpan, MdStyle, Segment, Style } from "../types.ts";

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

const INLINE = new RegExp(
  [
    String.raw`\x60(?<code>[^\x60]+)\x60`,
    String.raw`\*\*(?<bold>[^*]+)\*\*`,
    String.raw`\[(?<label>[^\]]+)\]\((?<url>[^)\s]+)\)`,
    String.raw`(?<![\w*])\*(?<star>[^*\s](?:[^*]*[^*\s])?)\*(?![\w*])`,
    String.raw`(?<!\w)_(?<under>[^_\s](?:[^_]*[^_\s])?)_(?!\w)`,
    String.raw`<(?<auto>[a-z][a-z0-9+.-]*:\/\/[^>\s]+)>`,
    String.raw`(?<bare>(?:https?|vscode|file):\/\/[^\s<>()]*[^\s<>().,;:!?'"])`,
  ].join("|"),
  "gu",
);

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

function linkSpans(text: string, rawUrl: string): MdSpan[] {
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
    { text: ` (${rawUrl})`, style: "plain" },
  ];
}

function plain(spans: MdSpan[], text: string) {
  if (text) {
    spans.push({ text, style: "plain" });
  }
}

function matchSpans(groups: Groups): MdSpan[] {
  if (groups["label"] !== undefined && groups["url"] !== undefined) {
    return linkSpans(groups["label"], groups["url"]);
  }
  const url = groups["auto"] ?? groups["bare"];
  if (url !== undefined) {
    return linkSpans(url, url);
  }
  for (const [name, style] of INLINE_STYLES) {
    const text = groups[name];
    if (text !== undefined) {
      return [{ text, style }];
    }
  }
  return [];
}

/** Inline styles of one line: `code`, **bold**, *italic*, _italic_, links. No nesting. */
function inline(text: string): MdSpan[] {
  const spans: MdSpan[] = [];
  let at = 0;
  for (const match of text.matchAll(INLINE)) {
    plain(spans, text.slice(at, match.index));
    spans.push(...matchSpans(match.groups ?? {}));
    at = match.index + match[0].length;
  }
  plain(spans, text.slice(at));
  return spans;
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

/** A closing fence is a run of the opening's character at least as long; code lines lose the fence's indentation. */
function fenceLine(parse: Parse, fence: Fence, line: string) {
  const close = FENCE_CLOSE.exec(line)?.groups?.["marker"] ?? "";
  if (close.startsWith(fence.marker.charAt(0)) && close.length >= fence.marker.length) {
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

/** The language as a dim label, then each line behind a dim gutter. */
function codeLines(block: CodeBlock): Segment[][] {
  const label = block.lang ? [[dim(`╭ ${block.lang}`)]] : [];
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
