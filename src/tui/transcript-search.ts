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
async function transcriptHits(client: PanApi, query: string) {
  return query.trim().length < MIN_QUERY ? [] : client.searchTranscripts({ query });
}

/** A picked hit and how many hits alike in session, speaker, time and excerpt come before it. */
export interface Picked {
  hit: TranscriptHit;
  nth: number;
}

function alike(a: TranscriptHit, b: TranscriptHit) {
  return (
    a.sessionId === b.sessionId && a.kind === b.kind && a.at === b.at && a.excerpt === b.excerpt
  );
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
  /** the text last typed */
  private wanted = "";
  private running = false;

  /**
   * One search at a time: text typed meanwhile is searched once it ends, and only the latest. False when this call
   * left the search to one under way.
   */
  async load(client: PanApi, query: string): Promise<boolean> {
    this.wanted = query;
    if (this.running) {
      return false;
    }
    this.running = true;
    try {
      await this.settle(client);
    } finally {
      this.running = false;
    }
    return true;
  }

  private async settle(client: PanApi) {
    const asked = this.wanted;
    const hits = await transcriptHits(client, asked);
    if (asked === this.wanted) {
      this.show(hits);
    } else {
      await this.settle(client);
    }
  }

  private show(hits: TranscriptHit[]) {
    this.hits = hits;
    this.at = 0;
  }

  step(delta: number) {
    const count = this.hits.length;
    if (count) {
      this.at = (this.at + delta + count) % count;
    }
  }

  get picked(): Picked | undefined {
    const hit = this.hits[this.at];
    const nth = this.hits.slice(0, this.at).filter((other) => hit && alike(other, hit)).length;
    return hit && { hit, nth };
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
