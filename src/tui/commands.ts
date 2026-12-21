import { stat } from "node:fs/promises";
import { userInfo } from "node:os";

import { DeliveryUnknownError, NotSentError } from "../shared/errors.ts";
import { filterChange } from "../shared/filter.ts";
import { amphetamineSetup } from "../shared/format.ts";
import { isPermissionMode, parseAgent } from "../shared/modes.ts";
import { VERSION } from "../shared/version.ts";
import type {
  AmphetamineState,
  AnswerRequest,
  AskRequest,
  CurateRequest,
  HostSettings,
  McpServerStatus,
  ModelCatalogMap,
  PanClient,
  PermissionMode,
  SessionInfo,
  SessionSettings,
  StartResult,
} from "../types.ts";
import type { SettingsTab } from "./settings.ts";
import { type CommandName, commandHelp, helpRow, isCommand, usage } from "./slash.ts";
import {
  type Output,
  type TuiState,
  applyCurated,
  applyEvent,
  categoryId,
  categoryNames,
  categoryOf,
  composerCwd,
  renameCategory,
  samePrompt,
  setCategory,
  selectedPrompt,
  shownPermissions,
  skipCategoryIds,
  targets,
  visibleSessions,
  waitingElsewhere,
} from "./state.ts";
import { CATEGORY_COLORS, type CategoryColor, isCategoryColor } from "./theme.ts";

/** What `/settings` opens with: the host's values, model catalog, and MCP servers. */
export interface SettingsOpen {
  tab: SettingsTab;
  values: HostSettings;
  models: ModelCatalogMap;
  mcpServers: McpServerStatus[];
}

export interface CommandResult {
  notice?: string;
  output?: Output;
  editorDir?: string;
  clipboard?: string;
  timeline?: boolean;
  files?: true;
  select?: string;
  /** reveal a session across views/filters and select it */
  reveal?: string;
  /** the filter the TUI starts with from now on; null: none */
  defaultFilter?: string | null;
  /** open the `/settings` panel: the host's settings, the TUI adds its own */
  settings?: SettingsOpen;
  /** categories or the categorized view changed: keep them for the next run */
  store?: true;
}

type Handler = (client: PanClient, state: TuiState, arg: string) => Promise<CommandResult>;

/** The option id that carries a free-text answer to a question. */
const TEXT_OPTION = "text";

type HelpRow = [keys: string, about: string];

const LIST_HELP: HelpRow[] = [
  ["↑ ↓  j k", "move"],
  ["→  enter  l", "write to the selection (or the marked sessions)"],
  ["space  opt+space", "mark / unmark for a shared message (opt+space: composer too)"],
  ["g  u", "mark the selected session's group; clear marks"],
  ["G", "groups view: space marks a group, → writes to it"],
  ["c", "categorized view: sessions under their /category, opt+- opens one"],
  ["opt+0", "curate the selection (marked, category or session): rename and categorize"],
  ["A", "archived view (A or esc returns to sessions)"],
  ["opt+d", "archive marked / selected session (unarchives in archived view; composer too)"],
  ["w  ctrl+g", "jump to the next session waiting for an answer (? in the list)"],
  ["/  ctrl+f", "start a command; filter the list (ctrl+f works in the composer too)"],
  [
    "shift+tab",
    "the selected session's permission mode, and new sessions': ask, auto, full (composer too)",
  ],
  ["e", "expand / collapse every tool call and thought"],
  ["-  opt+-", "expand / collapse a session's sub-agents (opt+-: composer too)"],
  ["pgup pgdn  end", "scroll the transcript; end: latest"],
  ["f  ctrl+t", "find in transcript (ctrl+t in composer too), enter / ↑ older, ↓ newer, esc close"],
  [
    "t  opt+t  ctrl+o",
    "toggle timeline (opt+t or ctrl+o in composer), ↑↓ move, enter unfold, e tools",
  ],
  ["ctrl+x", "toggle files and Git changes (composer too)"],
  ["y", "copy the latest assistant reply as Markdown"],
  ["o  O", "open in its own CLI (interactive); O: in a Rex pane beside pan"],
  ["x  R", "interrupt the turn; release pan's process"],
  ["r", "refresh list, usage and git state"],
  ["click", "a row selects it, the composer writes"],
  [
    "drag  opt+c",
    "select text, e.g. in the transcript: copied when you let go; opt+c copies again",
  ],
  ["opt+j  opt+k", "select the session below / above (composer and timeline too)"],
  ["opt+h  opt+l", "back / forward through session history (composer and timeline too)"],
  [
    "ctrl+v",
    "attach the clipboard's image to the next message (dropped image files attach too; ⌫ drops)",
  ],
  [
    "ctrl+y  opt+o  opt+O",
    "an /ask answer: ok (deletes its session) / continue (lists it) / open (lists and selects it)",
  ],
  ["opt+u", "usage: panel → summary in the list's bottom border → none → panel"],
  ["opt+p", "toggle panchestrator launch mode (composer too)"],
  ["q  ctrl+c", "quit (sessions keep running in the host)"],
];

const COMPOSER_HELP: HelpRow[] = [
  ["enter", "send to the marked sessions, else the selected one"],
  ["alt+enter", "new line (a pasted text keeps its lines)"],
  ["esc  ←  tab", "back to the list (← and tab in an empty composer)"],
  ["↑ ↓", "recall lines sent this run (on the first / last line)"],
  ["ctrl+r", "search sent lines, ctrl+r / ↑ older, ↓ newer, enter edit, esc cancel"],
  ["opt+a", "select the whole draft: opt+c copies it, backspace clears it"],
  ["shift+opt+e", "enhance drafted prompt with handyman (ctrl+y keep, ctrl+n undo)"],
  ["opt+p", "toggle panchestrator launch mode"],
  ["/", "pan's commands, then the session's own (//name: only its own); tab completes"],
  [
    "!command",
    "run a shell command on the host in the composer's folder: esc cancels, ctrl+y ok, opt+o expands its output",
  ],
  [
    "folders",
    "the composer bar: the selected session's; the list's top border: where new sessions start",
  ],
];

const FILES_HELP: HelpRow[] = [
  ["tab", "switch between files and Git changes"],
  ["↑ ↓  j k  pgup pgdn", "move or scroll the preview"],
  ["enter  →", "enter a folder or preview a file or change"],
  ["←  backspace", "back to the list or parent folder"],
  ["r  o", "refresh or open the selection in the local editor"],
  ["esc", "leave preview or close the panel"],
];

const ORCHESTRATE_HELP: HelpRow[] = [
  ["enter  esc", "launch / cancel"],
  ["opt+←→  hyper+←→", "choose the coordinator profile"],
  ["opt+↑↓  hyper+↑↓", "raise / lower max agents by one"],
  ["shift+tab", "cycle launch permissions"],
  ["opt+1…9", "toggle a worker profile by position (when sent as meta)"],
  ["tab", "pick allowed workers with ←→ or h/l, space toggles, a allows all"],
  ["tab  enter  esc", "return from the worker list to the draft"],
];

const PROMPT_HELP: HelpRow[] = [
  ["/1 /2 …", "pick the option labelled /1 /2 …"],
  ["ctrl+y  ctrl+n", "allow / deny"],
  ["ctrl+g", "jump to the next waiting session (works in the composer too)"],
];

function helpSection(title: string, rows: HelpRow[]) {
  return [title, ...rows.map(([keys, about]) => helpRow(keys, about))].join("\n");
}

const HELP = [
  "pan · keys and commands (esc or ? closes this)",
  helpSection("List", LIST_HELP),
  helpSection("Composer (the info line above it names where enter sends)", COMPOSER_HELP),
  helpSection("Files (ctrl+x)", FILES_HELP),
  helpSection("Panchestrator (opt+p)", ORCHESTRATE_HELP),
  `Commands\n${commandHelp()}`,
  helpSection("Prompts (the selected session's, above the composer)", PROMPT_HELP),
].join("\n\n");

function splitFirst(text: string) {
  const trimmed = text.trim();
  const space = trimmed.indexOf(" ");
  if (space === -1) {
    return { head: trimmed, rest: "" };
  }
  return { head: trimmed.slice(0, space), rest: trimmed.slice(space + 1).trim() };
}

function selectedOrThrow(state: TuiState) {
  if (!state.selected) {
    throw new Error("select a session first");
  }
  if (categoryOf(state.selected) !== null) {
    throw new Error("select a session, not a category");
  }
  return state.selected;
}

const startCmd: Handler = async (client, state, arg) => {
  const { head, rest } = splitFirst(arg);
  if (!rest) {
    throw new Error(usage("new"));
  }
  const images = attached(state);
  const result = await client.start({
    agents: head.split(",").map(parseAgent),
    cwd: state.cwd,
    text: rest,
    permissions: state.permissions,
    ...images,
  });
  detach(state, images);
  state.marked = new Set(result.sessions.length > 1 ? result.sessions.map((s) => s.id) : []);
  return {
    notice: startNotice(result),
    ...(result.sessions[0] ? { select: result.sessions[0].id } : {}),
  };
};

function startNotice({ sessions, errors }: StartResult) {
  const failed = errors.join("; ");
  if (sessions.length === 0) {
    return `failed to start: ${failed}`;
  }
  const started = `started ${sessions.map((s) => s.profile).join(", ")}`;
  return errors.length > 0 ? `${started} · failed: ${failed}` : started;
}

function launchPermissions(state: TuiState) {
  return shownPermissions({ ...state, focus: "orchestrate" });
}

function registerOrchestrator(state: TuiState, session: SessionInfo) {
  state.images = [];
  state.marked.clear();
  state.expandedParents.add(session.id);
  applyEvent(state, { type: "session", session });
}

const chestratorCmd: Handler = async (client, state, arg) => {
  const prompt = arg.trim();
  if (!prompt) {
    throw new Error(usage("chestrator"));
  }
  const session = await client.orchestrate({
    cwd: state.cwd,
    text: prompt,
    permissions: launchPermissions(state),
    ...attached(state),
  });
  registerOrchestrator(state, session);
  return { notice: `panchestrator started (${session.profile})`, reveal: session.id };
};

const handoffCmd: Handler = async (client, state, arg) => {
  const { head, rest } = splitFirst(arg);
  const session = await client.handoff({
    from: selectedOrThrow(state),
    to: head,
    instruction: rest,
    permissions: state.permissions,
  });
  return { notice: `handed off to ${session.profile}`, select: session.id };
};

const consultCmd: Handler = async (client, state, arg) => {
  const { head, rest } = splitFirst(arg);
  const id = selectedOrThrow(state);
  const profiles = head.split(",");
  state.notice = `consulting ${profiles.join(", ")}…`;
  const results = await client.consult({
    id,
    profiles,
    question: rest,
    deliver: true,
  });
  return {
    notice: `${results.filter((r) => r.ok).length}/${results.length} peers answered; sent to the session`,
  };
};

/** One request per named profile (`P1,P2 QUESTION`), else one to the config's askProfile with all of `arg`. */
function askRequests(profiles: Set<string>, arg: string, cwd: string): AskRequest[] {
  const { head, rest } = splitFirst(arg);
  const named = head.split(",");
  if (!named.every((p) => profiles.has(p))) {
    return [{ cwd, text: arg.trim(), keep: true }];
  }
  if (!rest) {
    throw new Error(usage("ask"));
  }
  return named.map((profile) => ({ profile, cwd, text: rest, keep: true }));
}

/** Answers go above the composer; the transcript stays. */
const askCmd: Handler = async (client, state, arg) => {
  if (!arg.trim()) {
    throw new Error(usage("ask"));
  }
  state.notice = "asking…";
  const known = await client.profiles();
  const profiles = new Set(known.map((p) => p.id));
  const images = attached(state);
  const requests = askRequests(profiles, arg, state.cwd).map((req) => ({ ...req, ...images }));
  const answers = await Promise.all(
    requests.map(async (req) => ({ question: req.text, result: await client.ask(req) })),
  );
  detach(state, images);
  state.answers.push(...answers);
  return {};
};

const imgCmd: Handler = async (client, state, arg) => {
  const prompt = arg.trim();
  if (!prompt) {
    throw new Error(usage("img"));
  }
  state.notice = "generating image…";
  const results = await client.img({ prompt });
  return { notice: results.map((r) => r.path ?? `${r.model}: ${r.error}`).join(" · ") };
};

/** The host resolves the folder; a missing one leaves the cwd as it was. */
const cdCmd: Handler = async (client, state, arg) => {
  const next = await client.resolveDir({ path: arg || "~", base: state.cwd });
  if (next !== state.cwd) {
    state.cwd = next;
    state.git = state.sessionGit?.cwd === next ? state.sessionGit.info : null;
  }
  return { notice: `cwd ${state.cwd}` };
};

async function isDirectory(dir: string) {
  try {
    const info = await stat(dir);
    return info.isDirectory();
  } catch {
    return false;
  }
}

const editorCmd: Handler = async (_client, state) => {
  if (state.remote) {
    return { notice: "/editor is not supported in remote mode" };
  }
  const dir = composerCwd(state);
  return { editorDir: (await isDirectory(dir)) ? dir : state.cwd };
};

const permCmd: Handler = async (client, state, arg) => {
  if (!isPermissionMode(arg)) {
    throw new Error(usage("perm"));
  }
  return setPermissions(client, state, arg);
};

/** The selected session's mode, and the one new sessions start in. */
export async function setPermissions(
  client: PanClient,
  state: TuiState,
  mode: PermissionMode,
): Promise<CommandResult> {
  state.permissions = mode;
  const session = state.sessions.find((s) => s.id === state.selected);
  if (!session) {
    return {};
  }
  showPermissions(state, session.id, mode);
  try {
    await client.configure({ id: session.id, permissions: mode });
  } catch (error) {
    showPermissions(state, session.id, session.permissions);
    throw error;
  }
  return {};
}

/** Shown at once, so a second step builds on the first before the host confirms it. */
function showPermissions(state: TuiState, id: string, mode: PermissionMode | null) {
  state.sessions = state.sessions.map((s) => (s.id === id ? { ...s, permissions: mode } : s));
}

/** A selected category is renamed (an existing name merges them); a session gets its name in the list. */
const renameCmd: Handler = async (client, state, arg) => {
  const category = categoryOf(state.selected);
  if (category === null) {
    await client.rename({ id: selectedOrThrow(state), name: arg });
    return {};
  }
  const name = arg.trim();
  if (!name) {
    throw new Error("a category needs a name; /category --clear removes it");
  }
  renameCategory(state, category, name);
  return { store: true, select: categoryId(name), notice: `category "${name}"` };
};

const curateCmd: Handler = async (client, state, arg) => {
  const filter = arg.trim();
  if (!filter) {
    return { notice: usage("curate") };
  }
  return curate(client, state, { filter });
};

/** The marked sessions, the selected category's or the selected session: curated, and placed in categories. */
export async function curateTargets(client: PanClient, state: TuiState): Promise<CommandResult> {
  const ids = targets(state);
  if (ids.length === 0) {
    return { notice: "select a session first" };
  }
  return curate(client, state, { filter: "", ids });
}

async function curate(client: PanClient, state: TuiState, req: CurateRequest) {
  state.notice = "curating…";
  state.handymanBusy += 1;
  try {
    const { entries } = await client.curate({
      ...req,
      categories: categoryNames(state),
      skipCategoryIds: skipCategoryIds(state),
    });
    const ok = entries.filter((e) => e.error === null).length;
    const failed = entries.length - ok;
    const { placed, created } = applyCurated(state, entries);
    const notice = [
      failed > 0 ? `curated ${ok} (${failed} failed)` : `curated ${ok}`,
      ...(placed > 0 ? [`${placed} categorized`] : []),
      ...created.map((name) => `new category "${name}"`),
    ].join(" · ");
    return { notice, ...(placed > 0 ? { store: true as const } : {}) };
  } finally {
    state.handymanBusy -= 1;
  }
}

/** `/category NAME` puts the targets in it; `--clear` takes them out (all of a selected category's: deletes it). */
const categoryCmd: Handler = async (_client, state, arg) => {
  const name = arg.trim();
  const ids = targets(state);
  if (!name) {
    throw new Error(usage("category"));
  }
  if (ids.length === 0) {
    throw new Error("select a session first");
  }
  const count = setCategory(state, ids, name === "--clear" ? null : name);
  if (count === 0) {
    throw new Error("sub-sessions stay under their root session");
  }
  state.marked.clear();
  const notice = name === "--clear" ? `uncategorized ${count}` : `${count} in category "${name}"`;
  return Promise.resolve({ store: true, notice });
};

/** `/color COLOR` tints the selected category's row; alone it steps to the next color. */
const colorCmd: Handler = async (_client, state, arg) => {
  const name = categoryOf(state.selected);
  if (name === null) {
    throw new Error("select a category first (c lists them)");
  }
  const picked = arg.trim() || nextCategoryColor(state.categoryColors.get(name));
  if (picked === "default") {
    state.categoryColors.delete(name);
  } else if (isCategoryColor(picked)) {
    state.categoryColors.set(name, picked);
  } else {
    throw new Error(`${usage("color")}: default, ${CATEGORY_COLORS.join(", ")}`);
  }
  return Promise.resolve({ store: true, notice: `category "${name}" · ${picked}` });
};

function nextCategoryColor(color: CategoryColor | undefined) {
  const next = color === undefined ? 0 : CATEGORY_COLORS.indexOf(color) + 1;
  return CATEGORY_COLORS[next] ?? "default";
}

/** The first shown session when the filter hides the selected one. */
function reselect(state: TuiState) {
  const shown = visibleSessions(state);
  const hidden = !shown.some((s) => s.id === state.selected);
  return hidden && shown[0] ? { select: shown[0].id } : {};
}

const filterCmd: Handler = async (_client, state, arg) => {
  const { filter, ...change } = filterChange(arg);
  if (filter !== undefined) {
    state.filter = filter;
  }
  return Promise.resolve({ ...change, ...reselect(state) });
};

const helpCmd: Handler = async () => Promise.resolve({ output: { text: HELP } });

function copyReply(state: TuiState, arg: string): CommandResult {
  const timeline = state.timelines.get(selectedOrThrow(state));
  if (arg && !/^[1-9]\d*$/u.test(arg)) {
    return { notice: usage("copy") };
  }
  if (!timeline?.loaded) {
    return { notice: "transcript unavailable" };
  }
  const replies = timeline.items.flatMap((item) =>
    item.kind === "assistant" && item.text.trim() ? [item.text] : [],
  );
  const clipboard = replies.at(-Number(arg || 1));
  return clipboard ? { clipboard } : { notice: "no such reply" };
}

const settingsCmd: Handler = async (client, _state, arg) => {
  const trimmed = arg.trim().toLowerCase();
  if (trimmed && trimmed !== "mcp") {
    return { notice: usage("settings") };
  }
  const [values, models, mcpServers] = await Promise.all([
    client.settings(),
    catalogOf(client),
    mcpServersOf(client),
  ]);
  return { settings: { tab: trimmed === "mcp" ? "mcp" : "general", values, models, mcpServers } };
};

/** The host's model catalog; an older host without one offers no models. */
async function catalogOf(client: PanClient) {
  try {
    return await client.catalog();
  } catch {
    return {};
  }
}

async function mcpServersOf(client: PanClient) {
  try {
    return await client.mcpServers();
  } catch {
    return [];
  }
}

const pruneCmd: Handler = async (client) => {
  const { removed, kept } = await client.pruneWorktrees();
  if (removed.length === 0) {
    return { notice: kept > 0 ? `nothing to prune (${kept} kept)` : "nothing to prune" };
  }
  const suffix = kept > 0 ? ` (${kept} kept)` : "";
  return { notice: `pruned ${removed.length} worktree(s)${suffix}` };
};

const versionCmd: Handler = async (client) => ({
  notice: `tui ${VERSION} · host ${await client.version()}`,
});

/** Free-text answer to the selected session's question. */
const answerCmd: Handler = async (client, state, arg) => {
  const prompt = selectedPrompt(state);
  if (!prompt) {
    return { notice: nothingWaiting(state) };
  }
  if (prompt.kind !== "question" || !arg) {
    throw new Error(`${usage("answer")}, for questions`);
  }
  return answerOnce(client, state, {
    sessionId: prompt.sessionId,
    promptId: prompt.id,
    optionId: TEXT_OPTION,
    text: arg,
  });
};

const STALE_ANSWER = "no pending request ";

/** Another client answered first: the prompt goes, and the answer is not repeated. */
async function answerOnce(
  client: PanClient,
  state: TuiState,
  req: AnswerRequest,
): Promise<CommandResult> {
  try {
    await client.answer(req);
  } catch (error) {
    if (!(error instanceof Error && error.message.includes(STALE_ANSWER))) {
      throw error;
    }
    state.prompts = state.prompts.filter((p) => !samePrompt(p, req.sessionId, req.promptId));
    return { notice: "prompt already handled" };
  }
  return {};
}

/** `/model NAME`, `/effort LEVEL`: one setting of the selected session. */
function settingCmd(name: "model" | "effort"): Handler {
  return async (client, state, arg) => {
    if (!arg) {
      throw new Error(usage(name));
    }
    const id = selectedOrThrow(state);
    const setting: SessionSettings = { [name]: arg };
    await client.configure({ id, ...setting });
    return {};
  };
}

function parseAmphetamineArg(arg: string, active: boolean) {
  const value = arg.trim().toLowerCase();
  if (!value) {
    return !active;
  }
  if (value === "on" || value === "off") {
    return value === "on";
  }
  throw new Error(usage("amphetamine"));
}

function amphetamineResult(next: AmphetamineState, username: string): CommandResult {
  if (!next.active) {
    return { notice: "amphetamine off" };
  }
  if (next.lidClosed) {
    return { notice: "amphetamine on (lid-closed sleep blocked)" };
  }
  return {
    notice: "amphetamine on (idle only · esc closes setup)",
    output: { text: amphetamineSetup(username) },
  };
}

const amphetamineCmd: Handler = async (client, state, arg) => {
  const target = parseAmphetamineArg(arg, state.amphetamine.active);
  const next = await client.amphetamine(target);
  state.amphetamine = next;
  return amphetamineResult(next, state.remote?.username ?? userInfo().username);
};

const HANDLERS: Record<CommandName, Handler> = {
  new: startCmd,
  chestrator: chestratorCmd,
  handoff: handoffCmd,
  consult: consultCmd,
  ask: askCmd,
  img: imgCmd,
  cd: cdCmd,
  editor: editorCmd,
  files: async (_, _state, arg) =>
    Promise.resolve(arg ? { notice: usage("files") } : { files: true }),
  perm: permCmd,
  rename: renameCmd,
  curate: curateCmd,
  category: categoryCmd,
  color: colorCmd,
  filter: filterCmd,
  amphetamine: amphetamineCmd,
  settings: settingsCmd,
  prune: pruneCmd,
  version: versionCmd,
  help: helpCmd,
  answer: answerCmd,
  timeline: async (_, state, arg) => {
    selectedOrThrow(state);
    return Promise.resolve(arg ? { notice: usage("timeline") } : { timeline: true });
  },
  copy: async (_, state, arg) => Promise.resolve(copyReply(state, arg)),
  model: settingCmd("model"),
  effort: settingCmd("effort"),
};

/** Answer the selected session's pending prompt; prompts of other sessions are never touched. */
export async function answerPrompt(
  client: PanClient,
  state: TuiState,
  pick: (options: { id: string; kind: string }[]) => string | undefined,
): Promise<CommandResult> {
  const prompt = selectedPrompt(state);
  if (!prompt) {
    return { notice: nothingWaiting(state) };
  }
  const optionId = pick(prompt.options);
  if (!optionId) {
    return { notice: "no such option" };
  }
  return answerOnce(client, state, { sessionId: prompt.sessionId, promptId: prompt.id, optionId });
}

function nothingWaiting(state: TuiState) {
  const others = waitingElsewhere(state).length;
  if (others === 0) {
    return "nothing is waiting for an answer";
  }
  return `nothing waiting here · ${others} other session${others > 1 ? "s" : ""} waiting (ctrl+g jumps)`;
}

/** The attached images, for a request; `detach` drops them once it succeeds. */
function attached(state: TuiState): { images?: string[] } {
  return state.images.length > 0 ? { images: [...state.images] } : {};
}

/** Drops the images a request carried; one attached while it was in flight stays. */
function detach(state: TuiState, sent: { images?: string[] }) {
  const gone = new Set(sent.images);
  state.images = state.images.filter((path) => !gone.has(path));
}

/** Commands that change nothing on the host: they run while it is lost. */
const LOCAL_COMMANDS: ReadonlySet<string> = new Set([
  "help",
  "filter",
  "copy",
  "timeline",
  "category",
]);

export function isLocalCommand(state: TuiState, text: string) {
  if (!text.startsWith("/")) {
    return false;
  }
  const { head } = splitFirst(text.slice(1));
  return LOCAL_COMMANDS.has(head) || (head === "rename" && categoryOf(state.selected) !== null);
}

/** What a failed call says; a dropped connection tells "never sent" from "sent, no reply". */
export interface FailureText {
  unknown: string;
  notSent: string;
}

export const DRAFT_FAILURE: FailureText = {
  unknown:
    "Delivery unknown — connection dropped before host replied; draft kept, check transcript before resending",
  notSent: "Not sent — connection closed; draft kept",
};

const ACTION_FAILURE: FailureText = {
  unknown: "Delivery unknown — connection dropped before host replied; check before retrying",
  notSent: "Not sent — connection closed",
};

export function failureNotice(error: unknown, text = ACTION_FAILURE) {
  if (error instanceof DeliveryUnknownError) {
    return text.unknown;
  }
  if (error instanceof NotSentError) {
    return text.notSent;
  }
  return error instanceof Error ? error.message : String(error);
}

async function sendPlain(client: PanClient, state: TuiState, text: string): Promise<CommandResult> {
  const ids = targets(state);
  if (ids.length === 0) {
    throw new Error("no session selected — use /new to start one");
  }
  const images = attached(state);
  await client.send({ ids, text, ...images });
  detach(state, images);
  return { notice: ids.length > 1 ? `sent to ${ids.length} sessions` : "" };
}

export async function runComposer(
  client: PanClient,
  state: TuiState,
  text: string,
): Promise<CommandResult> {
  const answer = /^\/(?<n>\d+)$/u.exec(text)?.groups?.["n"];
  if (answer) {
    return answerPrompt(client, state, (options) => options[Number(answer) - 1]?.id);
  }
  if (!text.startsWith("/")) {
    return sendPlain(client, state, text);
  }
  return runSlash(client, state, text);
}

/** pan's command, else the selected session's (`//name`: always the session's). */
async function runSlash(client: PanClient, state: TuiState, text: string) {
  const { head, rest } = splitFirst(text.slice(1));
  if (head.startsWith("/")) {
    return runSessionCommand(client, state, head.slice(1), rest);
  }
  if (isCommand(head)) {
    return HANDLERS[head](client, state, rest);
  }
  if (!mayOffer(state, head)) {
    throw new Error(`unknown command /${head} — /help, or //${head} sends it to the session`);
  }
  return runSessionCommand(client, state, head, rest);
}

/** The selected session offers the command, or pan doesn't know yet what it offers; a bare `/` names none. */
function mayOffer(state: TuiState, name: string) {
  const offered = state.commands.get(state.selected ?? "");
  return name !== "" && (!offered || offered.some((c) => c.name === name));
}

async function runSessionCommand(
  client: PanClient,
  state: TuiState,
  name: string,
  args: string,
): Promise<CommandResult> {
  const id = selectedOrThrow(state);
  await client.runCommand({ id, name, args });
  return { notice: `/${name}` };
}
