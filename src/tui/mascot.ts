import {
  type BoxRenderable,
  CliRenderEvents,
  type CliRenderer,
  type RenderContext,
  RGBA,
  StyledText,
  type TextChunk,
  TextRenderable,
  bg,
  bold,
  fg,
} from "@opentui/core";

import { wire } from "../shared/wire.ts";
import type { PanEvent, PanLocation, SessionInfo } from "../types.ts";
import type { SideSlot, TuiEvent, TuiListener } from "./app.ts";
import { MASCOT_ART, type MascotMood, type MascotVariant } from "./mascot-art.ts";
import { observe, reactionArt } from "./mascot-reactions.ts";
import { isCommand } from "./slash.ts";
import { type Focus, isStartingOrRunning, targets, type TuiState } from "./state.ts";
import { chunk } from "./theme.ts";

export const MASCOT_WIDTH = 20;
const MASCOT_GAP = 1;
export const MASCOT_SLOT = MASCOT_WIDTH + MASCOT_GAP;
export const MASCOT_ROWS = 7;
const MASCOT_MIN_WIDTH = 80;
const MASCOT_MIN_HEIGHT = 22;

export const TURN_CONFUSED_MS = 2 * 60_000;
export const TURN_ANGRY_MS = 5 * 60_000;
export const SLEEPY_MS = 5 * 60_000;
export const ANGRY_FLASH_MS = 3000;
const CONFUSED_FLASH_MS = 3000;
const FAILED_TOOLS_ANGRY = 3;
const AMBIENT_MS = 900;

export interface MascotState {
  engaged: boolean;
  pendingCook: boolean;
  draftQuestions: number;
  confusedUntil: number;
  failedTools: Map<string, Set<string>>;
  angryUntil: Map<string, number>;
  observedTurns: Map<string, number>;
  lastInteract: number;
  lastAction: Map<string, number>;
  mood: MascotMood;
  variant: MascotVariant;
  frame: number;
}

interface MascotHost {
  renderer: CliRenderer;
  row: BoxRenderable;
  /** the end of `row` the mascot takes */
  side: PanLocation;
  state: TuiState;
  subscribe: (listener: TuiListener) => () => void;
}

function mascotSlot(width: number, height: number): SideSlot {
  return width >= MASCOT_MIN_WIDTH && height >= MASCOT_MIN_HEIGHT
    ? { width: MASCOT_SLOT, rows: MASCOT_ROWS }
    : { width: 0, rows: 0 };
}

interface SgrBrush {
  fg: RGBA | null;
  bg: RGBA | null;
  bold: boolean;
}

const CSI = "\x1b[";
const NEW_RE = /^\/new(?:\s|$)/u;
const ORCHESTRATOR_RE = /^\/chestrator(?:\s|$)/u;
const ANGRY_RE = /!{2,}/u;
const ASK_OR_CONSULT_RE = /^\/(?:ask|consult)(?:\s|$)/u;
const TRAILING_WRAP_RE = /["')`\]*_]+$/u;
const WHITESPACE_RE = /\s+/u;
const NUMERIC_ANSWER = /^\d+$/u;

function pickVariant(): MascotVariant {
  const pick = Math.floor(Math.random() * 3);
  return pick === 0 || pick === 1 ? pick : 2;
}

export function initialMascot(): MascotState {
  return {
    engaged: false,
    pendingCook: false,
    draftQuestions: 0,
    confusedUntil: 0,
    failedTools: new Map(),
    angryUntil: new Map(),
    observedTurns: new Map(),
    lastInteract: 0,
    lastAction: new Map(),
    mood: "happy",
    variant: pickVariant(),
    frame: 0,
  };
}

function makeChunk(text: string, brush: SgrBrush): TextChunk {
  let out = chunk(text);
  if (brush.fg) {
    out = fg(brush.fg)(out);
  }
  if (brush.bg) {
    out = bg(brush.bg)(out);
  }
  return brush.bold ? bold(out) : out;
}

function resetBrush(brush: SgrBrush): void {
  brush.fg = null;
  brush.bg = null;
  brush.bold = false;
}

function applyRgb(codes: number[], at: number, brush: SgrBrush, code: number): number {
  if (codes[at + 1] !== 2) {
    return at + 1;
  }
  const color = RGBA.fromInts(codes[at + 2] ?? 0, codes[at + 3] ?? 0, codes[at + 4] ?? 0);
  brush[code === 38 ? "fg" : "bg"] = color;
  return at + 5;
}

function stepSgr(codes: number[], at: number, brush: SgrBrush): number {
  const code = codes[at];
  if (code === 38 || code === 48) {
    return applyRgb(codes, at, brush, code);
  }
  if (code === 0) {
    resetBrush(brush);
  } else if (code === 1) {
    brush.bold = true;
  } else if (code === 39 || code === 49) {
    brush[code === 39 ? "fg" : "bg"] = null;
  }
  return at + 1;
}

function applySgr(codes: number[], brush: SgrBrush): void {
  let i = 0;
  while (i < codes.length) {
    i = stepSgr(codes, i, brush);
  }
}

function pushSlice(chunks: TextChunk[], text: string, brush: SgrBrush): void {
  if (text.length > 0) {
    chunks.push(makeChunk(text, brush));
  }
}

function applySgrSlice(raw: string, brush: SgrBrush): void {
  const codes = raw === "" ? [0] : raw.split(";").map(Number);
  applySgr(codes, brush);
}

function nextSgr(line: string, at: number): readonly [number, number] | null {
  const esc = line.indexOf(CSI, at);
  if (esc === -1) {
    return null;
  }
  const end = line.indexOf("m", esc + CSI.length);
  return end === -1 ? null : [esc, end];
}

function parseAnsiLine(line: string): TextChunk[] {
  const chunks: TextChunk[] = [];
  const brush: SgrBrush = { fg: null, bg: null, bold: false };
  let at = 0;
  while (at < line.length) {
    const hit = nextSgr(line, at);
    if (!hit) {
      pushSlice(chunks, line.slice(at), brush);
      return chunks;
    }
    pushSlice(chunks, line.slice(at, hit[0]), brush);
    applySgrSlice(line.slice(hit[0] + CSI.length, hit[1]), brush);
    at = hit[1] + 1;
  }
  return chunks;
}

function compileFrame(lines: readonly string[]): StyledText {
  const padTop = Math.max(0, MASCOT_ROWS - 1 - lines.length);
  const padded = [...Array<string>(padTop).fill(""), ...lines, ""];
  const chunks = padded.flatMap((line, i) => {
    const parsed = parseAnsiLine(line);
    return i === 0 ? parsed : [chunk("\n"), ...parsed];
  });
  return new StyledText(chunks);
}

type CompiledCache = Record<MascotMood, readonly [StyledText[], StyledText[], StyledText[]]>;

function compileMood(mood: MascotMood): readonly [StyledText[], StyledText[], StyledText[]] {
  const [a, b, c] = MASCOT_ART[mood];
  return [a.frames.map(compileFrame), b.frames.map(compileFrame), c.frames.map(compileFrame)];
}

const COMPILED: CompiledCache = {
  happy: compileMood("happy"),
  confused: compileMood("confused"),
  cooking: compileMood("cooking"),
  angry: compileMood("angry"),
  sleeping: compileMood("sleeping"),
  inspecting: compileMood("inspecting"),
  orchestrating: compileMood("orchestrating"),
  handyman: compileMood("handyman"),
};

function observedStart(state: TuiState, mascot: MascotState, session: SessionInfo) {
  const { id } = session;
  const observed = mascot.observedTurns.get(id);
  const items = state.timelines.get(id)?.items;
  const user = items?.findLast((item) => item.kind === "user" && item.at > 0);
  if (observed !== undefined && (!user || observed <= user.at)) {
    return observed;
  }
  const start = user?.at ?? session.updatedAt;
  mascot.observedTurns.set(id, start);
  return start;
}

function turnStartOf(state: TuiState, mascot: MascotState, id: string) {
  const tracked = state.turns.get(id);
  if (tracked !== undefined) {
    return tracked;
  }
  const session = state.sessions.find((s) => s.id === id);
  if (session && isStartingOrRunning(session)) {
    return observedStart(state, mascot, session);
  }
  mascot.observedTurns.delete(id);
  return undefined;
}

function activeTurnStart(state: TuiState, mascot: MascotState) {
  let earliest: number | undefined;
  for (const id of targets(state)) {
    const started = turnStartOf(state, mascot, id);
    if (started !== undefined && (earliest === undefined || started < earliest)) {
      earliest = started;
    }
  }
  return earliest;
}

function endsWithQuestionMark(text: string): boolean {
  const clean = text.trimEnd().replace(TRAILING_WRAP_RE, "");
  return clean.endsWith("?");
}

function endsWithQuestion(state: TuiState, session: SessionInfo): boolean {
  const items = state.timelines.get(session.id)?.items ?? [];
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (!item || item.kind === "user") {
      return false;
    }
    if (item.kind === "assistant" && item.text.trim()) {
      return endsWithQuestionMark(item.text);
    }
  }
  return endsWithQuestionMark(session.lastMessage);
}

function composerOverride(state: TuiState): MascotMood | null {
  const draft = state.draft.text.trimStart();
  if (ASK_OR_CONSULT_RE.test(draft)) {
    return "confused";
  }
  if (NEW_RE.test(draft)) {
    return "happy";
  }
  return state.focus === "orchestrate" || ORCHESTRATOR_RE.test(draft) ? "orchestrating" : null;
}

interface MoodTiming {
  mood: MascotMood;
  deadline: number | null;
}

function runningMood(start: number, now: number): MoodTiming {
  if (now - start <= TURN_CONFUSED_MS) {
    return { mood: "cooking", deadline: start + TURN_CONFUSED_MS + 1 };
  }
  if (now - start <= TURN_ANGRY_MS) {
    return { mood: "confused", deadline: start + TURN_ANGRY_MS + 1 };
  }
  return { mood: "angry", deadline: null };
}

function idleMood(state: TuiState, mascot: MascotState, now: number): MoodTiming {
  const sessions = targets(state)
    .map((id) => state.sessions.find((s) => s.id === id))
    .filter((s) => s !== undefined);
  let lastAt = mascot.lastInteract;
  for (const session of sessions) {
    lastAt = Math.max(lastAt, session.updatedAt, mascot.lastAction.get(session.id) ?? 0);
  }
  if (now - lastAt > SLEEPY_MS) {
    return { mood: "sleeping", deadline: null };
  }
  const deadline = lastAt + SLEEPY_MS + 1;
  if (state.focus === "list") {
    return { mood: "inspecting", deadline };
  }
  const question = sessions.some((session) => endsWithQuestion(state, session));
  return { mood: question ? "confused" : "happy", deadline };
}

function urgentMood(state: TuiState, mascot: MascotState): MascotMood | null {
  if (state.prompts.length > 0) {
    return "confused";
  }
  if (state.handymanBusy > 0) {
    return "handyman";
  }
  if (mascot.pendingCook) {
    return "cooking";
  }
  return ANGRY_RE.test(state.draft.text) ? "angry" : null;
}

function priorityMood(state: TuiState, mascot: MascotState, now: number): MoodTiming | null {
  const urgent = urgentMood(state, mascot);
  if (urgent) {
    return { mood: urgent, deadline: null };
  }
  if (now < mascot.confusedUntil) {
    return { mood: "confused", deadline: mascot.confusedUntil };
  }
  const mood = composerOverride(state) ?? (mascot.engaged ? null : "happy");
  return mood ? { mood, deadline: null } : null;
}

function moodTiming(state: TuiState, mascot: MascotState, now: number): MoodTiming {
  let until = 0;
  for (const id of targets(state)) {
    until = Math.max(until, mascot.angryUntil.get(id) ?? 0);
  }
  if (until > now) {
    return { mood: "angry", deadline: until };
  }
  const priority = priorityMood(state, mascot, now);
  if (priority) {
    return priority;
  }
  const start = activeTurnStart(state, mascot);
  return start === undefined ? idleMood(state, mascot, now) : runningMood(start, now);
}

export function deriveMascotMood(state: TuiState, mascot: MascotState, now = Date.now()) {
  return moodTiming(state, mascot, now).mood;
}

export function nextMascotDeadline(state: TuiState, mascot: MascotState, now = Date.now()) {
  return moodTiming(state, mascot, now).deadline;
}

function isSlashCook(text: string): boolean {
  const name = text.slice(1).split(WHITESPACE_RE)[0] ?? "";
  if (name === "new" || name === "chestrator") {
    return true;
  }
  return name.length > 0 && !NUMERIC_ANSWER.test(name) && !isCommand(name);
}

function isCookingSubmit(text: string, focus: Focus): boolean {
  const raw = text.trimStart();
  if (focus === "orchestrate" || !raw.startsWith("/") || raw.startsWith("//")) {
    return true;
  }
  return isSlashCook(raw);
}

function syncMascot(mascot: MascotState, next: MascotMood): boolean {
  if (next === mascot.mood) {
    return false;
  }
  mascot.mood = next;
  mascot.variant = pickVariant();
  mascot.frame = 0;
  return true;
}

export function stepMascotFrame(mascot: MascotState): void {
  mascot.frame += 1;
}

export function mascotStyledText(mascot: MascotState): StyledText {
  const { mood, variant, frame } = mascot;
  const { sequence } = MASCOT_ART[mood][variant];
  const compiled = COMPILED[mood][variant];
  const index = sequence ? sequence[frame % sequence.length] : frame % compiled.length;
  const text = index === undefined ? undefined : compiled[index];
  if (!text) {
    throw new RangeError(`Invalid ${mood} animation frame ${frame}`);
  }
  return text;
}

function recordFailedTool(
  mascot: MascotState,
  state: TuiState,
  sessionId: string,
  itemId: string,
  now: number,
): void {
  let failed = mascot.failedTools.get(sessionId);
  if (!failed) {
    failed = new Set<string>();
    mascot.failedTools.set(sessionId, failed);
  }
  if (failed.has(itemId)) {
    return;
  }
  failed.add(itemId);
  if (failed.size >= FAILED_TOOLS_ANGRY && targets(state).includes(sessionId)) {
    mascot.engaged = true;
    mascot.angryUntil.set(sessionId, now + ANGRY_FLASH_MS);
  }
}

function handleTurnEvent(
  mascot: MascotState,
  state: TuiState,
  event: Extract<PanEvent, { type: "turn" }>,
  now: number,
): void {
  mascot.engaged = true;
  mascot.failedTools.delete(event.sessionId);
  mascot.observedTurns.delete(event.sessionId);
  if (targets(state).includes(event.sessionId)) {
    mascot.pendingCook = false;
  }
  if (event.phase === "ended") {
    mascot.lastAction.set(event.sessionId, now);
  }
}

function pruneSessions(mascot: MascotState, state: TuiState) {
  const maps = [mascot.lastAction, mascot.failedTools, mascot.angryUntil, mascot.observedTurns];
  if (maps.every((map) => map.size <= state.sessions.length)) {
    return;
  }
  const live = new Set(state.sessions.map((session) => session.id));
  for (const map of maps) {
    for (const id of map.keys().filter((key) => !live.has(key))) {
      map.delete(id);
    }
  }
}

function onSession(mascot: MascotState, state: TuiState, session: SessionInfo) {
  if (!isStartingOrRunning(session)) {
    mascot.observedTurns.delete(session.id);
  } else if (!state.turns.has(session.id)) {
    observedStart(state, mascot, session);
  }
  pruneSessions(mascot, state);
}

function handlePanEvent(mascot: MascotState, state: TuiState, event: PanEvent, now: number): void {
  if (event.type === "turn") {
    handleTurnEvent(mascot, state, event, now);
  } else if (event.type === "prompt") {
    mascot.engaged = true;
    mascot.pendingCook = false;
  } else if (event.type === "session") {
    onSession(mascot, state, event.session);
  } else if (
    event.type === "item" &&
    event.item.kind === "tool" &&
    event.item.status === "failed"
  ) {
    recordFailedTool(mascot, state, event.sessionId, event.item.id, now);
  }
}

function onDraft(mascot: MascotState, text: string, typed: boolean, now: number) {
  const questions = text.split("?").length - 1;
  if (typed && questions > mascot.draftQuestions) {
    mascot.confusedUntil = now + CONFUSED_FLASH_MS;
  }
  mascot.draftQuestions = questions;
}

export function handleMascotEvent(
  mascot: MascotState,
  state: TuiState,
  event: TuiEvent,
  now = Date.now(),
): void {
  if (event.type === "interact" || event.type === "submit") {
    mascot.lastInteract = now;
    mascot.engaged = true;
  }
  if (event.type === "submit") {
    mascot.pendingCook = isCookingSubmit(event.text, event.focus);
  } else if (event.type === "submitted") {
    mascot.pendingCook = false;
  } else if (event.type === "draft") {
    onDraft(mascot, state.draft.text, event.typed, now);
  } else if (event.type === "pan") {
    handlePanEvent(mascot, state, event.event, now);
  }
}

interface MascotView {
  side: PanLocation;
  state: TuiState;
  mascot: MascotState;
  milestone: ReturnType<typeof observe>;
  widget: TextRenderable;
  suspended: boolean;
  spinning: boolean;
  ambientTimer?: ReturnType<typeof setInterval>;
  deadlineTimer?: ReturnType<typeof setTimeout>;
  deadline: number | null;
}

const reactionFrames = new Map<readonly string[], StyledText>();

function reactionFrame(lines: readonly string[]) {
  const cached = reactionFrames.get(lines);
  if (cached) {
    return cached;
  }
  const frame = compileFrame(lines);
  reactionFrames.set(lines, frame);
  return frame;
}

function paint(view: MascotView, deadline = view.deadline) {
  const reaction = view.state.prompts.length
    ? null
    : reactionArt(view.milestone, view.mascot.mood, Date.now());
  const text = reaction?.lines ? reactionFrame(reaction.lines) : mascotStyledText(view.mascot);
  syncDeadline(view, reaction ? Math.min(deadline ?? Infinity, reaction.deadline) : deadline);
  if (view.widget.content !== text) {
    view.widget.content = text;
  }
}

function advance(view: MascotView) {
  stepMascotFrame(view.mascot);
  paint(view);
}

function syncAmbient(view: MascotView, active: boolean) {
  if (!active && view.ambientTimer) {
    clearInterval(view.ambientTimer);
    delete view.ambientTimer;
  }
  if (active && !view.ambientTimer) {
    view.ambientTimer = setInterval(() => advance(view), AMBIENT_MS);
    view.ambientTimer.unref();
  }
}

function syncDeadline(view: MascotView, deadline: number | null) {
  if (view.deadline === deadline) {
    return;
  }
  if (view.deadlineTimer) {
    clearTimeout(view.deadlineTimer);
    delete view.deadlineTimer;
  }
  view.deadline = deadline;
  if (deadline !== null) {
    view.deadlineTimer = setTimeout(
      () => {
        view.deadline = null;
        refresh(view);
      },
      Math.max(1, deadline - Date.now()),
    );
    view.deadlineTimer.unref();
  }
}

function stopTimers(view: MascotView) {
  syncAmbient(view, false);
  syncDeadline(view, null);
}

function refresh(view: MascotView) {
  if (view.suspended || !view.widget.visible) {
    stopTimers(view);
    return;
  }
  const { mood, deadline } = moodTiming(view.state, view.mascot, Date.now());
  syncMascot(view.mascot, mood);
  paint(view, deadline);
  syncAmbient(view, !view.spinning || activeTurnStart(view.state, view.mascot) === undefined);
}

function onDraw(view: MascotView, event: Extract<TuiEvent, { type: "draw" }>) {
  pruneSessions(view.mascot, view.state);
  const { widget } = view;
  const slot = mascotSlot(event.width, event.height);
  const visible = slot.rows > 0;
  widget.visible = visible;
  widget.width = visible ? MASCOT_WIDTH : 0;
  widget.height = slot.rows;
  widget.marginRight = visible && view.side === "left" ? MASCOT_GAP : 0;
  widget.marginLeft = visible && view.side === "right" ? MASCOT_GAP : 0;
  view.suspended = event.suspended;
  view.spinning = event.spinning;
  refresh(view);
}

function onStateEvent(view: MascotView) {
  if (!view.widget.visible || view.suspended) {
    return;
  }
  const { mood, deadline } = moodTiming(view.state, view.mascot, Date.now());
  syncMascot(view.mascot, mood);
  paint(view, deadline);
}

function onSpin(view: MascotView, count: number) {
  if (
    count % 3 === 0 &&
    view.widget.visible &&
    !view.suspended &&
    activeTurnStart(view.state, view.mascot) !== undefined
  ) {
    advance(view);
  }
}

function onEvent(view: MascotView, event: TuiEvent) {
  view.milestone = observe(view.milestone, view.state, event);
  handleMascotEvent(view.mascot, view.state, event);
  if (event.type === "close") {
    stopTimers(view);
  } else if (event.type === "draw") {
    onDraw(view, event);
  } else if (event.type === "spin") {
    onSpin(view, event.count);
  } else if (event.type === "suspend") {
    view.suspended = event.active;
    refresh(view);
  } else {
    onStateEvent(view);
  }
}

/** Moves the mascot to `row`'s `side` end. */
function dock(view: MascotView, row: BoxRenderable, side: PanLocation) {
  view.widget.parent?.remove(view.widget);
  view.side = side;
  row.add(view.widget, side === "left" ? 0 : undefined);
}

/** The mascot's slot size for a terminal size, and `dock`, which moves it to another row or end. */
export function mountMascot(host: MascotHost) {
  const widget = new TextRenderable(wire<RenderContext>(host.renderer), {
    id: "mascot",
    content: "",
    width: 0,
    height: 0,
    flexShrink: 0,
    wrapMode: "none",
    visible: false,
  });
  const view: MascotView = {
    side: host.side,
    state: host.state,
    mascot: initialMascot(),
    milestone: null,
    widget,
    suspended: false,
    spinning: false,
    deadline: null,
  };
  dock(view, host.row, host.side);
  const unsubscribe = host.subscribe((event) => onEvent(view, event));
  host.renderer.once(CliRenderEvents.DESTROY, () => {
    unsubscribe();
    stopTimers(view);
  });
  return {
    slot: mascotSlot,
    dock: (row: BoxRenderable, side: PanLocation) => dock(view, row, side),
  };
}
