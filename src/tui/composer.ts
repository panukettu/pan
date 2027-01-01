import { afterSend, EMPTY_DRAFT, prepareSend, type SavedDraft } from "../shared/drafts.ts";

/** Slots besides the sessions', whose ids start with a provider or `category:`. */
export const NOBODY = "nobody";
export const NEW = "new";
export const ORCHESTRATE = "orchestrate";
/** a queued message under edit */
export const QUEUED = "queued";

/** Sent lines and unsent text put aside this run, oldest first. */
export interface History {
  lines: SavedDraft[];
  /** the recalled line, which the composer shows; lines.length while it shows its slot's text */
  at: number;
  /** the slot's text while a line is recalled */
  draft: SavedDraft;
}

/** Text on its way to the host. */
export interface Outgoing {
  sent: SavedDraft;
  /** the same text with the edits made since */
  now: SavedDraft;
  /** its slot was taken by another text, so only the history has it */
  parked: boolean;
}

/** Every text is in one slot: a session's, a launch mode's, or nobody's (written for marked sessions or none). */
export interface ComposerState {
  /** what the composer shows: its slot's text or a recalled line */
  draft: SavedDraft;
  /** the slot the composer shows */
  composing: string;
  /** the other slots' texts */
  drafts: Map<string, SavedDraft>;
  /** the slot to go back to from a launch mode */
  resume: string;
  outgoing: Set<Outgoing>;
  history: History;
  /** the composer's text is an enhancement of `original`, until it is kept, edited or undone */
  enhanced: { original: SavedDraft } | null;
}

export function initialComposer(drafts: Record<string, SavedDraft>): ComposerState {
  return {
    draft: EMPTY_DRAFT,
    composing: NOBODY,
    drafts: new Map(Object.entries(drafts)),
    resume: NOBODY,
    outgoing: new Set(),
    history: { lines: [], at: 0, draft: EMPTY_DRAFT },
    enhanced: null,
  };
}

function isRecalled({ history }: ComposerState) {
  return history.at < history.lines.length;
}

/** The composer's own text, which a recalled line only covers. */
export function slotText(c: ComposerState) {
  return isRecalled(c) ? c.history.draft : c.draft;
}

function setSlotText(c: ComposerState, draft: SavedDraft) {
  if (isRecalled(c)) {
    c.history.draft = draft;
  } else {
    c.draft = draft;
  }
}

function endRecall(c: ComposerState) {
  c.draft = slotText(c);
  c.history.at = c.history.lines.length;
  c.history.draft = EMPTY_DRAFT;
}

function textIn(c: ComposerState, slot: string) {
  return slot === c.composing ? slotText(c) : (c.drafts.get(slot) ?? EMPTY_DRAFT);
}

function setText(c: ComposerState, slot: string, draft: SavedDraft) {
  if (slot === c.composing) {
    setSlotText(c, draft);
  } else {
    store(c, slot, draft);
  }
}

function store(c: ComposerState, slot: string, draft: SavedDraft) {
  c.drafts.delete(slot);
  if (draft.text) {
    c.drafts.set(slot, draft);
  }
}

function sameDraft(a: SavedDraft | undefined, b: SavedDraft) {
  return a?.text === b.text && Bun.deepEquals(a.attachments, b.attachments);
}

/** A recalled line stays shown. */
function setLines(c: ComposerState, lines: SavedDraft[]) {
  const shown = isRecalled(c) ? c.draft : null;
  c.history.lines = lines;
  c.history.at = shown ? lines.indexOf(shown) : lines.length;
}

/** Keeps a line for recall; a repeat of the last one is kept once. */
export function remember(c: ComposerState, line: SavedDraft) {
  if (line.text.trim() && !sameDraft(c.history.lines.at(-1), line)) {
    setLines(c, [...c.history.lines, line]);
  }
}

/** A draft as sent: file paths in place of their tokens, images left out. */
export function sentLine(draft: SavedDraft): SavedDraft {
  return { text: prepareSend(draft).text.trim(), attachments: [] };
}

function sendOf(c: ComposerState, draft: SavedDraft) {
  return [...c.outgoing].find(({ now }) => now === draft);
}

/** Text losing its slot goes to the history whole; one on its way stays there until the host has it. */
export function park(c: ComposerState, draft: SavedDraft) {
  const out = sendOf(c, draft);
  if (out && draft.text) {
    out.parked = true;
    setLines(c, [...c.history.lines, draft]);
  } else {
    remember(c, draft);
  }
}

/** The enhancement lost its place in the composer, so undoing it is off. */
function dropEnhancement(c: ComposerState) {
  if (c.enhanced) {
    park(c, c.enhanced.original);
    c.enhanced = null;
  }
}

function openSlot(c: ComposerState, slot: string) {
  dropEnhancement(c);
  endRecall(c);
  c.draft = c.drafts.get(slot) ?? EMPTY_DRAFT;
  c.drafts.delete(slot);
  c.composing = slot;
}

function closeSlot(c: ComposerState) {
  if (c.composing === NOBODY) {
    park(c, slotText(c));
  } else {
    store(c, c.composing, slotText(c));
  }
}

export function isLaunch(slot: string | null) {
  return slot === NEW || slot === ORCHESTRATE;
}

function switchMode(c: ComposerState, slot: string | null) {
  if (!isLaunch(c.composing)) {
    c.resume = c.composing;
  }
  store(c, c.composing, slotText(c));
  openSlot(c, isLaunch(slot) ? slot : c.resume);
}

/** Nobody's text becomes the slot's when that has none, unless it is on its way to the host. */
function moveTo(c: ComposerState, slot: string) {
  const text = slotText(c);
  if (c.composing !== NOBODY || !text.text || c.drafts.has(slot)) {
    closeSlot(c);
    openSlot(c, slot);
  } else if (!sendOf(c, text)) {
    c.composing = slot;
  }
}

/** Points the composer at `slot`; null keeps the text it has, whosever it is. */
export function settle(c: ComposerState, slot: string | null) {
  if (slot !== c.composing && (isLaunch(slot) || isLaunch(c.composing))) {
    switchMode(c, slot);
  }
  const next = slot ?? (slotText(c).text ? c.composing : NOBODY);
  if (next !== c.composing) {
    moveTo(c, next);
  }
}

/** An edited recalled line becomes the slot's text; the text it covered goes to the history. */
export function edit(c: ComposerState, next: SavedDraft, marked: boolean) {
  if (isRecalled(c)) {
    const covered = c.history.draft;
    endRecall(c);
    park(c, covered);
  } else {
    follow(c, c.draft, next);
  }
  if (marked && !isLaunch(c.composing)) {
    c.composing = NOBODY;
  }
  c.draft = next;
  c.enhanced = null;
}

export function enhance(c: ComposerState, next: SavedDraft, marked: boolean) {
  const original = c.draft;
  edit(c, next, marked);
  c.enhanced = { original };
}

/** A recalled line only covers the enhanced text, so it goes. */
export function undoEnhanced(c: ComposerState, marked: boolean) {
  if (c.enhanced) {
    endRecall(c);
    edit(c, c.enhanced.original, marked);
  }
}

/** Once emptied, what is typed next is new text. */
function follow(c: ComposerState, from: SavedDraft, to: SavedDraft) {
  for (const out of c.outgoing) {
    out.now = from.text && out.now === from ? to : out.now;
  }
}

/** Edits another slot's text, or the composer's when it shows that slot. */
export function editSlot(
  c: ComposerState,
  slot: string,
  change: (draft: SavedDraft) => SavedDraft,
) {
  const old = textIn(c, slot);
  const next = change(old);
  follow(c, old, next);
  if (slot === c.composing) {
    dropEnhancement(c);
  }
  setText(c, slot, next);
}

/** Whether nothing of `old` is missing from `next`, as when another window typed on. */
function continues(next: SavedDraft, old: SavedDraft) {
  const paths = new Set(next.attachments.map(({ path }) => path));
  return next.text.startsWith(old.text) && old.attachments.every(({ path }) => paths.has(path));
}

/** Another window replaced the slot's text or removed it: what is displaced here goes to the history. */
export function replaceSlot(c: ComposerState, slot: string, draft: SavedDraft) {
  const old = textIn(c, slot);
  if (sendOf(c, old) || !continues(draft, old)) {
    park(c, old);
  }
  if (slot === c.composing) {
    dropEnhancement(c);
  }
  setText(c, slot, draft);
}

/** Joining a slot that has text keeps that text; the renamed one's goes to the history. */
export function renameSlot(c: ComposerState, from: string, to: string) {
  if (from === to) {
    return;
  }
  const [source, target] = [textIn(c, from), textIn(c, to)];
  if (target.text) {
    replaceSlot(c, from, EMPTY_DRAFT);
  }
  c.drafts.delete(from);
  c.drafts.delete(to);
  c.composing = c.composing === from ? to : c.composing;
  c.resume = c.resume === from ? to : c.resume;
  setText(c, to, target.text ? target : source);
}

/** Shows line `index`, or past the newest the slot's text; false when it is shown already. */
export function recallLine(c: ComposerState, index: number) {
  const { history } = c;
  const at = Math.max(0, Math.min(history.lines.length, index));
  if (at === history.at) {
    return false;
  }
  const covered = slotText(c);
  history.at = at;
  history.draft = isRecalled(c) ? covered : EMPTY_DRAFT;
  c.draft = history.lines[at] ?? covered;
  return true;
}

export function startSend(c: ComposerState): Outgoing {
  const out = { sent: c.draft, now: c.draft, parked: false };
  c.outgoing.add(out);
  return out;
}

/** A launch leaves its slot immediately. Its draft stays in flight until the host replies. */
export function takeSend(c: ComposerState, out: Outgoing) {
  if (isRecalled(c)) {
    endRecall(c);
  } else {
    replaceText(c, out.sent, EMPTY_DRAFT);
  }
}

export function restoreSend(c: ComposerState, out: Outgoing) {
  failSend(c, out);
  if (c.draft.text) {
    park(c, out.sent);
  } else {
    edit(c, out.sent, false);
  }
}

/** Without an answer the text stays where it is. */
export function failSend(c: ComposerState, out: Outgoing) {
  c.outgoing.delete(out);
}

/** Takes a line out of the history, unless it was sent again from there. */
function unpark(c: ComposerState, line: SavedDraft, rest: SavedDraft) {
  const again = sendOf(c, line);
  if (again) {
    again.parked = true;
    return;
  }
  const kept = rest.text ? [rest] : [];
  setLines(
    c,
    c.history.lines.flatMap((other) => (other === line ? kept : [other])),
  );
}

/** The host has the text: it goes from wherever it is, edits made since stay. */
export function finishSend(c: ComposerState, out: Outgoing) {
  const { now, sent, parked } = out;
  c.outgoing.delete(out);
  if (isRecalled(c) && c.draft === now) {
    endRecall(c);
  }
  const rest = afterSend(now, sent);
  if (parked) {
    unpark(c, now, rest);
  }
  replaceText(c, now, rest);
  remember(c, sentLine(sent));
}

function replaceText(c: ComposerState, from: SavedDraft, to: SavedDraft) {
  if (from.text && slotText(c) === from) {
    setSlotText(c, to);
    c.enhanced = null;
  }
  const slot = c.drafts.entries().find(([, draft]) => draft === from)?.[0];
  if (slot) {
    store(c, slot, to);
  }
}

/** Every session's unsent text. */
export function sessionDrafts(c: ComposerState) {
  const drafts = new Map([...c.drafts, [c.composing, slotText(c)]]);
  drafts.delete(NOBODY);
  drafts.delete(ORCHESTRATE);
  drafts.delete(NEW);
  drafts.delete(QUEUED);
  return drafts;
}
