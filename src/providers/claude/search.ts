import { eachLine } from "../../core/proc.ts";
import { itemMatches } from "../../core/search.ts";
import { searchPattern, SESSION_HITS } from "../../shared/transcript-search.ts";
import type { Item, NativeMatch, NativeSearch } from "../../types.ts";
import { findSessionFile, isSubAgent } from "./catalog.ts";
import { foldHistoryLine } from "./transcript.ts";

const BATCH = 8;

/** A transcript line holds its text JSON-escaped, so the raw line is matched against the escaped text. */
function rawPattern(text: string) {
  return searchPattern(JSON.stringify(text).slice(1, -1));
}

interface Scan {
  nativeId: string;
  subAgent: boolean;
  raw: RegExp;
  pattern: RegExp;
}

/** Only a line whose raw JSON holds the text is parsed; a tool call or result holding it yields no message. */
function lineMatches(line: string, scan: Scan) {
  if (!scan.raw.test(line)) {
    return [];
  }
  const items: Item[] = [];
  foldHistoryLine(line, scan.subAgent, new Map(), items);
  return itemMatches(scan.nativeId, items, scan.pattern);
}

async function scanFile(path: string, scan: Scan) {
  const found: NativeMatch[] = [];
  await eachLine(Bun.file(path).stream(), (line) => {
    if (found.length < SESSION_HITS) {
      found.push(...lineMatches(line, scan));
    }
  });
  return found.slice(0, SESSION_HITS);
}

async function searchSession(dirs: string[], nativeId: string, { text, pattern }: NativeSearch) {
  const path = await findSessionFile(dirs, nativeId);
  if (!path) {
    return [];
  }
  return scanFile(path, { nativeId, subAgent: isSubAgent(path), raw: rawPattern(text), pattern });
}

/** Scans session files newest first, a few at a time, until enough messages match. */
export async function searchClaude(dirs: string[], search: NativeSearch) {
  const found: NativeMatch[] = [];
  for (let at = 0; at < search.nativeIds.length && found.length < search.limit; at += BATCH) {
    const batch = search.nativeIds.slice(at, at + BATCH);
    const matches = await Promise.all(
      batch.map(async (nativeId) => searchSession(dirs, nativeId, search)),
    );
    found.push(...matches.flat());
  }
  return found;
}
