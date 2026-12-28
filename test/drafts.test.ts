import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { SESSION_BACKGROUNDS } from "../src/core/config.ts";
import { listFiles } from "../src/core/files.ts";
import { type DraftPatch, type DraftStore, draftStore } from "../src/native/categories.ts";
import {
  addAttachment,
  type DraftLimits,
  EMPTY_DRAFT,
  formatMarker,
  prepareSend,
  removeAttachment,
  type SavedDraft,
  savedDrafts,
  syncAttachments,
} from "../src/shared/drafts.ts";
import { footerStats } from "../src/shared/format.ts";
import { applyMention, fileMatches, mentionAt, MentionFiles } from "../src/shared/mentions.ts";
import {
  editSlot,
  failSend,
  finishSend,
  NOBODY,
  type Outgoing,
  park,
  recallLine,
  sessionDrafts,
  slotText,
  startSend,
} from "../src/tui/composer.ts";
import { DraftSync } from "../src/tui/draft-sync.ts";
import { tuiPersistence } from "../src/tui/persist.ts";
import {
  categoryId,
  categoryOf,
  editDraft,
  enhanceDraft,
  initialState,
  orphanDraft,
  renameCategory,
  selectDraft,
  settleDraft,
  storeOf,
  takeDraft,
  type TuiState,
  undoEnhancement,
} from "../src/tui/state.ts";
import type { SessionInfo } from "../src/types.ts";
import { tempHome } from "./tui-harness.ts";

const shot = {
  kind: "image",
  name: "shot.png",
  path: "/one/shot.png",
  preview: "data:image/png;base64,abc",
} as const;
const file = { kind: "file", name: "a b.ts", path: "/src/a b.ts" } as const;

test("mentions complete only the word at the caret and preserve the rest of the draft", () => {
  expect(mentionAt("a@b", 3)).toBeNull();
  expect(mentionAt("model@high", 10)).toBeNull();
  const text = "read\n@sr next";
  const mention = mentionAt(text, 8)!;
  expect(mention.prefix).toBe("sr");
  expect(applyMention(text, mention, "src/app.ts")).toEqual({
    text: "read\n@src/app.ts next",
    cursor: 17,
  });
  expect(mentionAt("read @", 6)?.prefix).toBe("");
  expect(mentionAt("read @a ", 8)).toBeNull();
});

test("path and basename prefixes outrank fuzzy matches and the list is bounded", () => {
  expect(fileMatches(["demo/something-red", "lib/Src.ts", "src/a", "other"], "sr")).toEqual([
    "src/a",
    "lib/Src.ts",
    "demo/something-red",
  ]);
  expect(
    fileMatches(
      Array.from({ length: 20 }, (_, i) => String(i)),
      "",
    ),
  ).toHaveLength(12);
});

test("mixed attachments reach the provider as paths and images without damaging whitespace", () => {
  expect(formatMarker("image", 1, shot.name)).toBe("[Image #1: shot.png]");
  const draft = addAttachment(
    addAttachment({ text: "review\n  this", attachments: [] }, shot),
    file,
  );
  expect(draft.text).toBe("review\n  this [Image #1: shot.png] [File #1: a b.ts]");
  expect(prepareSend(draft)).toEqual({ text: "review\n  this /src/a b.ts", images: [shot.path] });
  expect(prepareSend(removeAttachment(draft, file))).toEqual({
    text: "review\n  this",
    images: [shot.path],
  });
  const inline = addAttachment({ text: "look", attachments: [] }, shot);
  expect(prepareSend(syncAttachments(inline, inline.text + "here")).text).toBe("look here");
  expect(syncAttachments(draft, "review")).toEqual({ text: "review", attachments: [] });
});

test("deleting an earlier token keeps the correct same-name image, even after reload", () => {
  const other = { ...shot, path: "/two/shot.png" };
  const draft = addAttachment(addAttachment(EMPTY_DRAFT, shot), other);
  const edited = syncAttachments(draft, "[Image #2: shot.png]");
  expect(prepareSend(edited)).toEqual({ text: "", images: [other.path] });
  expect(syncAttachments(edited, edited.text.slice(0, -1))).toEqual(EMPTY_DRAFT);
  expect(prepareSend(addAttachment(edited, shot)).images).toEqual([other.path, shot.path]);
});

test("only nonempty drafts persist, without previews, and a restored attachment still sends", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "pan-drafts-"));
  try {
    const drafts = savedDrafts({ a: addAttachment(EMPTY_DRAFT, shot), b: EMPTY_DRAFT });
    const tui = await tuiPersistence(cwd);
    await tui.saveStore({ ...tui.store, drafts });
    const { store } = await tuiPersistence(cwd);
    expect(Object.keys(store.drafts!)).toEqual(["a"]);
    expect(JSON.stringify(store)).not.toContain("base64");
    expect(prepareSend(store.drafts!["a"]!).images).toEqual([shot.path]);
  } finally {
    await rm(cwd, { recursive: true });
  }
});

test("file listing respects git ignores and returns sorted cwd-relative paths inside and outside git", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "pan-files-"));
  try {
    for (const name of ["pkg/z.ts", "pkg/a b.ts", "pkg/node_modules/a", "other"]) {
      await Bun.write(path.join(cwd, name), "");
    }
    expect(await listFiles(cwd)).toEqual(["other", "pkg/a b.ts", "pkg/z.ts"]);
    await Bun.write(path.join(cwd, ".gitignore"), "node_modules/\n*.tmp\n");
    await Bun.write(path.join(cwd, "pkg/no.tmp"), "");
    expect(Bun.spawnSync(["git", "init", "-q"], { cwd }).exitCode).toBe(0);
    expect(Bun.spawnSync(["git", "add", "pkg/z.ts"], { cwd }).exitCode).toBe(0);
    expect(await listFiles(path.join(cwd, "pkg"))).toEqual(["a b.ts", "z.ts"]);
  } finally {
    await rm(cwd, { recursive: true });
  }
});

test("file listing outside git skips folders it cannot read", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "pan-files-"));
  try {
    for (const name of ["locked/secret.ts", "open/a.ts", "top.ts"]) {
      await Bun.write(path.join(cwd, name), "");
    }
    await chmod(path.join(cwd, "locked"), 0o000);
    expect(await listFiles(cwd)).toEqual(["open/a.ts", "top.ts"]);
  } finally {
    await chmod(path.join(cwd, "locked"), 0o700);
    await rm(cwd, { recursive: true });
  }
});

test("footer shows reported telemetry only, with an inclusive cache denominator", () => {
  const usage = {
    usedTokens: 72_000,
    windowTokens: 200_000,
    inputTokens: 72_000,
    cacheReadTokens: 63_360,
    costUsd: 0.14,
  };
  expect(footerStats(usage, 12).map((stat) => stat.text)).toEqual([
    "ctx 36% · 72k",
    "88% cache",
    "$0.14",
    "12ms",
  ]);
  expect(
    footerStats({ usedTokens: 83, windowTokens: null }, null).map((stat) => stat.text),
  ).toEqual(["ctx 83"]);
  expect(footerStats(null, null)).toEqual([]);
});

test("concurrent completions share a listing within each cwd", async () => {
  const calls: string[] = [];
  const api = {
    listFiles: async (cwd: string) => {
      calls.push(cwd);
      return [cwd + ".ts"];
    },
  };
  const files = new MentionFiles();
  const result = await Promise.all(["a", "a", "b", "a"].map(async (cwd) => files.load(api, cwd)));
  expect(result).toEqual([["a.ts"], ["a.ts"], ["b.ts"], ["a.ts"]]);
  expect(calls).toEqual(["a", "b"]);
});

test("completions retry a listing that failed instead of reusing the failure", async () => {
  let calls = 0;
  const api = {
    listFiles: async (cwd: string) => {
      calls += 1;
      if (calls === 1) {
        throw new Error("host unreachable");
      }
      return [cwd + ".ts"];
    },
  };
  const files = new MentionFiles();
  expect(await files.load(api, "a")).toEqual([]);
  expect(await files.load(api, "a")).toEqual(["a.ts"]);
  expect(await files.load(api, "a")).toEqual(["a.ts"]);
  expect(calls).toBe(2);
});

test("saved drafts keep the latest 50 entries within the storage budget", () => {
  const entries = Array.from({ length: 55 }, (_, i) => [
    `id-${i}`,
    { text: String(i), attachments: [] },
  ]);
  const drafts = savedDrafts({
    ...Object.fromEntries(entries),
    oversized: { text: "x".repeat(600_000), attachments: [] },
  });
  expect(Object.keys(drafts)).toHaveLength(50);
  expect(Object.keys(drafts).at(0)).toBe("id-5");
  expect(Object.keys(drafts).at(-1)).toBe("id-54");
});

const written = (text: string) => ({ text, attachments: [] });

type Tui = Awaited<ReturnType<typeof tuiPersistence>>;

async function save({ store, saveStore }: Tui, drafts: Record<string, string>) {
  const entries = Object.entries(drafts).map(([id, text]) => [id, written(text)]);
  await saveStore({ ...store, drafts: Object.fromEntries(entries) });
}

async function onDisk(home: string) {
  const { store } = await tuiPersistence(home);
  return Object.fromEntries(Object.entries(store.drafts ?? {}).map(([id, d]) => [id, d.text]));
}

test("two windows keep each other's drafts, and one sent in a window stays gone", async () => {
  const home = tempHome("drafts-");
  try {
    const [a, b] = [await tuiPersistence(home), await tuiPersistence(home)];
    await save(b, { x: "from b" });
    await save(a, { y: "from a" });
    expect(await onDisk(home)).toEqual({ x: "from b", y: "from a" });
    expect(a.refreshDrafts({ y: written("from a") }).changed).toEqual([["x", written("from b")]]);
    await save(b, {});
    await save(a, { x: "from b", y: "from a, edited" });
    expect(await onDisk(home)).toEqual({ y: "from a, edited" });
    const held = { x: written("from b"), y: written("from a, edited") };
    expect(a.refreshDrafts(held).changed).toEqual([["x", null]]);
  } finally {
    await rm(home, { recursive: true });
  }
});

test("a late send never deletes the newer draft another window wrote", async () => {
  const home = tempHome("drafts-");
  try {
    const first = await tuiPersistence(home);
    await save(first, { x: "sent" });
    const other = await tuiPersistence(home);
    await save(other, { x: "newer" });
    expect(first.refreshDrafts({ x: written("sent, still typing") }).changed).toEqual([]);
    await save(first, {});
    expect(await onDisk(home)).toEqual({ x: "newer" });
    expect(first.refreshDrafts({}).changed).toEqual([["x", written("newer")]]);
  } finally {
    await rm(home, { recursive: true });
  }
});

test("drafts move out of tui.json once, and the shared limits never empty a window", async () => {
  const home = tempHome("drafts-");
  try {
    const legacy = { categorized: true, drafts: { old: written("imported") } };
    await Bun.write(path.join(home, "tui.json"), JSON.stringify(legacy));
    const tui = await tuiPersistence(home);
    expect(tui.store).toMatchObject(legacy);
    const huge = "x".repeat(600_000);
    await save(tui, { old: "imported", huge });
    expect(await onDisk(home)).toEqual({ old: "imported" });
    expect(tui.refreshDrafts({ old: written("imported"), huge: written(huge) }).changed).toEqual(
      [],
    );
    const many = Object.fromEntries(Array.from({ length: 55 }, (_, i) => [`id-${i}`, `${i}`]));
    await save(tui, { old: "imported", ...many });
    expect(Object.keys(await onDisk(home))).toEqual(Object.keys(many).slice(5));
    await tui.saveStore({ ...tui.store, categorized: false });
    expect(await Bun.file(path.join(home, "tui.json")).json()).toEqual({ categorized: false });
  } finally {
    await rm(home, { recursive: true });
  }
});

const SESSIONS = ["codex:a", "codex:b", "codex:c"];
const CATEGORIES = ["x", "y", "z"];
const IDS = [...SESSIONS, ...CATEGORIES.map(categoryId)];
const TIGHT: DraftLimits = { drafts: 3, chars: 250 };

/** mulberry32: the same seed gives the same sequence. */
function randomFrom(seed: number) {
  let a = seed;
  return (below: number) => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
}

/** A word or an image path the user typed, each used once. */
interface Typed {
  window: Window;
  /** what became of it in the window it was typed in */
  fate: "live" | "sent" | "deleted";
  /** another window's user sent or deleted it */
  settledElsewhere: boolean;
  /** whose draft it may be in; null once meant for marked sessions, no session, or taken from the history */
  homes: Set<string> | null;
}

function piecesOf({ text, attachments }: SavedDraft) {
  return [...(text.match(/w\d+\./gu) ?? []), ...attachments.map((a) => a.path)];
}

interface Send {
  out: Outgoing;
  orchestrate: boolean;
  /** written for marked sessions or none */
  broadcast: boolean;
  /** a line taken from the history, so its original may still be a draft */
  copy: boolean;
}

/** One TUI window: the state functions app.ts calls, in its order. */
class Window {
  readonly state: TuiState;
  readonly sends: Send[] = [];
  /** the text ctrl+n would undo */
  enhancedText = "";
  private readonly sync: DraftSync;

  constructor(store: DraftStore) {
    this.sync = new DraftSync(store);
    this.state = initialState({
      cwd: "/",
      permissions: "ask",
      filter: "",
      panchestrator: { profile: "claude", maxAgents: 1, worktree: "none" },
      assistantBorder: true,
      agentOutput: "default",
      midTurn: "queue",
      sessionBackgrounds: SESSION_BACKGROUNDS,
      store: {
        categorized: false,
        categories: {},
        categoryColors: {},
        drafts: this.sync.drafts(),
      },
    });
    this.listAll();
    this.select(SESSIONS[0]!);
  }

  listAll() {
    this.state.sessions = SESSIONS.map((id) => ({ id }) as SessionInfo);
  }

  refresh() {
    const { changed, replaced } = this.sync.refresh(storeOf(this.state).drafts ?? {});
    for (const change of changed) takeDraft(this.state, change);
    for (const draft of replaced) park(this.state, draft);
    settleDraft(this.state);
  }

  flush() {
    this.sync.save(storeOf(this.state).drafts ?? {});
  }

  save() {
    this.flush();
    this.refresh();
  }

  select(id: string) {
    this.refresh();
    selectDraft(this.state, id);
  }

  recalled() {
    return this.state.history.at < this.state.history.lines.length;
  }

  /** As app.ts: only while the composer shows a listed session's text. */
  orphan() {
    const { state } = this;
    const text = slotText(state).text.trim();
    if (state.marked.size || state.focus === "orchestrate" || !text) {
      return;
    }
    orphanDraft(state);
    this.select(SESSIONS.find((id) => state.sessions.some((s) => s.id === id)) ?? IDS.at(-1)!);
  }

  slots() {
    return [...this.state.drafts.values(), slotText(this.state)];
  }

  drafts() {
    return Object.entries(storeOf(this.state).drafts ?? {});
  }

  reachable() {
    const { draft, history, enhanced } = this.state;
    const undo = enhanced ? [enhanced.original] : [];
    return [draft, ...this.slots(), ...history.lines, ...undo].flatMap(piecesOf);
  }
}

class Model {
  readonly typed = new Map<string, Typed>();
  /** per text, the window that sent it as its own */
  readonly sent = new Map<string, Window>();
  /** per text, who made a second copy the sender can't clear: a rename or an undo; null for a limit or the history */
  readonly copies = new Map<string, Set<Window | null>>();
  readonly windows: Window[];
  readonly log: string[] = [];
  private readonly random: ReturnType<typeof randomFrom>;
  private readonly store: DraftStore;
  private stored: string[] = [];
  private count = 0;

  constructor(store: DraftStore, seed: number) {
    this.random = randomFrom(seed);
    this.store = { read: store.read, save: (patch) => this.saveTo(store, patch) };
    this.windows = [new Window(this.store), new Window(this.store)];
  }

  private saveTo(store: DraftStore, patch: DraftPatch) {
    const result = store.save(patch);
    this.stored = [...store.read().values()].flatMap((value) => piecesOf(JSON.parse(value)));
    for (const value of result.dropped.values()) {
      const draft: SavedDraft = JSON.parse(value);
      this.copied(draft.text, null);
      // a limit may drop what no open window holds
      for (const piece of piecesOf(draft)) {
        const typed = this.typed.get(piece)!;
        if (!this.windows.includes(typed.window)) typed.fate = "deleted";
      }
    }
    return result;
  }

  /** Stored, or within reach in an open window. */
  private kept(): Set<string> {
    return new Set([...this.stored, ...this.windows.flatMap((w) => w.reachable())]);
  }

  private copied(text: string, by: Window | null) {
    this.copies.set(text, (this.copies.get(text) ?? new Set()).add(by));
  }

  private note(what: string, w: Window) {
    this.log.push(`${this.windows.indexOf(w)}:${what}`);
  }

  private pick(ids: string[]) {
    return ids[this.random(ids.length)]!;
  }

  private word() {
    this.count += 1;
    return `w${this.count}.`;
  }

  private image() {
    this.count += 1;
    const name = `${this.count}.png`;
    return { kind: "image", name, path: `/${name}` } as const;
  }

  /** Another window's say only counts once the one it was typed in has closed. */
  private settleFate(w: Window, piece: string, fate: Typed["fate"]) {
    const typed = this.typed.get(piece)!;
    if (typed.window !== w) {
      typed.settledElsewhere = true;
    } else if (fate === "sent" || typed.fate === "live") {
      typed.fate = fate;
    }
  }

  /** The user's own change of what the composer shows. */
  private change(w: Window, run: () => void, keepsOld = false) {
    const { state } = w;
    const recalled = w.recalled();
    const old = piecesOf(state.draft);
    const undo = state.enhanced ? piecesOf(state.enhanced.original) : [];
    run();
    const now = piecesOf(state.draft);
    if (state.marked.size > 0 && state.focus !== "orchestrate") {
      expect(state.composing).toBe(NOBODY);
    }
    const homes =
      recalled || state.composing === NOBODY ? null : new Set<string>([state.composing]);
    for (const piece of now) {
      const known = this.typed.get(piece) ?? {
        window: w,
        fate: "live",
        settledElsewhere: false,
        homes,
      };
      const back = known.window === w && known.fate === "deleted";
      this.typed.set(piece, {
        ...known,
        fate: back ? "live" : known.fate,
        homes: homes && known.homes,
      });
    }
    if (!homes) for (const piece of old) this.typed.get(piece)!.homes = null;
    this.discard(w, [...(recalled || keepsOld ? [] : old), ...undo], now);
    this.sent.delete(state.draft.text);
    settleDraft(state);
  }

  private discard(w: Window, pieces: string[], now: string[] = []) {
    for (const piece of pieces.filter((p) => !now.includes(p)))
      this.settleFate(w, piece, "deleted");
  }

  private type(w: Window) {
    const word = this.word();
    this.note(`type ${word}`, w);
    const next = syncAttachments(w.state.draft, `${w.state.draft.text} ${word}`.trim());
    this.change(w, () => editDraft(w.state, next));
  }

  private send(w: Window) {
    const { state } = w;
    const orchestrate = state.focus === "orchestrate";
    // app.ts refuses a second send while one of the same kind waits
    if (!state.draft.text || w.sends.some((send) => send.orchestrate === orchestrate)) {
      return;
    }
    this.note(`send ${state.draft.text}`, w);
    const broadcast = state.composing === NOBODY;
    const { text } = state.draft;
    const again = w.slots().filter((draft) => draft.text === text).length > 1;
    const copy = w.recalled() || (again && state.history.lines.some((line) => line.text === text));
    w.sends.push({ out: startSend(state), orchestrate, broadcast, copy });
  }

  private rename(w: Window) {
    const { state } = w;
    const from = categoryOf(state.selected);
    if (from === null || state.focus === "orchestrate") {
      return;
    }
    const to = this.pick(CATEGORIES);
    this.note(`rename ${from} ${to}`, w);
    if (from !== to) {
      for (const [id, { text }] of w.drafts()) if (id === categoryId(from)) this.copied(text, w);
      for (const { homes } of this.typed.values())
        if (homes?.has(categoryId(from))) homes.add(categoryId(to));
    }
    renameCategory(state, from, to);
    settleDraft(state);
    w.select(categoryId(to));
  }

  /** A window that quits saves first. */
  private close(w: Window) {
    this.note("close", w);
    w.flush();
    this.windows.splice(this.windows.indexOf(w), 1);
    const kept = this.kept();
    // the history and text for marked sessions go with the window
    for (const piece of w.reachable()) {
      const typed = this.typed.get(piece)!;
      if (!this.windows.includes(typed.window) && !kept.has(piece)) typed.fate = "deleted";
    }
  }

  private readonly actions: ((w: Window) => void)[] = [
    (w) => this.type(w),
    (w) => this.type(w),
    (w) => {
      const file = this.image();
      this.note(`image ${file.path}`, w);
      this.change(w, () => editDraft(w.state, addAttachment(w.state.draft, file)));
    },
    (w) => {
      const id = this.pick(IDS);
      const file = this.image();
      this.note(`paste ${file.path} for ${id}`, w);
      if (id === w.state.selected) {
        this.change(w, () => editDraft(w.state, addAttachment(w.state.draft, file)));
        return;
      }
      editSlot(w.state, id, (draft) => addAttachment(draft, file));
      this.typed.set(file.path, {
        window: w,
        fate: "live",
        settledElsewhere: false,
        homes: new Set([id]),
      });
    },
    (w) => {
      this.note("clear", w);
      this.change(w, () => editDraft(w.state, EMPTY_DRAFT));
    },
    (w) => {
      const id = this.pick(SESSIONS);
      this.note(`mark ${id}`, w);
      w.state.marked.add(id);
      settleDraft(w.state);
    },
    (w) => {
      this.note("unmark", w);
      w.state.marked.clear();
      w.refresh();
    },
    (w) => {
      const id = this.pick(IDS);
      this.note(`select ${id}`, w);
      w.select(id);
    },
    (w) => {
      w.state.focus = w.state.focus === "orchestrate" ? "composer" : "orchestrate";
      this.note(w.state.focus, w);
      settleDraft(w.state);
    },
    (w) => {
      const at = w.state.history.at + (this.random(3) === 0 ? 1 : -1);
      this.note(`recall ${at}`, w);
      recallLine(w.state, at);
    },
    (w) => this.send(w),
    (w) => this.reply(w, true),
    (w) => this.reply(w, this.random(2) === 0),
    (w) => {
      this.note("refresh", w);
      w.refresh();
    },
    (w) => {
      this.note("save", w);
      w.save();
    },
    (w) => this.rename(w),
    (w) => {
      if (w.state.draft.text) {
        const word = this.word();
        this.note(`enhance to ${word}`, w);
        const next = syncAttachments(w.state.draft, word);
        this.change(w, () => enhanceDraft(w.state, next), true);
        w.enhancedText = next.text;
      }
    },
    (w) => {
      if (w.state.enhanced) {
        this.note("undo", w);
        const undone = piecesOf(slotText(w.state));
        this.change(w, () => undoEnhancement(w.state));
        this.discard(w, undone, piecesOf(w.state.draft));
        // a line from the history or another window's draft is this window's own copy now
        const { text } = w.state.draft;
        const recalled = w.state.history.lines.some((line) => line.text === text);
        this.copied(text, recalled ? null : w);
      }
    },
    (w) => {
      if (w.state.enhanced) {
        this.note("keep", w);
        this.discard(w, piecesOf(w.state.enhanced.original), piecesOf(w.state.draft));
        w.state.enhanced = null;
      }
    },
    (w) => {
      const id = w.state.selected;
      if (id && SESSIONS.includes(id)) {
        this.note(`${id} leaves the list`, w);
        w.state.sessions = w.state.sessions.filter((session) => session.id !== id);
        w.orphan();
        w.listAll();
        settleDraft(w.state);
      }
    },
    (w) => {
      if (this.windows.length === 1) {
        this.note("another window opens", w);
        this.windows.push(new Window(this.store));
      } else if (this.random(3) === 0) {
        this.type(w);
        this.close(w);
      }
    },
  ];

  private reply(w: Window, ok: boolean) {
    const [send] = w.sends.splice(this.random(w.sends.length || 1), 1);
    if (!send) {
      return;
    }
    const { out, copy } = send;
    const { enhanced } = w.state;
    this.note(`${ok ? "sent" : "failed"} ${out.sent.text}`, w);
    if (ok) {
      finishSend(w.state, out);
      if (!copy) this.sent.set(out.sent.text, w);
      for (const piece of piecesOf(out.sent)) this.settleFate(w, piece, "sent");
      if (enhanced && !w.state.enhanced) this.discard(w, piecesOf(enhanced.original));
    } else {
      failSend(w.state, out);
    }
    settleDraft(w.state);
  }

  step() {
    const w = this.windows[this.random(this.windows.length)]!;
    this.actions[this.random(this.actions.length)]!(w);
    this.check();
  }

  /** Every reply in, every window up to date. */
  finish() {
    for (const w of this.windows) while (w.sends.length) this.reply(w, true);
    for (let i = 0; i < 2; i += 1) for (const w of this.windows) w.save();
    this.check();
    const back = this.windows
      .flatMap((w) => w.slots())
      .map(({ text }) => text)
      .filter((text) => this.sent.has(text))
      .filter((text) => [...(this.copies.get(text) ?? [])].every((w) => w === this.sent.get(text)));
    expect(back).toEqual([]);
  }

  private checkSends(w: Window) {
    const { draft, history } = w.state;
    const held = [draft, ...w.slots(), ...history.lines];
    const owned = [...sessionDrafts(w.state).values()];
    for (const { out, broadcast } of w.sends.filter(({ out: { now } }) => now.text)) {
      expect(held.includes(out.now)).toBe(true);
      expect(broadcast && owned.includes(out.now)).toBe(false);
    }
  }

  /** What was typed in an open window is in its composer, a slot or its history, unless sent or deleted there. */
  private checkReachable(w: Window) {
    const reachable = new Set(w.reachable());
    const lost = [...this.typed].filter(
      ([piece, { window, fate }]) => window === w && fate === "live" && !reachable.has(piece),
    );
    expect(lost.map(([piece]) => piece)).toEqual([]);
  }

  /** What a closed window had saved is stored or in an open window, unless one of those sent or deleted it. */
  private checkClosed() {
    const kept = this.kept();
    const lost = [...this.typed].filter(
      ([piece, { window, fate, settledElsewhere }]) =>
        !this.windows.includes(window) && fate === "live" && !settledElsewhere && !kept.has(piece),
    );
    expect(lost.map(([piece]) => piece)).toEqual([]);
  }

  private check() {
    this.checkClosed();
    for (const w of this.windows) {
      this.checkSends(w);
      this.checkReachable(w);
      const { drafts, composing, marked, selected, focus, outgoing } = w.state;
      expect(drafts.has(composing)).toBe(false);
      if (w.state.enhanced) {
        expect(slotText(w.state).text).toBe(w.enhancedText);
      }
      if (focus !== "orchestrate" && marked.size === 0 && outgoing.size === 0) {
        expect(composing).toBe(selected!);
      }
      const strays = w.drafts().flatMap(([id, draft]) =>
        piecesOf(draft).filter((piece) => {
          const { homes } = this.typed.get(piece)!;
          return homes && !homes.has(id);
        }),
      );
      expect(strays).toEqual([]);
    }
  }
}

const FIRST_SEED = 1;
const SEQUENCES = 1000;
/** rare finds from longer runs */
const FOUND = [1031, 18_216, 1_110_086, 1_200_498];
const SEEDS = [...FOUND, ...Array.from({ length: SEQUENCES }, (_, i) => FIRST_SEED + i)];
const STEPS = 60;

test("random use of two windows never loses, resurrects or misplaces a draft", async () => {
  const home = tempHome("drafts-");
  try {
    const stores = [await draftStore(home), await draftStore(home, TIGHT)];
    for (const seed of SEEDS) {
      const store = stores[seed % stores.length]!;
      store.save({ put: [], remove: [...store.read()] });
      const model = new Model(store, seed);
      try {
        for (let i = 0; i < STEPS; i += 1) model.step();
        model.finish();
      } catch (error) {
        throw new Error(`seed ${seed}\n${model.log.join("\n")}`, { cause: error });
      }
    }
  } finally {
    await rm(home, { recursive: true });
  }
}, 20_000);
