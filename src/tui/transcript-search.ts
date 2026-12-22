import { bold, StyledText } from "@opentui/core";

import { fit } from "../native/cells.ts";
import { MIN_QUERY } from "../shared/transcript-search.ts";
import type { PanApi, TranscriptHit } from "../types.ts";
import { type Row, widthOf } from "./bars.ts";
import { matchChunks } from "./search.ts";
import { chunk, clipRow, over, TONE } from "./theme.ts";
import { windowStart } from "./view.ts";

const TITLE = 24;
const WHO = 10;
/** most hits listed above the search bar */
const ROWS = 8;

/** Every session's messages holding `query`; none while it is too short to search. */
export async function transcriptHits(client: PanApi, query: string) {
  return query.trim().length < MIN_QUERY ? [] : client.searchTranscripts({ query });
}

function hitRow(hit: TranscriptHit, selected: boolean, width: number) {
  const who = hit.kind === "user" ? "you" : hit.provider;
  const head: Row = [
    TONE.accent.fg(selected ? "› " : "  "),
    bold(TONE.cream.fg(fit(hit.title, TITLE))),
    TONE.subtle.fg(fit(` ${who}`, WHO)),
  ];
  const match = { offset: hit.start, length: hit.end - hit.start };
  const room = Math.max(0, width - widthOf(head));
  const row = clipRow([...head, ...matchChunks(hit.excerpt, match, room)], width);
  if (!selected) {
    return row;
  }
  const padding = " ".repeat(Math.max(0, width - widthOf(row)));
  return over([...row, chunk(padding)], TONE.select);
}

/** The hits of a search across every session's transcript, one picked. */
export class TranscriptSearch {
  readonly mode = "search";
  private hits: TranscriptHit[] = [];
  private at = 0;

  show(hits: TranscriptHit[]) {
    this.hits = hits;
    this.at = 0;
  }

  step(delta: number) {
    const count = this.hits.length;
    if (count) {
      this.at = (this.at + delta + count) % count;
    }
  }

  get picked() {
    return this.hits[this.at];
  }

  get counter() {
    const count = this.hits.length;
    return ` ${count ? this.at + 1 : 0}/${count} `;
  }

  rows(room: number) {
    return Math.max(0, Math.min(this.hits.length, ROWS, room));
  }

  preview(width: number, room: number) {
    const count = this.rows(room);
    const start = windowStart(this.at, this.hits.length, count);
    const lines = this.hits
      .slice(start, start + count)
      .map((hit, i) => hitRow(hit, start + i === this.at, width));
    return new StyledText(lines.flatMap((row, i) => [chunk(i ? "\n" : ""), ...row]));
  }
}
