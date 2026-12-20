import type { MouseEvent, TextChunk, TextRenderable } from "@opentui/core";

import { cells } from "../native/cells.ts";
import {
  PROVIDER_COLOR,
  resolveSessionRef,
  sessionRefFromUrl,
  splitSessionRefs,
} from "../shared/format.ts";
import { MARKDOWN_LINK } from "../shared/markdown.ts";
import type { Segment, SessionInfo, Style } from "../types.ts";
import { chunk, painted, segmentChunk } from "./theme.ts";

interface TranscriptChunk extends TextChunk {
  sessionId?: string;
}

function reference(
  text: string,
  session: SessionInfo | null,
  styles: Style[] = [],
): TranscriptChunk {
  if (!session) {
    return painted(text, ...styles);
  }
  return {
    ...painted(text, ...styles, PROVIDER_COLOR[session.provider], "underline"),
    sessionId: session.id,
  };
}

function plainChunks(line: string, sessions: readonly SessionInfo[], styles: Style[] = []) {
  return splitSessionRefs(line).map(({ text, ref }) =>
    reference(text, ref ? resolveSessionRef(ref, sessions) : null, styles),
  );
}

export function inlineChunks(
  segment: Segment,
  sessions: readonly SessionInfo[],
): TranscriptChunk[] {
  if (!segment.url) {
    return plainChunks(segment.text, sessions, segment.styles);
  }
  const ref = sessionRefFromUrl(segment.url);
  return ref
    ? [reference(segment.text, resolveSessionRef(ref, sessions), segment.styles)]
    : [segmentChunk(segment)];
}

/** User messages keep the Markdown source around the clickable label. */
export function sourceChunks(line: string, sessions: readonly SessionInfo[]) {
  const chunks: TranscriptChunk[] = [];
  let at = 0;
  for (const match of line.matchAll(MARKDOWN_LINK)) {
    const label = match.groups?.["label"] ?? "";
    const ref = sessionRefFromUrl(match.groups?.["url"] ?? "");
    const target = ref ? resolveSessionRef(ref, sessions) : null;
    chunks.push(...plainChunks(line.slice(at, match.index), sessions));
    chunks.push(chunk("["), reference(label, target), chunk(match[0].slice(label.length + 1)));
    at = match.index + match[0].length;
  }
  return [...chunks, ...plainChunks(line.slice(at), sessions)];
}

interface SessionHit {
  row: number;
  start: number;
  end: number;
  sessionId: string;
}

/** OpenTUI counts a line break as one column and a tab as two. */
function bufferCells(text: string) {
  const flat = text.replaceAll("\n", " ").replaceAll("\t", "  ");
  return flat.includes("\u001b")
    ? Bun.stringWidth(flat, { countAnsiEscapeCodes: true })
    : cells(flat);
}

function rowLinks(chunks: TranscriptChunk[], row: number, offset: number, width: number) {
  const hits: SessionHit[] = [];
  let start = -offset;
  for (const part of chunks) {
    const end = start + bufferCells(part.text);
    if (part.sessionId && end > 0) {
      hits.push({
        row,
        start: Math.max(0, start),
        end: Math.min(width, end),
        sessionId: part.sessionId,
      });
    }
    if (end >= width) {
      break;
    }
    start = end;
  }
  return hits;
}

/** The log's screen origin already includes the scroll box's padding and vertical scroll offset. */
export function sessionAt(log: TextRenderable, event: MouseEvent) {
  const row = event.y - log.y;
  const col = event.x - log.x;
  const { lineStartCols, lineWidthCols } = log.lineInfo;
  const offset = lineStartCols[row];
  const width = lineWidthCols[row];
  if (offset === undefined || !width) {
    return undefined;
  }
  const hits = rowLinks(log.content.chunks, row, offset, width);
  return hits.find((hit) => col >= hit.start && col < hit.end)?.sessionId;
}
