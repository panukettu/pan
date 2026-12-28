import { colorMode, EscapeFilter, painter, stripTerminalEscapes } from "../shared/ansi.ts";
import { PROVIDER_COLOR } from "../shared/format.ts";
import { isProvider } from "../shared/modes.ts";
import type { Item, PanClient, PanEvent, SessionDetail, Style } from "../types.ts";
import { itemText, promptText, transcriptLines } from "./output.ts";

type ConnectionEvent = Extract<PanEvent, { type: "connection" }>;
type DeltaEvent = Extract<PanEvent, { type: "delta" }>;
type ItemEvent = Extract<PanEvent, { type: "item" | "delta" }>;

/** A bounded watch stops waiting for a host that stays unreachable this long. */
const RECONNECT_GIVE_UP_MS = 30_000;
/** How much of the native id a line prefix shows: the shortest id prefix the CLI accepts. */
const SHORT_ID = 6;

/** The ANSI colors stdout gets. */
export const COLOR = colorMode(process.stdout, process.env);
const paint = painter(COLOR);

export function out(line = "") {
  process.stdout.write(`${line}\n`);
}

function sessionOf(event: PanEvent) {
  if ("sessionId" in event) {
    return event.sessionId;
  }
  if (event.type === "session") {
    return event.session.id;
  }
  return event.type === "prompt" ? event.prompt.sessionId : "";
}

/** What the watch has written so far. */
interface Printer {
  /** Item kinds by id: a delta doesn't say whether it is reply text or reasoning. */
  kinds: Map<string, Item["kind"]>;
  /** Assistant items whose text is on screen (streamed, or in a snapshot): their final `item` isn't printed again. */
  shown: Set<string>;
  /** The last write ended a line. */
  atLineStart: boolean;
  /** Several sessions: lines are prefixed with their session, and streamed text is held until it ends a line. */
  multi: boolean;
  /** Profiles by session id, from `session` events. */
  profiles: Map<string, string>;
  /** Each session's streamed text that hasn't ended a line yet (several sessions only). */
  partial: Map<string, string>;
  /** Per-item escape filter so sequences split across delta chunks stay stripped. */
  filters: Map<string, EscapeFilter>;
}

function write(printer: Printer, text: string) {
  if (text) {
    process.stdout.write(text);
    printer.atLineStart = text.endsWith("\n");
  }
}

/** Whole lines, on a line of their own: streamed text that didn't end its line is ended first. */
function line(printer: Printer, text: string) {
  write(printer, `${printer.atLineStart ? "" : "\n"}${text}\n`);
}

/** `profile · 3f2a1b │ `: the session a line of a several-session watch is from. */
function prefix(printer: Printer, sessionId: string) {
  const at = sessionId.indexOf(":");
  const provider = sessionId.slice(0, at);
  const color: Style[] = isProvider(provider) ? [PROVIDER_COLOR[provider]] : [];
  const name = printer.profiles.get(sessionId) ?? provider;
  const short = sessionId.slice(at + 1, at + 1 + SHORT_ID);
  return `${paint(name, ...color)}${paint(` · ${short} │`, "dim")} `;
}

function prefixed(printer: Printer, sessionId: string, lines: string[]) {
  for (const each of lines) {
    line(printer, `${prefix(printer, sessionId)}${each}`);
  }
}

function endPartial(printer: Printer, sessionId: string) {
  const rest = printer.partial.get(sessionId);
  printer.partial.delete(sessionId);
  if (rest) {
    prefixed(printer, sessionId, [rest]);
  }
}

/** A session's lines; with several sessions, prefixed and after that session's unfinished streamed line. */
function print(printer: Printer, sessionId: string, text: string) {
  if (!printer.multi) {
    line(printer, text);
    return;
  }
  endPartial(printer, sessionId);
  prefixed(printer, sessionId, text.split("\n"));
}

/**
 * Reply text as it streams. With several sessions it is printed a whole line at a time: sessions stream at once, so
 * switching at every delta would interleave them a few characters at a time.
 */
function stream(printer: Printer, sessionId: string, text: string) {
  if (!printer.multi) {
    write(printer, text);
    return;
  }
  const lines = `${printer.partial.get(sessionId) ?? ""}${text}`.split("\n");
  printer.partial.set(sessionId, lines.pop() ?? "");
  prefixed(printer, sessionId, lines);
}

function printItem(printer: Printer, sessionId: string, item: Item) {
  printer.kinds.set(item.id, item.kind);
  if (printer.shown.has(item.id) || (item.kind === "assistant" && !item.text)) {
    return;
  }
  const text = itemText(item, COLOR);
  if (text) {
    print(printer, sessionId, text);
  }
}

function filterFor(printer: Printer, itemId: string) {
  const existing = printer.filters.get(itemId);
  if (existing) {
    return existing;
  }
  const created = new EscapeFilter();
  printer.filters.set(itemId, created);
  return created;
}

/** Only reply text streams: reasoning stays out, as do deltas of items the watch never saw start. */
function printDelta(printer: Printer, event: DeltaEvent) {
  if (printer.kinds.get(event.itemId) === "assistant") {
    printer.shown.add(event.itemId);
    const clean = filterFor(printer, event.itemId).push(event.text);
    if (clean) {
      stream(printer, event.sessionId, clean);
    }
  }
}

function turnEnd(sessionId: string, error: string | null) {
  return `\n${paint(`— ${sessionId} turn ended`, "dim")}${error ? paint(`: ${stripTerminalEscapes(error)}`, "red") : ""}`;
}

function printEvent(printer: Printer, event: PanEvent) {
  if (event.type === "session") {
    printer.profiles.set(event.session.id, event.session.profile);
  }
  if (event.type === "delta") {
    printDelta(printer, event);
  }
  if (event.type === "item") {
    printItem(printer, event.sessionId, event.item);
  }
  if (event.type === "prompt") {
    print(printer, event.prompt.sessionId, promptText(event.prompt, COLOR));
  }
  if (event.type === "turn" && event.phase === "ended") {
    print(printer, event.sessionId, turnEnd(event.sessionId, event.error));
  }
}

/** An item rebuilt from backlog events; `item` stays null while only deltas were seen (their text is `tail`). */
interface Replay {
  item: Item | null;
  tail: string;
  /** its backlog events since it last equaled its snapshot */
  events: PanEvent[];
}

function replayed(replay: Replay, event: ItemEvent): Replay {
  const events = [...replay.events, event];
  if (event.type === "item") {
    return { item: event.item, tail: "", events };
  }
  const { item } = replay;
  if (!item) {
    return { item: null, tail: replay.tail + event.text, events };
  }
  return {
    item: item.kind === "tool" ? item : { ...item, text: item.text + event.text },
    tail: "",
    events,
  };
}

function equals(replay: Replay, snap: Item) {
  if (replay.item?.kind === "user" && snap.kind === "user") {
    return replay.item.text === snap.text;
  }
  if (replay.item) {
    return Bun.deepEquals(replay.item, snap);
  }
  return snap.kind !== "tool" && snap.text.endsWith(replay.tail);
}

function isItemEvent(event: PanEvent): event is ItemEvent {
  return event.type === "item" || event.type === "delta";
}

/** Replay one event onto its snapshot item; once the item equals the snapshot, its events so far are shown. */
function replayOnto(
  snap: Item,
  event: ItemEvent,
  replays: Map<string, Replay>,
  shown: Set<PanEvent>,
) {
  const replay = replayed(replays.get(snap.id) ?? { item: null, tail: "", events: [] }, event);
  if (!equals(replay, snap)) {
    replays.set(snap.id, replay);
    return;
  }
  for (const each of replay.events) {
    shown.add(each);
  }
  replays.set(snap.id, { ...replay, events: [] });
}

/**
 * The backlog events a snapshot already shows: per item, those up to the last one after which the item equals its
 * snapshot (deltas seen before any `item` event match when the snapshot's text ends with them), and the prompts it
 * lists.
 */
function inSnapshot(snapshot: SessionDetail, backlog: PanEvent[]) {
  const items = new Map(snapshot.items.map((item) => [item.id, item]));
  const listed = new Set(snapshot.prompts.map((p) => p.id));
  const replays = new Map<string, Replay>();
  const shown = new Set(backlog.filter((e) => e.type === "prompt" && listed.has(e.prompt.id)));
  for (const event of backlog.filter(isItemEvent)) {
    const id = event.type === "item" ? event.item.id : event.itemId;
    const snap = event.sessionId === snapshot.session.id ? items.get(id) : undefined;
    if (snap) {
      replayOnto(snap, event, replays, shown);
    }
  }
  return shown;
}

/** Learn the snapshot's items; return the backlog events it already shows. */
function seed(printer: Printer, snapshot: SessionDetail, backlog: PanEvent[]) {
  for (const item of snapshot.items) {
    printer.kinds.set(item.id, item.kind);
    if (item.kind === "assistant" && item.text) {
      printer.shown.add(item.id);
    }
  }
  return inSnapshot(snapshot, backlog);
}

export interface Watch {
  /**
   * Start filtering on these session ids; events seen before this call are replayed, except those the snapshot
   * (already printed) shows.
   */
  track: (ids: string[], snapshot?: SessionDetail) => void;
  /** Resolves once every tracked session finished a turn (never with follow). */
  done: Promise<undefined>;
}

interface WatchState {
  ids: Set<string> | null;
  pending: Set<string>;
  backlog: PanEvent[];
  printer: Printer;
  follow: boolean;
  giveUp: ReturnType<typeof setTimeout> | undefined;
  finish: () => void;
}

function handle(state: WatchState, event: PanEvent) {
  if (!state.ids?.has(sessionOf(event))) {
    return;
  }
  printEvent(state.printer, event);
  if (event.type !== "turn" || event.phase !== "ended") {
    return;
  }
  state.pending.delete(event.sessionId);
  if (!state.follow) {
    endBounded(state, event.error);
  }
}

/** A bounded watch fails when a watched turn did, and ends once every watched turn has. */
function endBounded(state: WatchState, error: string | null) {
  if (error) {
    process.exitCode = 1;
  }
  if (state.pending.size === 0) {
    state.finish();
  }
}

function track(state: WatchState, ids: string[], snapshot?: SessionDetail) {
  state.ids = new Set(ids);
  state.pending = new Set(ids);
  state.printer.multi = ids.length > 1;
  if (!state.follow && ids.length === 0) {
    state.finish();
  }
  const backlog = state.backlog.splice(0);
  const shown = snapshot ? seed(state.printer, snapshot, backlog) : new Set<PanEvent>();
  for (const event of backlog) {
    if (!shown.has(event)) {
      handle(state, event);
    }
  }
}

function fail(state: WatchState, reason: string) {
  for (const id of state.printer.partial.keys()) {
    endPartial(state.printer, id);
  }
  line(state.printer, `\n${paint(`— ${reason}`, "red")}`);
  process.exitCode = 1;
  state.finish();
}

/**
 * A bounded watch waits through reconnects (missed events are replayed), but stops when they were lost or the host
 * stays unreachable: a turn end it never sees would leave it hanging.
 */
function onConnection(state: WatchState, connection: ConnectionEvent) {
  if (connection.state === "disconnected") {
    return fail(state, connection.reason ?? "disconnected from the pan host");
  }
  if (state.follow) {
    return;
  }
  clearTimeout(state.giveUp);
  if (connection.state === "reconnecting") {
    state.giveUp = setTimeout(
      () => fail(state, "the pan host stayed unreachable"),
      RECONNECT_GIVE_UP_MS,
    );
  } else if (connection.resync) {
    fail(state, "events were lost while reconnecting to the pan host");
  }
}

/**
 * Subscribe now, before the action that creates the sessions, so a fast turn can't end unseen; events are
 * buffered until `track` names the ids to stream.
 */
export function startWatch(client: PanClient, follow: boolean): Watch {
  const state: WatchState = {
    ids: null,
    pending: new Set(),
    backlog: [],
    printer: {
      kinds: new Map(),
      shown: new Set(),
      atLineStart: true,
      multi: false,
      profiles: new Map(),
      partial: new Map(),
      filters: new Map(),
    },
    follow,
    giveUp: undefined,
    finish: () => undefined,
  };
  const off = client.subscribe((event) => {
    if (event.type === "connection") {
      return onConnection(state, event);
    }
    return state.ids ? handle(state, event) : state.backlog.push(event);
  });
  const done = new Promise<undefined>((resolve) => {
    state.finish = () => {
      clearTimeout(state.giveUp);
      off();
      resolve(undefined);
    };
  });
  return { track: (ids, snapshot) => track(state, ids, snapshot), done };
}

/** Stream a set of sessions' events until each of them finishes a turn (or forever with follow). */
export async function watch(client: PanClient, ids: string[], follow: boolean) {
  const watcher = startWatch(client, follow);
  watcher.track(ids);
  await watcher.done;
}

/** `show -f`: the transcript, then its live events; subscribed before it is fetched, so none fall in between. */
export async function follow(client: PanClient, id: string) {
  const watcher = startWatch(client, true);
  const detail = await client.detail(id);
  for (const each of transcriptLines(detail, COLOR)) {
    out(each);
  }
  watcher.track([detail.session.id], detail);
  await watcher.done;
}
