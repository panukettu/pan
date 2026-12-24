import { useEffect, useLayoutEffect, useRef, useState } from "react";

import type { TranscriptHit } from "../src/client/client.ts";
import { errorText } from "../src/shared/errors.ts";
import { ago } from "../src/shared/format.ts";
import { MIN_QUERY } from "../src/shared/transcript-search.ts";
import { dispatch } from "./actions.ts";
import type { Workspace } from "./desk.ts";
import { Icon, Mark } from "./icons.tsx";

const DELAY_MS = 180;

interface Found {
  query: string;
  hits: TranscriptHit[];
  error: string;
}

async function search(desk: Workspace, query: string): Promise<Found> {
  try {
    return { query, hits: await desk.api.searchTranscripts({ query }), error: "" };
  } catch (error) {
    return { query, hits: [], error: errorText(error) };
  }
}

/** The text the user last settled on ("" once it changes or search closes), and whether a search is under way. */
interface Scan {
  wanted: string;
  running: boolean;
}

/** One search at a time: text typed meanwhile is searched once it ends, and only the latest. */
async function settle(desk: Workspace, scan: Scan, show: (found: Found) => void) {
  if (scan.running || !scan.wanted) {
    return;
  }
  scan.running = true;
  const query = scan.wanted;
  const found = await search(desk, query);
  scan.running = false;
  if (query === scan.wanted) {
    show(found);
  } else {
    await settle(desk, scan, show);
  }
}

/** The hits of the last search that came back; a query under way keeps the previous ones on screen. */
function useHits(desk: Workspace, query: string) {
  const [found, setFound] = useState<Found>({ query: "", hits: [], error: "" });
  const scan = useRef<Scan>({ wanted: "", running: false });
  useEffect(() => {
    if (query.length < MIN_QUERY) {
      return undefined;
    }
    const { current } = scan;
    const timer = setTimeout(() => {
      current.wanted = query;
      void settle(desk, current, setFound);
    }, DELAY_MS);
    return () => {
      clearTimeout(timer);
      current.wanted = "";
    };
  }, [desk, query]);
  return query.length < MIN_QUERY ? { query, hits: [], error: "" } : found;
}

function about({ kind, provider, cwd, at }: TranscriptHit) {
  const who = kind === "user" ? "user" : provider;
  return [who, cwd.split("/").at(-1), at ? ago(at) : ""].filter(Boolean).join(" · ");
}

interface ExcerptProps {
  hit: TranscriptHit;
}

function Excerpt({ hit: { excerpt, start, end } }: ExcerptProps) {
  return (
    <span className="excerpt">
      {excerpt.slice(0, start)}
      <mark>{excerpt.slice(start, end)}</mark>
      {excerpt.slice(end)}
    </span>
  );
}

interface ListProps {
  hits: TranscriptHit[];
  /** the hits answer an earlier query */
  stale: boolean;
  selected: number;
  setIndex: (value: number) => void;
  open: (index: number) => void;
}

function Hits({ hits, stale, selected, setIndex, open }: ListProps) {
  const active = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    active.current?.scrollIntoView({ block: "nearest" });
  }, [selected, hits]);
  return (
    <div role="listbox" id="hits" aria-label="matching messages">
      {hits.map((hit, index) => (
        <button
          type="button"
          role="option"
          key={`hit-${index}`}
          id={`hit-${index}`}
          tabIndex={-1}
          ref={selected === index ? active : null}
          aria-selected={selected === index}
          disabled={stale}
          onMouseDown={(event) => event.preventDefault()}
          onMouseMove={(event) => {
            if (event.movementX || event.movementY) {
              setIndex(index);
            }
          }}
          onClick={() => open(index)}
        >
          <Mark provider={hit.provider} />
          <b className="trim">{hit.title}</b>
          <small className="trim">{about(hit)}</small>
          <Excerpt hit={hit} />
        </button>
      ))}
    </div>
  );
}

function navigate(event: React.KeyboardEvent, list: ListProps) {
  const { hits, stale, selected, setIndex, open } = list;
  const hit = hits[selected];
  if (event.nativeEvent.isComposing || !hit || stale) {
    return;
  }
  if (event.key === "Enter") {
    event.preventDefault();
    open(selected);
  }
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    const step = event.key === "ArrowDown" ? 1 : -1;
    setIndex((selected + step + hits.length) % hits.length);
  }
}

interface SearchProps {
  desk: Workspace;
  close: () => void;
}

/** Hits before `index` alike in session, speaker, time and excerpt: only their order tells their messages apart. */
function alikeBefore(hits: TranscriptHit[], index: number) {
  const hit = hits[index];
  return hits
    .slice(0, index)
    .filter(
      (other) =>
        other.sessionId === hit?.sessionId &&
        other.kind === hit.kind &&
        other.at === hit.at &&
        other.excerpt === hit.excerpt,
    ).length;
}

/** Shows the hit's session with find at its message. */
function openHit({ desk, close }: SearchProps, hits: TranscriptHit[], index: number) {
  const hit = hits[index];
  close();
  if (hit && desk.openHit(hit, alikeBefore(hits, index))) {
    dispatch("thread.find");
  }
}

export function TranscriptSearch(props: SearchProps) {
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const text = query.trim();
  const { hits, error, query: searched } = useHits(props.desk, text);
  const selected = Math.min(index, hits.length - 1);
  const stale = searched !== text;
  const open = (at: number) => openHit(props, hits, at);
  const list = { hits, stale, selected, setIndex, open };
  return (
    <>
      <label>
        <Icon name="search" />
        <input
          role="combobox"
          aria-label="search transcripts"
          aria-expanded="true"
          aria-controls="hits"
          aria-activedescendant={selected < 0 ? undefined : `hit-${selected}`}
          spellCheck={false}
          autoComplete="off"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setIndex(0);
          }}
          onKeyDown={(event) => navigate(event, list)}
        />
        <output>{!stale && text.length >= MIN_QUERY ? hits.length : ""}</output>
      </label>
      <Hits {...list} />
      {error && <p className="failed">{error}</p>}
    </>
  );
}
