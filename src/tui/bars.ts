import { StyledText, type TextChunk, bold } from "@opentui/core";

import { cells, clipCells, wrapCells } from "../native/cells.ts";
import { queuedLabel } from "../shared/followups.ts";
import { PROVIDER_COLOR, modelName } from "../shared/format.ts";
import { shortCommit } from "../shared/git.ts";
import { parseMarkdown } from "../shared/markdown.ts";
import type {
  BootstrapProject,
  Followups,
  ForkHead,
  PendingPrompt,
  QueuedMessage,
} from "../types.ts";
import { isLaunch } from "./composer.ts";
import type { Command } from "./keybindings.ts";
import { composerOffer, launchCoordinator } from "./launch.ts";
import { wrappedMarkdownRows } from "./md.ts";
import { canSteer, inTurn, pickedMessage, shownQueue } from "./queue.ts";
import { choiceMatches, completeSlash, slashMatches } from "./slash.ts";
import {
  activeReview,
  agentSpec,
  launchAllowedProfiles,
  launchMaxAgents,
  shownPermissions,
  selectedPrompt,
  sessionLabel,
  type Answer,
  type ShellRun,
  type TuiState,
  QUICK_KEYS,
  quickOption,
  waitingElsewhere,
  waitingIds,
} from "./state.ts";
import { TONE, type Tone, chunk, clipRow, over, painted } from "./theme.ts";
import { sourceColor, spinner } from "./view.ts";

/** One terminal row of chunks, no newline. */
export type Row = TextChunk[];

/**
 * Where the prompt bar fits: cells across, rows down; the slash hints only get rows of `spare`, the prompt's header
 * and options may take up to `most`.
 */
export interface BarRoom {
  width: number;
  rows: number;
  spare: number;
  most: number;
}

const NL = "\n";
const GAP = "  ";
const INDENT = "  ";
/** the bar down the left of a prompt's rows */
const RAIL = "▌ ";
const LABEL_CELLS = 32;
/** The narrowest text that cuts nothing: a wide character takes two cells. */
export const READABLE_CELLS = 2;
const DETAIL_ROWS = 3;
const ANSWER_ROWS = 8;
const SHELL_ROWS = 8;
/** queued messages shown, and with the panel open */
const QUEUE_ROWS = 3;
const PANEL_ROWS = 8;
const PICKED_LINES = 4;

function shortcut(state: TuiState, action: Command, label: string) {
  const key = state.bindings.hint(action, state.focus !== "list");
  return key ? `${key} ${label}` : "";
}

function answerKeys(state: TuiState, saved: boolean) {
  const ok = shortcut(state, "prompt.accept", "ok");
  if (!saved) {
    return ok;
  }
  return [
    ok,
    shortcut(state, "prompt.continue", "continue"),
    shortcut(state, "prompt.open", "open"),
  ]
    .filter(Boolean)
    .join("   ");
}

/** The info line under the bar names the session; a question can also be answered in words. */
const PROMPT_TEXT: Record<PendingPrompt["kind"], { mark: string; keys: string }> = {
  permission: { mark: "⚠ run ", keys: "" },
  question: { mark: "? ", keys: "/answer TEXT" },
};

export function widthOf(row: Row) {
  return cells(row.map((c) => c.text).join(""));
}

/** Entries left to right, GAP apart; one that doesn't fit starts the next row. */
function wrap(entries: Row[], width: number): Row[] {
  const rows: Row[] = [];
  let row: Row = [];
  for (const entry of entries) {
    const next = row.length > 0 ? [...row, chunk(GAP), ...entry] : entry;
    if (row.length > 0 && widthOf(next) > width) {
      rows.push(row);
      row = entry;
    } else {
      row = next;
    }
  }
  return row.length > 0 ? [...rows, row] : rows;
}

/** A session's label in its provider's color, at most `max` cells. */
export function labelChunk(state: TuiState, id: string, max: number) {
  const session = state.sessions.find((s) => s.id === id);
  const label = clipCells(sessionLabel(state, id), max);
  return session ? painted(label, PROVIDER_COLOR[session.provider]) : chunk(label);
}

/** The remote host's alias, so an approval always names the machine it runs on. */
function hostChunks(state: TuiState): Row {
  return state.remote ? [TONE.accent.fg(bold(`[${state.remote.alias}] `))] : [];
}

/** With sessions marked the info line names no session, so the asker does. */
function askerRow(state: TuiState, prompt: PendingPrompt, width: number): Row {
  const { mark } = PROMPT_TEXT[prompt.kind];
  const queued = state.prompts.filter((p) => p.sessionId === prompt.sessionId).length - 1;
  const more = queued > 0 ? `  (+${queued} more)` : "";
  const label = labelChunk(state, prompt.sessionId, LABEL_CELLS);
  const who = state.marked.size > 0 ? [chunk(" · "), label] : [];
  const host = hostChunks(state);
  const room = width - cells(mark + more) - widthOf(who) - widthOf(host);
  return [
    ...host,
    TONE.yellow.fg(bold(mark)),
    bold(TONE.cream.fg(clipCells(prompt.title, room))),
    ...who,
    TONE.yellow.fg(more),
  ];
}

/** The first DETAIL_ROWS lines (`rows` when fewer), each clipped to a row; the last one counts the lines left out. */
function detailRows(detail: string, width: number, rows: number): Row[] {
  const lines = detail.split(NL).filter((line) => line.trim());
  const shown = lines.slice(0, Math.max(0, Math.min(DETAIL_ROWS, rows)));
  const hidden = lines.length - shown.length;
  return shown.map((line, i) => {
    const more = hidden > 0 && i === shown.length - 1 ? `  (+${hidden} lines)` : "";
    return [
      chunk(INDENT + clipCells(line, width - INDENT.length - cells(more))),
      TONE.subtle.fg(more),
    ];
  });
}

/** `text` as a key cap: dark on the tone. */
function cap(text: string, tone: Tone) {
  return tone.bg(TONE.night.fg(` ${text} `));
}

/** Numbered options, each with the ctrl key that picks it; then other ways to answer. */
function optionRows(state: TuiState, prompt: PendingPrompt, width: number): Row[] {
  const keys = new Map(
    QUICK_KEYS.map((k) => [
      quickOption(prompt.options, k),
      state.bindings.hint(k === "y" ? "prompt.accept" : "prompt.deny", state.focus !== "list"),
    ]),
  );
  const options = prompt.options.map((o, i): Row => [
    cap(`/${i + 1}`, TONE.yellow),
    chunk(` ${o.label}`),
    TONE.subtle.fg(keys.get(o.id) ? ` ${keys.get(o.id)}` : ""),
  ]);
  const { keys: more } = PROMPT_TEXT[prompt.kind];
  const entries = more ? [...options, [TONE.subtle.fg(more)]] : options;
  return wrap(entries, width - INDENT.length).map((row) => [chunk(INDENT), ...row]);
}

/** Fill the row while preserving each chunk's own background. */
function tinted(row: Row, width: number): Row {
  const pad = chunk(" ".repeat(Math.max(0, width - widthOf(row))));
  return over([...row, pad], TONE.surface);
}

/** The selected session's oldest prompt behind a rail: who asks what, the detail lines `rows` leaves room for, the options. */
function promptBlock(state: TuiState, width: number, rows: number): Row[] {
  const prompt = selectedPrompt(state);
  if (!prompt) {
    return [];
  }
  const inner = width - cells(RAIL);
  const options = optionRows(state, prompt, inner);
  const detail = detailRows(prompt.detail, inner, rows - 1 - options.length);
  const block = [askerRow(state, prompt, inner), ...detail, ...options];
  return block.map((row) => [TONE.yellow.fg(RAIL), ...tinted(row, inner)]);
}

/** `✦ profile question` and `aside`, the question clipped so all fits `width`. */
function answerHead({ question, result }: Answer, tone: Tone, aside: string, width: number): Row {
  const mark = `✦ ${result.profile} `;
  return [
    tone.fg(bold(mark)),
    bold(TONE.cream.fg(clipCells(question, width - cells(mark + aside)))),
    TONE.subtle.fg(aside),
  ];
}

/** Characters that would hide or reorder what is approved show as their code points. */
function printable(text: string) {
  return text.replaceAll(
    /[\p{C}\p{Zl}\p{Zp}]/gu,
    (char) => String.raw`\u{${char.codePointAt(0)?.toString(16)}}`,
  );
}

function forkText({ pr, head, from }: ForkHead) {
  const branch = from ? `, branch ${from.branch} of ${from.owner}/${from.repo}` : "";
  return `runs code from a fork: ${pr.owner}/${pr.repo}#${pr.number} at ${shortCommit(head)}${branch}`;
}

/** Everything approving allows, a line each. */
export function setupText({ repo, path, setup, fork }: BootstrapProject) {
  const lines = [
    ...(fork ? [forkText(fork)] : []),
    repo,
    `from ${path}`,
    ...setup.copy.map((file) => `copy ${file}`),
    ...setup.commands.map((argv) => `run ${JSON.stringify(argv)}`),
  ];
  return lines.map(printable).join(NL);
}

function reviewKeys(state: TuiState, whole: boolean, opened: boolean) {
  const approve = shortcut(state, "prompt.accept", "approve");
  const expand = shortcut(state, "prompt.continue", "show all");
  return [whole || opened ? approve : expand, shortcut(state, "prompt.deny", "cancel")]
    .filter(Boolean)
    .join("   ");
}

function reviewHead(state: TuiState, hidden: number): Row {
  return [
    ...hostChunks(state),
    TONE.yellow.fg(bold("⚠ worktree setup for this and later checkouts")),
    TONE.subtle.fg(hidden ? `  (+${hidden} lines)` : ""),
  ];
}

interface ReviewBlock {
  rows: Row[];
  shown: TuiState["shownReview"];
}

/** Worktree setup behind a rail. What `rows` can't hold opens in the transcript's place before it can be approved. */
function reviewBlock(state: TuiState, width: number, rows: number, most: number): ReviewBlock {
  const review = activeReview(state);
  if (!review || most < 2) {
    return { rows: [], shown: null };
  }
  // the head and the keys take a row each
  const room = Math.max(0, rows - 2);
  const inner = width - cells(RAIL);
  const opened = state.output?.review === review.id;
  const textWidth = inner - INDENT.length;
  const all = lineRows(setupText(review.project), textWidth);
  const whole = textWidth >= READABLE_CELLS && all.length <= room;
  const body = whole || !opened ? all.slice(0, room) : [];
  const block = [
    reviewHead(state, opened ? 0 : all.length - body.length),
    ...body.map((line) => [chunk(INDENT + line)]),
    [chunk(INDENT), TONE.subtle.fg(reviewKeys(state, whole, opened))],
  ];
  return {
    rows: block.map((row) => [TONE.yellow.fg(RAIL), ...tinted(clipRow(row, inner), inner)]),
    shown: { id: review.id, whole },
  };
}

function waitingReviewRows(state: TuiState, width: number): Row[] {
  const waits = state.reviews.length > 0 && !activeReview(state);
  return waits ? [[TONE.orange.fg(bold(clipCells("⚑ worktree setup needs approval", width)))]] : [];
}

interface AnswerRowsCache {
  text: string;
  width: number;
  rows: Row[];
}

/** A run's rows `width` cells wide: its finished lines' grow as chunks land, the rest is wrapped again. */
interface ShellRowsCache {
  width: number;
  /** the output through its last line break */
  done: string;
  doneRows: string[];
  output: string;
  error: string | undefined;
  /** the unfinished line's and the error's */
  restRows: string[];
}

let answerRowsCache: AnswerRowsCache | null = null;
let shellRowsCache: ShellRowsCache | null = null;

function answerMarkdownRows(text: string, width: number): Row[] {
  if (answerRowsCache?.text === text && answerRowsCache.width === width) {
    return answerRowsCache.rows;
  }
  const rows = wrappedMarkdownRows(parseMarkdown(text), width);
  answerRowsCache = { text, width, rows };
  return rows;
}

/**
 * The oldest /ask answer behind a rail: who answered what, the answer in the rows `rows` leaves (the head counts the
 * rest), the keys that dismiss, keep or open it.
 */
function answerBlock(state: TuiState, width: number, rows: number): Row[] {
  const [answer] = state.answers;
  if (!answer) {
    return [];
  }
  const inner = width - cells(RAIL);
  const { result } = answer;
  const tone = result.ok ? TONE.cyan : TONE.red;
  const all = answerMarkdownRows(result.text, inner - INDENT.length);
  // the head and the keys take a row each
  const body = all.slice(0, Math.max(0, Math.min(ANSWER_ROWS, rows - 2)));
  const cut = all.length > body.length ? `  (+${all.length - body.length} lines)` : "";
  const more = state.answers.length > 1 ? `  (+${state.answers.length - 1} more)` : "";
  const keys = clipCells(answerKeys(state, Boolean(result.id)), inner - INDENT.length);
  return [
    answerHead(answer, tone, cut + more, inner),
    ...body.map((row) => [chunk(INDENT), ...row]),
    [chunk(INDENT), TONE.subtle.fg(keys)],
  ].map((row) => [tone.fg(RAIL), ...tinted(row, inner)]);
}

/** How a `!command` ended, or that it still runs. */
export function shellStatus(run: ShellRun) {
  if (run.running) {
    return "running";
  }
  if (run.error) {
    return "error";
  }
  if (run.cancelled) {
    return "cancelled";
  }
  return run.signal ? `signal ${run.signal}` : `exit ${String(run.exitCode)}`;
}

function shellTone(run: ShellRun) {
  if (run.running) {
    return TONE.cyan;
  }
  if (run.cancelled) {
    return TONE.yellow;
  }
  return run.exitCode === 0 && !run.error ? TONE.green : TONE.red;
}

export function shellBody(run: ShellRun) {
  return [run.output.replace(/\n$/u, ""), run.error].filter(Boolean).join(NL);
}

/** The whole run as opt+o opens it: the command, its folder, how it ended, then its output. */
export function shellText(run: ShellRun) {
  const truncated = run.truncated ? " · truncated" : "";
  return [`$ ${run.command}`, run.cwd, `${shellStatus(run)}${truncated}`, "", shellBody(run)].join(
    NL,
  );
}

/** `$ command` (a spinner while it runs) and how it ended, the command clipped so all fits `width`. */
function shellHead(state: TuiState, run: ShellRun, aside: string, width: number): Row {
  const tone = shellTone(run);
  const host = hostChunks(state);
  const mark = run.running ? `${spinner(state.spin)} $ ` : "$ ";
  const status = `  ${shellStatus(run)}`;
  const room = width - widthOf(host) - cells(mark + status + aside);
  return [
    ...host,
    tone.fg(bold(mark)),
    bold(TONE.cream.fg(clipCells(run.command, room))),
    tone.fg(status),
    TONE.subtle.fg(aside),
  ];
}

function lineRows(text: string, width: number) {
  return text
    .replaceAll("\t", GAP)
    .split(NL)
    .flatMap((line) => wrapCells(line, Math.max(1, width)));
}

function shellKeys(state: TuiState, run: ShellRun, hasBody: boolean, inner: number): Row {
  const expand = hasBody ? shortcut(state, "prompt.continue", "expand") : "";
  const done = [shortcut(state, "prompt.accept", "ok"), expand].filter(Boolean).join("   ");
  const keys = run.running ? "esc cancel" : done;
  return [chunk(INDENT), TONE.subtle.fg(clipCells(keys, Math.max(0, inner - INDENT.length)))];
}

/** The finished lines' rows: those of the lines added since `cache` appended to its own. */
function grownRows(cache: ShellRowsCache | null, done: string, width: number) {
  if (!cache?.done || cache.width !== width || !done.startsWith(cache.done)) {
    return done ? lineRows(done.slice(0, -1), width) : [];
  }
  if (done.length > cache.done.length) {
    for (const row of lineRows(done.slice(cache.done.length, -1), width)) {
      cache.doneRows.push(row);
    }
  }
  return cache.doneRows;
}

function shellRows(run: ShellRun, width: number): ShellRowsCache {
  const cache = shellRowsCache;
  if (cache?.width === width && cache.output === run.output && cache.error === run.error) {
    return cache;
  }
  const end = run.output.lastIndexOf(NL) + 1;
  const done = run.output.slice(0, end);
  const tail = run.output.slice(end);
  shellRowsCache = {
    width,
    done,
    doneRows: grownRows(cache, done, width),
    output: run.output,
    error: run.error,
    restRows: [tail, run.error].flatMap((text) => (text ? lineRows(text, width) : [])),
  };
  return shellRowsCache;
}

/** How many rows `shellBody` wraps to, and the last `shown` of them. */
function shellTail(run: ShellRun, width: number, shown: number) {
  const { doneRows, restRows } = shellRows(run, width);
  const head = run.output === NL ? [] : doneRows;
  const rest = restRows.slice(Math.max(0, restRows.length - shown));
  const fromHead = Math.min(head.length, shown - rest.length);
  return {
    total: head.length + restRows.length,
    body: [...head.slice(head.length - fromHead), ...rest],
  };
}

/**
 * The last `!command` behind a rail: the command and how it ended, the tail of its output (or its error) in the rows
 * `rows` leaves, the keys that cancel, dismiss or expand it.
 */
function shellBlock(state: TuiState, width: number, rows: number): Row[] {
  const run = state.shell;
  if (!run) {
    return [];
  }
  const inner = Math.max(0, width - cells(RAIL));
  // the head and the keys take a row each
  const shown = Math.max(0, Math.min(SHELL_ROWS, rows - 2));
  const { total, body } = shellTail(run, inner - INDENT.length, shown);
  const earlier = total > body.length ? `  (+${total - body.length} earlier)` : "";
  const aside = earlier + (run.truncated ? "  truncated" : "");
  return [
    shellHead(state, run, aside, inner),
    ...body.map((line) => [chunk(INDENT + line)]),
    shellKeys(state, run, total > 0, inner),
  ].map((row) => [shellTone(run).fg(RAIL), ...tinted(clipRow(row, inner), inner)]);
}

/** A `!command` waits until dismissed, like an /ask answer, and shows before it. */
function heldBlock(state: TuiState, width: number, rows: number): Row[] {
  const shell = shellBlock(state, width, rows);
  return shell.length > 0 ? shell : answerBlock(state, width, rows);
}

/**
 * While a slash command is typed: the matching commands and their usage, the session's own in their own tone; the
 * typed one also says what it does. While `/model` or `/effort` takes its argument: the values it can take.
 */
function slashRows(state: TuiState, width: number): Row[] {
  const offer = composerOffer(state);
  const choices = choiceMatches(state.draft.text, offer).map((c): Row => [
    TONE.accent.fg(bold(c.value)),
    TONE.subtle.fg(c.about && ` ${c.about}`),
  ]);
  const matches = slashMatches(state.draft.text, offer);
  const about = matches.length === 1;
  const commands = matches.map((m): Row => [
    (m.session ? TONE.cyan : TONE.accent).fg(bold(`/${m.name}`)),
    chunk(m.usage && ` ${m.usage}`),
    TONE.subtle.fg(about ? ` — ${m.about}` : ""),
  ]);
  const entries = choices.length > 0 ? choices : commands;
  const completes = completeSlash(state.draft.text, offer) !== null;
  const tab = completes ? [[TONE.subtle.fg("tab completes")]] : [];
  return entries.length > 0 ? wrap([...entries, ...tab], width) : [];
}

function elsewhereRows(state: TuiState, width: number): Row[] {
  const others = waitingElsewhere(state);
  if (others.length === 0) {
    return [];
  }
  const head = `⚑ ${others.length} waiting elsewhere: `;
  const keys = `   ${shortcut(state, "session.waiting", "jump")}`;
  const names = others
    .map((w) => `${clipCells(sessionLabel(state, w.sessionId), LABEL_CELLS)} (${w.count})`)
    .join(", ");
  return [
    [
      TONE.orange.fg(bold(head)),
      TONE.orange.fg(clipCells(names, width - cells(head + keys))),
      TONE.subtle.fg(keys),
    ],
  ];
}

function enhanceKey(state: TuiState, action: Command) {
  const key = state.bindings.hint(action, state.focus !== "list");
  return TONE.subtle.fg(key ? ` (${key})` : "");
}

function enhanceBlock(state: TuiState, width: number): Row[] {
  if (!state.enhanced) {
    return [];
  }
  const inner = width - cells(RAIL);
  const head: Row = [
    TONE.cyan.fg(bold("✦ ")),
    bold(TONE.cream.fg(clipCells("enhanced prompt", Math.max(0, inner - 2)))),
  ];
  const options = wrap(
    [
      [TONE.cyan.fg(bold("keep")), enhanceKey(state, "prompt.accept")],
      [TONE.yellow.fg(bold("undo")), enhanceKey(state, "prompt.deny")],
    ],
    inner - INDENT.length,
  ).map((row) => [chunk(INDENT), ...row]);
  return [head, ...options].map((row) => [TONE.cyan.fg(RAIL), ...tinted(row, inner)]);
}

export function coordinatorLabel(state: TuiState) {
  const { model, ...agent } = launchCoordinator(state);
  return agentSpec({ ...agent, ...(model ? { model: modelName(model) } : {}) });
}

function profileChunk(state: TuiState, profile: string, text: string) {
  const color = sourceColor(profile, state.profileProviders);
  return color ? painted(text, color) : TONE.cream.fg(text);
}

const TUNE_KEYS = [
  chunk("  model"),
  TONE.subtle.fg(" ⌥⇧←→"),
  chunk("  effort"),
  TONE.subtle.fg(" ⌥⇧↑↓"),
];

/** The first row that fits, else the last one clipped. */
function fitting(rows: Row[], width: number): Row {
  return rows.find((row) => widthOf(row) <= width) ?? clipRow(rows.at(-1) ?? [], width);
}

function permKeys(state: TuiState) {
  return TONE.subtle.fg(` ${state.bindings.hint("prompt.permissions", true)}`);
}

function launchRow(state: TuiState, width: number): Row {
  const max = chunk(`  max ${launchMaxAgents(state)}`);
  const perm = chunk(`  perm ${shownPermissions(state)}`);
  const room = width - widthOf([max, perm]);
  const coordinator = launchCoordinator(state).profile;
  const title = room >= cells(`panchestrator ${coordinator}`) ? "panchestrator " : "◈ ";
  const label = TONE.orange.fg(bold(title));
  const name = clipCells(coordinatorLabel(state), room - cells(title));
  const profile = profileChunk(state, coordinator, name);
  const head = [label, profile, TONE.subtle.fg(" ⌥←→")];
  const tail = [max, TONE.subtle.fg(" ⌥↑↓"), perm, permKeys(state)];
  const bare = [label, profile, max, perm];
  return fitting([[...head, ...TUNE_KEYS, ...tail], [...head, ...tail], bare], width);
}

function newRow(state: TuiState, width: number): Row {
  const profiles = state.newAgents.flatMap((agent, index) => [
    ...(index ? [chunk(", ")] : []),
    profileChunk(state, agent.profile, agentSpec(agent)),
  ]);
  const head = [...profiles, TONE.subtle.fg(" ⌥←→")];
  const tail = [chunk(`  perm ${state.permissions}`), permKeys(state)];
  return fitting(
    [
      [...head, ...TUNE_KEYS, ...tail],
      [...head, ...tail],
    ],
    width,
  );
}

function profileHint(state: TuiState) {
  if (state.focus === "new") {
    return state.profilePick === null ? "tab profiles" : "←→ move · space toggle · tab done";
  }
  return state.profilePick === null ? "tab allow" : "←→ move · space toggle · a all · tab done";
}

function profileRow(state: TuiState, width: number): Row {
  const choosing = state.focus === "new";
  const allowed = choosing ? state.newAgents.map((a) => a.profile) : launchAllowedProfiles(state);
  const pick = state.profilePick;
  const chips = state.profiles.map((profile, i) => {
    const chip = allowed.includes(profile)
      ? profileChunk(state, profile, `[✓] ${profile}`)
      : TONE.subtle.fg(`[ ] ${profile}`);
    return i === pick ? TONE.select.bg(bold(chip)) : chip;
  });
  const label = choosing ? "profiles  " : "allow  ";
  const hint = profileHint(state);
  const room = width - cells(label);
  const pages = wrap(
    chips.map((chip) => [chip]),
    room,
  );
  const cursor = chips[pick ?? 0];
  const page = pages.find((row) => cursor && row.includes(cursor)) ?? [];
  const keys = widthOf(page) + cells(GAP + hint) <= room ? GAP + hint : "";
  return clipRow([TONE.orange.fg(label), ...page, TONE.subtle.fg(keys)], width);
}

/** The launch, then the slash command being typed or the profiles. */
function launchHints(state: TuiState, width: number, limit: number) {
  const row = state.focus === "new" ? newRow(state, width) : launchRow(state, width);
  const typed = state.profilePick === null ? slashRows(state, width).slice(0, limit) : [];
  return [row, ...(typed.length > 0 ? typed : [profileRow(state, width)])];
}

function composerHints(state: TuiState, width: number, spare: number, active: number) {
  if (isLaunch(state.focus) && !active && !state.mentions.length) {
    return launchHints(state, width, Math.max(1, spare - 1));
  }
  if (state.focus === "list" || state.focus === "orchestrate") {
    return [];
  }
  return draftHints(state, width, Math.max(0, spare - active));
}

function draftHints(state: TuiState, width: number, limit: number) {
  if (state.mentions.length) {
    const paths = state.mentions.map((name, i): Row => {
      const text = clipCells(`@${name}`, width);
      return [i === state.mentionPick ? bold(TONE.accent.fg(text)) : TONE.cyan.fg(text)];
    });
    return wrap([...paths, [TONE.subtle.fg("tab completes")]], width).slice(0, limit);
  }
  return state.focus === "new" ? [] : slashRows(state, width).slice(0, limit);
}

/** The picked message in whole up to PICKED_LINES rows, any other on one. */
function messageRows(message: QueuedMessage, index: number, mark: string, width: number): Row[] {
  const label = queuedLabel(message, index);
  const room = width - INDENT.length;
  if (!mark) {
    return [tinted([TONE.subtle.fg(INDENT + clipCells(label, room))], width)];
  }
  const lines = wrapCells(label, room);
  const shown = lines.slice(0, PICKED_LINES);
  if (lines.length > PICKED_LINES) {
    shown[PICKED_LINES - 1] = clipCells(lines.slice(PICKED_LINES - 1).join(""), room);
  }
  return shown.map((line, i) => {
    const row = [TONE.accent.fg(bold(i ? INDENT : `${mark} `)), TONE.cream.fg(line)];
    const pad = chunk(" ".repeat(Math.max(0, width - widthOf(row))));
    return over([...row, pad], TONE.select);
  });
}

function queueHead(state: TuiState, queue: Followups, width: number): Row {
  const keys = state.queuePanel ? "" : shortcut(state, "prompt.queue", "manage");
  const resume = state.queuePanel ? "" : " · /queue resume";
  const paused = queue.paused ? ` · paused: ${queue.paused}${resume}` : "";
  const count = `${queue.messages.length} queued`;
  const aside = keys && GAP + keys;
  return [
    TONE.orange.fg(bold(count)),
    TONE.yellow.fg(clipCells(paused, Math.max(0, width - cells(count + aside)))),
    TONE.subtle.fg(aside),
  ];
}

/** Up to `most` messages around the picked or edited one, which is marked. */
function queuedRows(state: TuiState, messages: QueuedMessage[], width: number, most: number) {
  const picked = pickedMessage(state);
  const at = picked?.index ?? messages.findIndex(({ id }) => id === state.queuePanel?.edit?.id);
  const from = Math.max(0, Math.min(at - Math.floor(most / 2), messages.length - most));
  const mark = picked ? "›" : "✎";
  return messages
    .slice(from, from + most)
    .flatMap((m, i) => messageRows(m, from + i, from + i === at ? mark : "", width));
}

/** The selected session's queue behind a rail; the panel's keys act on the marked message. */
function queueRows(state: TuiState, width: number, rows: number): Row[] {
  const queue = shownQueue(state);
  if (!queue) {
    return [];
  }
  const inner = width - cells(RAIL);
  const fits = Math.max(QUEUE_ROWS, Math.min(PANEL_ROWS, rows - PICKED_LINES));
  const messages = queuedRows(state, queue.messages, inner, state.queuePanel ? fits : QUEUE_ROWS);
  const head = tinted(queueHead(state, queue, inner), inner);
  return [head, ...messages].map((row) => [TONE.orange.fg(RAIL), ...row]);
}

/** What the answer keys act on: an enhanced draft, a setup review or the selected session's prompt. */
function activeBlock(state: TuiState, width: number, rows: number, most: number): ReviewBlock {
  const enhance = enhanceBlock(state, width);
  if (enhance.length > 0) {
    return { rows: enhance, shown: null };
  }
  const review = reviewBlock(state, width, rows, most);
  return review.shown ? review : { rows: promptBlock(state, width, rows), shown: null };
}

export function promptBar(state: TuiState, room: BarRoom) {
  const foot = [...waitingReviewRows(state, room.width), ...elsewhereRows(state, room.width)];
  const rows = room.rows - foot.length;
  const { rows: active, shown: review } = activeBlock(state, room.width, rows, room.most);
  const hints = composerHints(state, room.width, room.spare - foot.length, active.length);
  // A shell run or an answer waits until dismissed, so it takes the rows the hints leave.
  const block = active.length > 0 ? active : heldBlock(state, room.width, rows - hints.length);
  const above = [...block, ...hints, ...foot];
  const content = [...above, ...queueRows(state, room.width, room.rows - above.length)];
  const shown = content.slice(0, room.most);
  const chunks = shown.flatMap((row, i) => (i > 0 ? [chunk(NL), ...row] : row));
  return { content: new StyledText(chunks), lines: shown.length, review };
}

const STEER_HINTS = {
  queue: "enter queue · /steer TEXT",
  steer: "enter steer · /queue TEXT",
};

function followupHint(state: TuiState, id: string) {
  if (!inTurn(state, id)) {
    return "";
  }
  return canSteer(state, id) ? STEER_HINTS[state.midTurn] : "enter queue";
}

export function composerPlaceholder(state: TuiState, width: number) {
  if (
    state.followupsEnabled &&
    state.selected &&
    state.focus === "composer" &&
    !state.marked.size
  ) {
    return clipCells(followupHint(state, state.selected), width);
  }
  if (isLaunch(state.focus) || state.selected || state.marked.size > 0) {
    return "";
  }
  return clipCells("/new claude,codex,agy PROMPT · /help", width);
}

export function terminalTitle(state: TuiState) {
  const waiting = waitingIds(state).length;
  const parts = ["pan", state.remote?.alias ?? "", waiting > 0 ? `${waiting} waiting` : ""];
  return parts.filter(Boolean).join(" · ");
}
