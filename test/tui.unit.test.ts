import { describe, expect, mock, setSystemTime, spyOn, test } from "bun:test";

import { RGBA, TextAttributes, type StyledText } from "@opentui/core";

import { SESSION_BACKGROUNDS } from "../src/core/config.ts";
import { eachLine } from "../src/core/proc.ts";
import * as cellsMod from "../src/native/cells.ts";
import { cells, clipCells, clipStart, fit, wrapCells, wrapWords } from "../src/native/cells.ts";
import * as filterMod from "../src/shared/filter.ts";
import * as formatMod from "../src/shared/format.ts";
import {
  PROVIDER_COLOR,
  bar,
  resolveSessionRef,
  sessionRefFromUrl,
  splitSessionRefs,
} from "../src/shared/format.ts";
import { parseStatus } from "../src/shared/git.ts";
import * as markdown from "../src/shared/markdown.ts";
import { EXPERIMENTAL_DEFAULTS, experimentalSettings } from "../src/shared/settings.ts";
import * as workMod from "../src/shared/work.ts";
import { promptBar } from "../src/tui/bars.ts";
import { answerPrompt, runComposer } from "../src/tui/commands.ts";
import { FRAMES, footGeometry, frameTexts } from "../src/tui/frame.ts";
import { keyName, optionLetter } from "../src/tui/keys.ts";
import { draftRows, fitUsage, type Layout, layoutFor } from "../src/tui/layout.ts";
import { infoBorder, listHeadBorder, statusLine } from "../src/tui/lines.ts";
import { MASCOT_ART } from "../src/tui/mascot-art.ts";
import {
  ANGRY_FLASH_MS,
  deriveMascotMood,
  handleMascotEvent,
  initialMascot,
  MASCOT_ROWS,
  MASCOT_WIDTH,
  mascotStyledText,
  nextMascotDeadline,
  SLEEPY_MS,
  stepMascotFrame,
  type MascotState,
  TURN_ANGRY_MS,
  TURN_CONFUSED_MS,
} from "../src/tui/mascot.ts";
import { mcpEditTemplate, parseMcpEdit } from "../src/tui/settings-mcp.ts";
import { type SettingsPanel, settingsText, steppedSetting } from "../src/tui/settings.ts";
import { choiceMatches, completeSlash } from "../src/tui/slash.ts";
import {
  applyCurated,
  applyEvent,
  initialState,
  listPass,
  newShell,
  nextWaiting,
  renameCategory,
  selectedPrompt,
  setCategory,
  setSessions,
  setTimeline,
  toggleGroupMarks,
  type TuiState,
  visibleGroups,
  visibleSessions,
} from "../src/tui/state.ts";
import { TONE } from "../src/tui/theme.ts";
import {
  groupList,
  sameKey,
  sessionList,
  transcript,
  transcriptKey,
  usageBorder,
  usagePanel,
  usageRows,
} from "../src/tui/view.ts";
import type {
  ConfigureRequest,
  Item,
  PanClient,
  PendingPrompt,
  SessionInfo,
  StartResult,
  UsageReport,
} from "../src/types.ts";

function session(id: string, title: string, updatedAt = Date.now()): SessionInfo {
  return {
    id,
    provider: "claude",
    profile: "claude",
    nativeId: id,
    title,
    name: null,
    lastMessage: "",
    cwd: "/work/project",
    updatedAt,
    state: "idle",
    attached: true,
    busyElsewhere: false,
    groupId: null,
    parentId: null,
    model: null,
    effort: null,
    context: null,
    permissions: "ask",
    ephemeral: false,
    transcriptOnly: false,
    orchestrator: false,
    archived: false,
    status: "",
  };
}

function prompt(sessionId: string, id = `p-${sessionId}`): PendingPrompt {
  return {
    id,
    sessionId,
    kind: "permission",
    title: "Bash",
    detail: "rm -rf build",
    options: [
      { id: "allow", label: "Allow", kind: "allow" },
      { id: "deny", label: "Deny", kind: "deny" },
    ],
    at: Date.now(),
  };
}

const usage: UsageReport = {
  source: "claude",
  label: "Claude Code",
  windows: [{ label: "week", usedPercent: 42, resetsAt: null }],
  note: null,
  error: null,
  fetchedAt: Date.now(),
};

const PANCHESTRATOR = { profile: "claude", maxAgents: 4, worktree: "worktree" as const };
const EMPTY_STORE = { categorized: false, categories: {}, categoryColors: {} };

function stateWith(selected: string | null, prompts: PendingPrompt[]): TuiState {
  const state = initialState({
    cwd: "/work",
    permissions: "ask",
    filter: "",
    panchestrator: PANCHESTRATOR,
    sessionBackgrounds: SESSION_BACKGROUNDS,
    assistantBorder: true,
    agentOutput: "default",
    midTurn: "queue",
    store: EMPTY_STORE,
  });
  state.sessions = [session("a", "alpha", 3), session("b", "beta", 2), session("c", "gamma", 1)];
  state.selected = selected;
  state.prompts = prompts;
  return state;
}

function stubClient() {
  const answer = mock(async () => {});
  return { client: { answer } as unknown as PanClient, answer };
}

/** prompt bar rows enough for everything */
const TALL = { rows: 20, spare: 20, most: 20 };

const allow = (options: { id: string; kind: string }[]) =>
  options.find((o) => o.kind === "allow")?.id;

function plain(text: StyledText) {
  return text.chunks.map((c) => c.text).join("");
}

describe("session references", () => {
  const nativeId = "6758485a-52a0-4b13-9494-2563ad993992";
  const worker = { ...session(`claude:${nativeId}`, "worker"), nativeId };

  test("only a unique session or native id prefix resolves", () => {
    const sessions = [worker, session("claude:6758485aff", "other")];
    expect(resolveSessionRef("claude:6758485a", [worker])).toBe(worker);
    expect(resolveSessionRef("6758485a", [worker])).toBe(worker);
    expect(resolveSessionRef(worker.id, sessions)).toBe(worker);
    expect(resolveSessionRef("claude:6758485a", sessions)).toBeNull();
    expect(resolveSessionRef("codex:6758485a", sessions)).toBeNull();
  });

  test("splits delimited references while preserving punctuation, URLs and unrelated tokens", () => {
    const plain =
      "xclaude:6758485a _agy:abcdef -codex:abcdef x:claude:abcdef agy:12345 codex:abcdefg agy:abcdef_more https://host/claude:6758485a";
    expect(splitSessionRefs(plain)).toEqual([{ text: plain }]);
    expect(
      splitSessionRefs(`(claude:6758485a) \`codex:01a293f3\` agy:AB12CD, ${worker.id}`),
    ).toEqual([
      { text: "(" },
      { text: "claude:6758485a", ref: "claude:6758485a" },
      { text: ") `" },
      { text: "codex:01a293f3", ref: "codex:01a293f3" },
      { text: "` " },
      { text: "agy:AB12CD", ref: "agy:AB12CD" },
      { text: ", " },
      { text: worker.id, ref: worker.id },
    ]);
  });

  test("only session URLs with a single reference supply a destination", () => {
    expect(sessionRefFromUrl(`pan://session/${worker.id}`)).toBe(worker.id);
    expect(sessionRefFromUrl("pan://session/6758485a")).toBe("6758485a");
    for (const href of ["https://session/6758485a", "pan://session/", "pan://session/a/b"]) {
      expect(sessionRefFromUrl(href)).toBeNull();
    }
  });
});

test("an MCP edit that renames the server removes the old name", () => {
  const server = {
    name: "docs",
    config: { type: "http" as const, url: "https://docs.example.com/mcp" },
    builtin: false,
    custom: true,
    missingEnv: [],
  };
  const edited = mcpEditTemplate(server).replace('"docs"', '"renamed"');
  expect(parseMcpEdit(edited, server.name)).toEqual({ renamed: server.config, docs: null });
  expect(parseMcpEdit(mcpEditTemplate(server), server.name)).toEqual({ docs: server.config });
});

describe("/settings steps", () => {
  const values: SettingsPanel["values"] = {
    composerStyle: "classic",
    panLocation: "left",
    listRefreshMs: 0,
    assistantBorder: true,
    agentOutput: "default",
    midTurn: "queue",
    worktree: "none",
    "worktreeCleanup.release": false,
    "worktreeCleanup.archive": false,
    permissions: "ask",
    askProfile: "claude",
    handoffChars: 48_000,
    consultChars: 192_000,
    compactAt: null,
    categorizationLevel: 1,
    "img.provider": "agy",
    "img.aspectRatio": null,
    "web.provider": "exa",
    ...experimentalSettings(EXPERIMENTAL_DEFAULTS),
    "handyman.profile": "claude",
    "handyman.model": null,
    "handyman.effort": null,
    "panchestrator.profile": "claude",
    "panchestrator.model": null,
    "panchestrator.effort": "high",
    "panchestrator.permissions": null,
    "panchestrator.maxAgents": 4,
    "panchestrator.worktree": "worktree",
  };
  const model = (name: string, efforts: string[]) => ({ name, label: name, id: name, efforts });
  const panel = (
    row: number,
    models: SettingsPanel["models"],
    profiles = ["claude"],
  ): SettingsPanel => ({
    tab: "general",
    values,
    row,
    profiles,
    models,
    host: null,
  });
  const MODEL_ROW = 18;

  test("a catalog model named default is left out: null already is the default", () => {
    const models = { claude: [model("default", ["high"]), model("opus", ["high", "max"])] };
    expect(steppedSetting(panel(MODEL_ROW, models), 1)).toEqual({ "panchestrator.model": "opus" });
  });

  test("a row with one choice changes nothing, so it resets nothing", () => {
    expect(steppedSetting(panel(MODEL_ROW, {}), 1)).toEqual({});
    expect(steppedSetting(panel(MODEL_ROW - 1, {}), 1)).toEqual({});
  });

  test("img.aspectRatio and panchestrator.permissions step cleanly from default", () => {
    expect(steppedSetting(panel(15, {}), 1)).toEqual({ "img.aspectRatio": "1:1" });
    expect(steppedSetting(panel(16, {}), 1)).toEqual({ "web.provider": "zai" });
    expect(steppedSetting(panel(20, {}), 1)).toEqual({ "panchestrator.permissions": "ask" });
  });

  test("a long model name leaves the selection visible in a narrow panel", () => {
    const models = { claude: [model("long-model-name-for-a-small-terminal", [])] };
    const rows = plain(settingsText(panel(0, models), 24)).split("\n");
    expect(rows.some((row) => row.startsWith("› c"))).toBe(true);
    for (const row of rows) expect(cells(row)).toBeLessThanOrEqual(24);
  });

  test("a narrow panel cuts labels before values", () => {
    const rows = plain(settingsText(panel(0, {}), 50)).split("\n");
    expect(rows.find((row) => row.includes("release and delete clean"))).toMatch(/… +false/u);
    for (const row of rows) expect(cells(row)).toBeLessThanOrEqual(50);
  });

  test("max agents continues beyond the preset list without wrapping or skipping values", () => {
    const key = "panchestrator.maxAgents";
    const current = panel(21, {});
    current.values = { ...values, [key]: 12 };
    expect(steppedSetting(current, 1)).toEqual({ [key]: 13 });
    current.values = { ...values, [key]: 20 };
    expect(steppedSetting(current, -1)).toEqual({ [key]: 19 });
  });
});

describe("shell panel", () => {
  test.each([44, 20])("fits every remote row in %i cells even with a long status", (width) => {
    const state = stateWith("a", []);
    state.remote = { alias: "home-macbook", homeDir: "/work", username: "remote" };
    state.shell = {
      ...newShell("echo 界", state.cwd),
      running: false,
      signal: "SIGKILL",
      output: "界".repeat(300),
      truncated: true,
    };
    const bar = promptBar(state, { ...TALL, width });
    const rows = plain(bar.content).split("\n");
    expect(rows[0]).toContain("[home-macbook]");
    for (const row of rows) expect(cells(row)).toBe(width);
  });

  test.each([2, 8])("empty commands show only the header and keys with %i rows", (rows) => {
    const state = stateWith("a", []);
    const room = { ...TALL, width: 80, rows };
    for (const running of [true, false]) {
      state.shell = { ...newShell(running ? "sleep 1" : "true", state.cwd), running, exitCode: 0 };
      const bar = promptBar(state, room);
      expect(bar.lines).toBe(2);
      expect(plain(bar.content)).not.toContain("earlier");
      expect(plain(bar.content)).not.toContain("expand");
    }
  });

  test("a chunk of !command output wraps only its new lines", () => {
    const state = stateWith("a", []);
    const run = { ...newShell("seq 1000", state.cwd), output: "" };
    for (let i = 1; i <= 1000; i += 1) run.output += `line ${i}\n`;
    state.shell = run;
    promptBar(state, { ...TALL, width: 60 });
    const wrapSpy = spyOn(cellsMod, "wrapCells");
    try {
      run.output += "line 1001\nline 10";
      const bar = plain(promptBar(state, { ...TALL, width: 60 }).content);
      expect(bar).toContain("(+994 earlier)");
      expect(bar).toMatch(/line 1001.*\n.*line 10 /u);
      expect(wrapSpy.mock.calls.length).toBeLessThanOrEqual(2);
    } finally {
      wrapSpy.mockRestore();
    }
  });

  test("shellBlock and answerBlock reuse wrapped rows when text and width are unchanged and re-wrap on mutation", () => {
    const state = stateWith("a", []);
    const run = { ...newShell("echo hi", state.cwd), output: "first line\nsecond line\n" };
    state.shell = run;
    const wrapSpy = spyOn(cellsMod, "wrapCells");
    try {
      promptBar(state, { ...TALL, width: 60 });
      const afterFirst = wrapSpy.mock.calls.length;
      expect(afterFirst).toBeGreaterThan(0);
      promptBar(state, { ...TALL, width: 60 });
      expect(wrapSpy.mock.calls.length).toBe(afterFirst);
      run.output += "third line\n";
      const updated = promptBar(state, { ...TALL, width: 60 });
      expect(wrapSpy.mock.calls.length).toBeGreaterThan(afterFirst);
      expect(plain(updated.content)).toContain("third line");
      const afterOutput = wrapSpy.mock.calls.length;
      run.error = "boom";
      const errored = promptBar(state, { ...TALL, width: 60 });
      expect(wrapSpy.mock.calls.length).toBeGreaterThan(afterOutput);
      expect(plain(errored.content)).toContain("boom");
    } finally {
      wrapSpy.mockRestore();
    }

    state.shell = null;
    state.answers = [
      {
        question: "why?",
        result: { id: "s1", profile: "claude", ok: true, text: "**cached** answer" },
      },
    ];
    const mdSpy = spyOn(markdown, "parseMarkdown");
    try {
      promptBar(state, { ...TALL, width: 60 });
      expect(mdSpy).toHaveBeenCalledTimes(1);
      promptBar(state, { ...TALL, width: 60 });
      expect(mdSpy).toHaveBeenCalledTimes(1);
      promptBar(state, { ...TALL, width: 50 });
      expect(mdSpy).toHaveBeenCalledTimes(2);
    } finally {
      mdSpy.mockRestore();
    }
  });
});

describe("answers apply only to the selected session", () => {
  test("a background session's prompt is not answered", async () => {
    const state = stateWith("a", [prompt("b")]);
    const { client, answer } = stubClient();
    const result = await answerPrompt(client, state, allow);
    expect(answer).not.toHaveBeenCalled();
    expect(result.notice).toContain("1 other session waiting");
    expect(selectedPrompt(state)).toBeUndefined();
  });

  test("/1 from the composer answers the selected session's prompt", async () => {
    const state = stateWith("b", [prompt("a"), prompt("b")]);
    const { client, answer } = stubClient();
    await runComposer(client, state, "/1");
    expect(answer).toHaveBeenCalledWith({ sessionId: "b", promptId: "p-b", optionId: "allow" });
  });

  test("/answer TEXT answers the selected question in free text", async () => {
    const state = stateWith("a", [{ ...prompt("a"), kind: "question" }]);
    const { client, answer } = stubClient();
    await runComposer(client, state, "/answer use the staging db");
    expect(answer).toHaveBeenCalledWith({
      sessionId: "a",
      promptId: "p-a",
      optionId: "text",
      text: "use the staging db",
    });
  });

  test("/model and /effort switch the selected session only", async () => {
    const state = stateWith("b", []);
    state.marked = new Set(["a", "c"]);
    const configure = mock(async (_req: ConfigureRequest) => {});
    const client = { configure } as unknown as PanClient;
    await runComposer(client, state, "/model opus");
    await runComposer(client, state, "/effort max");
    expect(configure.mock.calls).toEqual([
      [{ id: "b", model: "opus" }],
      [{ id: "b", effort: "max" }],
    ]);
    await expect(runComposer(client, state, "/effort")).rejects.toThrow("usage: /effort");
  });

  test("/10 picks the tenth option", async () => {
    const options = Array.from({ length: 12 }, (_, i) => ({
      id: `o${i + 1}`,
      label: `option ${i + 1}`,
      kind: "answer" as const,
    }));
    const state = stateWith("a", [{ ...prompt("a"), kind: "question", options }]);
    const { client, answer } = stubClient();
    await runComposer(client, state, "/10");
    expect(answer).toHaveBeenCalledWith({ sessionId: "a", promptId: "p-a", optionId: "o10" });
  });

  test("nothing selected answers nothing", async () => {
    const state = stateWith(null, [prompt("a")]);
    const { client, answer } = stubClient();
    await answerPrompt(client, state, allow);
    expect(answer).not.toHaveBeenCalled();
  });

  test("the prompt bar shows only the selected prompt and names the others", () => {
    const state = stateWith("a", [prompt("b"), prompt("c"), prompt("c", "p2")]);
    const bar = promptBar(state, { width: 100, ...TALL });
    expect(bar.lines).toBe(1);
    expect(plain(bar.content)).toContain(
      "2 waiting elsewhere: claude · beta (1), claude · gamma (2)",
    );
    expect(plain(bar.content)).not.toContain("Allow");
    state.selected = "b";
    const own = plain(promptBar(state, { width: 100, ...TALL }).content);
    expect(own).toContain("/1  Allow ⌃y   /2  Deny ⌃n");
    expect(own).toContain("claude · gamma (2)");
  });

  test("the prompt block says what is asked, shows the detail and numbered options with their quick keys", () => {
    const detail = ["rm -rf build", "cd dist", "make clean", "make all", "make install"].join("\n");
    const options = [
      { id: "allow", label: "Allow", kind: "allow" as const },
      { id: "always", label: "Always allow", kind: "allow_always" as const },
      { id: "deny", label: "Deny", kind: "deny" as const },
    ];
    const state = stateWith("a", [{ ...prompt("a"), detail, options }]);
    const bar = promptBar(state, { width: 60, ...TALL });
    const rows = plain(bar.content).split("\n");
    expect(rows[0]?.trimEnd()).toBe("▌ ⚠ run Bash");
    expect(rows.slice(1, 4).map((r) => r.slice(1).trim())).toEqual([
      "rm -rf build",
      "cd dist",
      "make clean  (+2 lines)",
    ]);
    expect(rows[4]).toContain("/1  Allow ⌃y   /2  Always allow   /3  Deny ⌃n");
    expect(bar.lines).toBe(rows.length);
    for (const row of rows) expect(cells(row)).toBe(60);
    // tinted like a user message after the rail, the option caps keep their own color
    const surface = TONE.surface.color.toString();
    const body = bar.content.chunks.filter((c) => c.text !== "▌ " && c.text !== "\n");
    expect(body.every((c) => c.bg !== undefined)).toBe(true);
    expect(body.filter((c) => c.bg?.toString() !== surface).map((c) => c.text.trim())).toEqual([
      "/1",
      "/2",
      "/3",
    ]);
    state.prompts = [{ ...prompt("a"), kind: "question", title: "Which database?", detail: "" }];
    const question = plain(promptBar(state, { width: 60, ...TALL }).content);
    expect(question).toContain("? Which database?");
    expect(question).not.toContain("alpha");
    expect(question).toContain("/answer TEXT");
  });

  test("next waiting goes down the list and wraps", () => {
    const state = stateWith("b", [prompt("a"), prompt("c")]);
    expect(nextWaiting(state)).toBe("c");
    state.selected = "c";
    expect(nextWaiting(state)).toBe("a");
    state.prompts = [prompt("c")];
    expect(nextWaiting(state)).toBeNull();
  });

  test("next waiting reaches a waiting session the list hides, then wraps", () => {
    const state = stateWith("a", [prompt("a"), prompt("b"), prompt("zz")]);
    expect(nextWaiting(state)).toBe("b");
    state.selected = "b";
    expect(nextWaiting(state)).toBe("zz");
    state.selected = "zz";
    expect(nextWaiting(state)).toBe("a");
    state.selected = "nowhere";
    expect(nextWaiting(state)).toBe("a");
  });

  test("a replayed prompt event is held once; the same id in another session is another prompt", () => {
    const state = stateWith("a", []);
    applyEvent(state, { type: "prompt", prompt: prompt("a") });
    applyEvent(state, { type: "prompt", prompt: prompt("a") });
    applyEvent(state, { type: "prompt", prompt: prompt("b", "p-a") });
    expect(state.prompts.map((p) => p.sessionId)).toEqual(["a", "b"]);
  });

  test("a render pass filters the sessions once and keeps short ids until the sessions change", () => {
    const state = stateWith("a", []);
    state.sessions = Array.from({ length: 40 }, (_, i) => session(`s${i}`, `title ${i}`, i));
    const matchSpy = spyOn(filterMod, "sessionMatches");
    const idSpy = spyOn(formatMod, "shortId");
    try {
      const draw = () => {
        listHeadBorder(state, 80, null);
        visibleSessions(state);
        return plain(sessionList(state, layoutFor(140), 10));
      };
      const first = listPass(state, draw);
      expect(first).toContain("title 9");
      expect(matchSpy).toHaveBeenCalledTimes(40);
      const ids = idSpy.mock.calls.length;
      expect(listPass(state, draw)).toBe(first);
      expect(idSpy.mock.calls.length).toBe(ids);
    } finally {
      matchSpy.mockRestore();
      idSpy.mockRestore();
    }
  });

  test("a long draft stops wrapping once it fills the composer", () => {
    const wrapSpy = spyOn(cellsMod, "wrapCells");
    try {
      expect(draftRows("line\n".repeat(500), 40)).toBe(4);
      expect(wrapSpy.mock.calls.length).toBeLessThanOrEqual(4);
    } finally {
      wrapSpy.mockRestore();
    }
  });

  test("waiting sessions are marked in the list", () => {
    const state = stateWith("a", [prompt("b")]);
    const rows = plain(sessionList(state, layoutFor(80), 10)).split("\n");
    expect(rows[1]?.startsWith(" ?")).toBe(true);
    expect(rows[0]?.startsWith("▌●")).toBe(true);
  });
});

describe("layout", () => {
  test.each([
    [50, "above", 50, 48],
    [80, "above", 80, 78],
    [110, "beside", 36, 72],
    [140, "beside", 42, 96],
  ] as const)("%i cols: usage %s %i wide, list %i", (width, place, usageWidth, list) => {
    const layout = layoutFor(width);
    expect(layout.usage).toEqual({ place, width: usageWidth });
    expect(layout.list).toBe(list);
    const { meta, profile, id, title, cwd, model, spare } = layout.columns;
    expect(3 + meta + profile + id + title + cwd + model + spare).toBe(list);
  });

  test("the message keeps 33 cells; beside it fit the folder, then the id, then the model; the age goes last", () => {
    expect(layoutFor(160).columns).toMatchObject({ title: 33, cwd: 25, id: 9, model: 16 });
    expect(layoutFor(140).columns).toMatchObject({ title: 33, cwd: 25, id: 9, model: 0 });
    expect(layoutFor(80).columns).toMatchObject({ title: 33, cwd: 25, id: 0, model: 0 });
    expect(layoutFor(70).columns).toMatchObject({ title: 33, cwd: 0, id: 9, model: 0 });
    expect(layoutFor(50).columns.meta).toBe(5);
    expect(layoutFor(40).columns.meta).toBe(0);
  });

  test("a row reads: age, profile, short id, the latest message, folder, the model at the end on its context use", () => {
    const state = stateWith("a", []);
    const listed = session("b", "the title");
    state.sessions.push({
      ...listed,
      profile: "agy",
      cwd: `${process.env["HOME"]}/projects/w`,
      lastMessage: "the latest words",
      model: "claude-opus-4-5",
      context: { usedTokens: 84_000, windowTokens: 200_000 },
    });
    const layout = layoutFor(160);
    const list = sessionList(state, layout, 10);
    const row =
      plain(list)
        .split("\n")
        .find((r) => r.includes("latest")) ?? "";
    expect(row).toMatch(/^ \S \S+ +agy +b +the latest words +~\/projects\/w +opus 4\.5 +$/u);
    expect(row.slice(-layout.columns.model).trim()).toBe("opus 4.5");
    const filled = list.chunks.filter(
      (c) => c.bg && c.text.trim() && "opus 4.5".includes(c.text.trim()),
    );
    expect(filled.length).toBeGreaterThan(0);
  });

  test("child sessions collapse under their parent with a count indicator and expand on toggle", () => {
    const state = stateWith("a", []);
    const now = Date.now();
    state.sessions = [
      { ...session("c", "child"), parentId: "p", lastMessage: "the child's words", updatedAt: now },
      { ...session("o", "other"), updatedAt: now - 1000 },
      { ...session("p", "parent"), updatedAt: now - 2000 },
    ];
    expect(visibleSessions(state).map((s) => s.id)).toEqual(["o", "p"]);
    const collapsed = plain(sessionList(state, layoutFor(140), 10)).split("\n");
    expect(collapsed[1]).toContain("▸1 parent");
    expect(collapsed.join("\n")).not.toContain("the child's words");

    state.expandedParents.add("p");
    expect(visibleSessions(state).map((s) => s.id)).toEqual(["o", "p", "c"]);
    const expanded = plain(sessionList(state, layoutFor(140), 10)).split("\n");
    expect(expanded[1]).toContain("▾1 parent");
    expect(expanded[2]).toContain("└─ the child's words");
    expect(expanded[1]).not.toContain("└─");
    expect(expanded[1]).not.toContain("├─");
  });

  test("nested sub-agents render depth-aware tree connectors and clip cleanly at narrow widths", () => {
    const state = stateWith("root", []);
    const now = Date.now();
    state.sessions = [
      { ...session("root", "root"), orchestrator: true, updatedAt: now },
      { ...session("c1", "first child"), parentId: "root", updatedAt: now - 100 },
      { ...session("gc1", "grandchild 1"), parentId: "c1", updatedAt: now - 200 },
      { ...session("gc2", "grandchild 2"), parentId: "c1", updatedAt: now - 300 },
      { ...session("c2", "second child"), parentId: "root", updatedAt: now - 400 },
      { ...session("gc3", "grandchild 3"), parentId: "c2", updatedAt: now - 500 },
    ];
    state.expandedParents = new Set(["root", "c1", "c2"]);
    const rows = plain(sessionList(state, layoutFor(140), 10)).split("\n");
    expect(rows[0]).toContain("◈ ▾5 root");
    expect(rows[1]).toContain("├─ ▾2 first child");
    expect(rows[2]).toContain("│  ├─ grandchild 1");
    expect(rows[3]).toContain("│  └─ grandchild 2");
    expect(rows[4]).toContain("└─ ▾1 second child");
    expect(rows[5]).toContain("   └─ grandchild 3");
    for (const width of [30, 50, 80]) {
      const layout = layoutFor(width);
      const narrow = plain(sessionList(state, layout, 10))
        .split("\n")
        .filter(Boolean);
      expect(narrow).toHaveLength(6);
      for (const row of narrow) {
        expect(cells(row)).toBe(layout.list);
      }
    }
  });

  test("the folder sits right before the model, or at the row's end without one", () => {
    const state = stateWith("a", []);
    state.sessions = [
      { ...session("m", "with a model"), model: "claude-opus-5-5" },
      session("n", "without one"),
    ];
    const layout = layoutFor(160);
    const [withModel = "", without = ""] = plain(sessionList(state, layout, 10)).split("\n");
    const folderEnd = (row: string) => cells(row.slice(0, row.indexOf("/work/project"))) + 13;
    expect(folderEnd(withModel)).toBe(layout.list - layout.columns.model - 1);
    expect(withModel).toContain("opus 5.5");
    expect(folderEnd(without)).toBe(layout.list - 1);
  });

  test.each([30, 50, 80, 140])(
    "rows are exactly the list width at %i cols, wide chars included",
    (width) => {
      const state = stateWith("a", []);
      state.sessions.push(session("w", "日本語のタイトル 🚀 emoji and more text that is long"));
      state.sessions.push(session("z", "é combining\nnewline\ttab"));
      const layout = layoutFor(width);
      const rows = plain(sessionList(state, layout, 10))
        .split("\n")
        .filter(Boolean);
      expect(rows).toHaveLength(5);
      for (const row of rows) {
        expect(cells(row)).toBe(layout.list);
      }
    },
  );

  test("a list with no room for rows never claims there are no sessions", () => {
    const state = stateWith("a", []);
    expect(plain(sessionList(state, layoutFor(80), 0))).not.toContain("no sessions");
    state.filter = "zzz";
    expect(plain(sessionList(state, layoutFor(80), 5))).toContain('no sessions match "zzz"');
  });

  test("the usage panel's rows fit inside its box at 100-129 columns; a long window label gets a row of its own", () => {
    const resetsAt = Date.now() + (23 * 60 + 45) * 60_000 + 30_000;
    const report = {
      ...usage,
      windows: [
        { label: "five hour window", usedPercent: 100, resetsAt },
        { label: "Claude and GPT · five hour", usedPercent: 7, resetsAt: null },
      ],
    };
    const { width } = layoutFor(110).usage;
    const text = plain(usagePanel([report], width));
    expect(text).toContain("↻23h45m");
    expect(text).toContain("Claude and GPT · five hour\n");
    expect(text).toMatch(/Claude and GPT · five hour\n +\S+ +7%/u);
    for (const row of text.split("\n")) expect(cells(row)).toBeLessThanOrEqual(width - 2);
  });

  test("the usage rows above a narrow list wrap a source's windows under its label, cutting none", () => {
    const resetsAt = Date.now() + (2 * 60 + 11) * 60_000 + 30_000;
    const windows = ["Gemini · weekly", "Gemini · five hour", "Claude and GPT · week"].map(
      (label, i) => ({ label, usedPercent: 10 * i, resetsAt }),
    );
    const reports = [
      { ...usage, label: "Antigravity", windows },
      { ...usage, label: "zai", windows: [], error: "authentication failed, the key was refused" },
    ];
    const rows = plain(usageRows(reports, 50)).split("\n");
    for (const row of rows) expect(cells(row)).toBeLessThanOrEqual(48);
    const text = rows.join("\n");
    for (const w of windows)
      expect(text).toContain(`${w.label} ${String(w.usedPercent).padStart(3)}% ↻2h11m`);
    expect(text.replace(/\s+/gu, " ")).toContain("authentication failed, the key was refused");
    expect(rows[1]).toMatch(/^ {11} /u);
    expect(text).not.toContain("…");
  });

  test("stale usage report with error still renders its previous windows in panel, rows, and summary", () => {
    const stale = { ...usage, label: "Codex", error: "network down" };
    const panel = plain(usagePanel([stale], 40));
    expect(panel).toContain("42%");
    expect(panel).toContain("stale");
    const rows = plain(usageRows([stale], 50));
    expect(rows).toContain("42%");
    expect(rows).toContain("stale");
    expect(plain(usageBorder([stale], 40, TONE.faint))).toContain("Codex 42%");
  });

  test("usage labels in panel, rows, and bottom border use each provider's color (codex is teal)", () => {
    expect(PROVIDER_COLOR.codex).toBe("#2fc4cc");
    const providers = new Map([
      ["zai", "claude" as const],
      ["codex", "codex" as const],
      ["agy", "agy" as const],
    ]);
    const reports: UsageReport[] = [
      { ...usage, source: "zai", label: "zai" },
      { ...usage, source: "codex", label: "Codex" },
      { ...usage, source: "agy", label: "Antigravity" },
    ];
    for (const styled of [
      usagePanel(reports, 40, providers),
      usageRows(reports, 60, providers),
      usageBorder(reports, 60, TONE.accent, providers),
    ]) {
      const fgOf = (text: string) => styled.chunks.find((c) => c.text.includes(text))?.fg;
      expect(fgOf("zai")).toEqual(RGBA.fromHex(PROVIDER_COLOR.claude));
      expect(fgOf("Codex")).toEqual(RGBA.fromHex(PROVIDER_COLOR.codex));
      expect(fgOf("Antigravity")).toEqual(RGBA.fromHex(PROVIDER_COLOR.agy));
    }
    const border = plain(usageBorder(reports, 60, TONE.accent, providers));
    expect(border).toStartWith("╰──");
    expect(border).toEndWith(" ─╯");
    expect(cells(border)).toBe(60);
  });

  test("without rows for the usage panel its summary goes to the list's border, never the status line", () => {
    expect(fitUsage(layoutFor(80), 3, 1).usage.place).toBe("border");
    const state = stateWith("b", []);
    state.usage = [{ ...usage, source: "codex", label: "Codex" }];
    const narrow = plain(statusLine(state, fitUsage(layoutFor(80), 3, 1)));
    expect(narrow).not.toContain("42%");
    const line = plain(usageBorder(state.usage, 30, TONE.faint));
    expect(line).toStartWith("╰──");
    expect(line).toEndWith(" Codex 42% ─╯");
    expect(cells(line)).toBe(30);
    expect(cells(plain(usageBorder(state.usage, 6, TONE.faint)))).toBe(6);
  });

  test("new output hint hides while settings or output covers the transcript", () => {
    const state = stateWith("a", []);
    state.unseen = true;
    const layout = layoutFor(100);
    expect(plain(infoBorder(state, layout, TONE.faint))).toContain("↓ new output");
    state.output = { text: "help" };
    expect(plain(infoBorder(state, layout, TONE.faint))).not.toContain("↓ new output");
    state.output = null;
    state.settings = {
      tab: "general",
      values: {
        composerStyle: "classic",
        panLocation: "left",
        listRefreshMs: 10_000,
        assistantBorder: true,
        agentOutput: "default",
        midTurn: "queue",
        worktree: "none",
        "worktreeCleanup.release": false,
        "worktreeCleanup.archive": false,
        permissions: "ask",
        askProfile: "codex",
        handoffChars: 48_000,
        consultChars: 48_000,
        compactAt: null,
        categorizationLevel: 1,
        "img.provider": "openrouter",
        "img.aspectRatio": null,
        "web.provider": "exa",
        ...experimentalSettings(EXPERIMENTAL_DEFAULTS),
        "handyman.profile": "claude",
        "handyman.model": null,
        "handyman.effort": null,
        "panchestrator.profile": "claude",
        "panchestrator.model": null,
        "panchestrator.effort": null,
        "panchestrator.permissions": null,
        "panchestrator.maxAgents": 4,
        "panchestrator.worktree": "worktree",
      },
      row: 0,
      profiles: ["claude"],
      models: {},
      host: null,
    };
    expect(plain(infoBorder(state, layout, TONE.faint))).not.toContain("↓ new output");
  });

  test("status line: the selection's model@effort in a bracket, no usage limits", () => {
    const at = new Date(2026, 0, 5, 12, 0).getTime();
    const state = stateWith("a", [prompt("b"), prompt("c"), prompt("c", "p2")]);
    state.sessions[0] = {
      ...session("a", "alpha"),
      model: "claude-opus-5-5",
      effort: "high",
      context: { usedTokens: 50_000, windowTokens: 200_000 },
    };
    state.usage = [
      {
        ...usage,
        windows: [
          { label: "session", usedPercent: 31, resetsAt: at + 200 * 60_000 },
          { label: "week", usedPercent: 4, resetsAt: at + 5 * 86_400_000 },
          { label: "week (opus)", usedPercent: 9, resetsAt: null },
        ],
      },
    ];
    const line = plain(statusLine(state, layoutFor(140)));
    expect(line).toContain("[ opus 5.5@high ]");
    expect(line).toContain("ctx 25% · 50k");
    expect(line).not.toContain("31%");
    expect(line).toContain("⚑ 2 waiting");
    expect(line).toMatch(/^ask +⚑ 2 waiting +\[ opus/u);
    expect(line).toContain("enter write");
    expect(line).not.toContain("/work");
    state.marked = new Set(["a", "b"]);
    expect(plain(statusLine(state, layoutFor(140)))).not.toContain("opus");
  });

  function info(state: TuiState, layout: Layout) {
    return plain(infoBorder(state, layout, TONE.faint));
  }

  test("info line: profile · the session's folder@branch · description in its own color; the target's state at the right end, no notice", () => {
    const id = "claude:f134c41b-a579-4016-83df-135ea118e8de";
    const state = stateWith(id, []);
    const cwd = "/work/repo/.claude/worktrees/ui/build-21-12-18-09";
    state.sessions.push({ ...session(id, "Streaming parser refactor that goes on and on"), cwd });
    state.git = { branch: "launch", dirty: false, upstream: true, ahead: 0, behind: 0 };
    const ui = { branch: "feat/ui", dirty: true, upstream: true, ahead: 2, behind: 1 };
    state.sessionGit = { cwd, info: ui };
    state.notice = "sent to claude";
    const styled = infoBorder(state, layoutFor(120), TONE.faint);
    const line = plain(styled);
    expect(line).toMatch(
      /^╭─ claude · repo\/ui\/build-21-12-18-09@feat\/ui ● ↑2 ↓1 · Streaming parser/u,
    );
    expect(line).toMatch(/─+ ● idle ─╮$/u);
    expect(line).not.toContain("sent to claude");
    expect(line).not.toContain("f134c41b");
    const description = styled.chunks.find((c) => c.text.startsWith("Streaming"));
    expect(description?.fg).toEqual(TONE.cream.color);
    expect(cells(line)).toBeLessThanOrEqual(120);
    state.sessionGit = {
      cwd,
      info: { ...ui, branch: "main", dirty: false, upstream: false, ahead: 0, behind: 0 },
    };
    state.marked = new Set(["a", "b", "c"]);
    state.unseen = true;
    const marked = info(state, layoutFor(120));
    expect(marked).toContain("@main  (no upstream) · 3 marked");
    const end = process.platform === "darwin" ? "fn+→" : "end";
    expect(marked).toEndWith(`─ ↓ new output · ${end} ─╮`);
    expect(cells(marked)).toBe(120);
  });

  test("the info line's folder: the selected session's, else and while orchestrating the cwd", () => {
    const state = stateWith(null, []);
    state.git = { branch: "main", dirty: false, upstream: true, ahead: 0, behind: 0 };
    expect(info(state, layoutFor(120))).toContain("/work@main");
    state.selected = "a";
    const info2 = { ...state.git, branch: "feat" };
    state.sessionGit = { cwd: "/work/project", info: info2 };
    expect(info(state, layoutFor(120))).toContain("/work/project@feat");
    state.focus = "orchestrate";
    expect(info(state, layoutFor(120))).toContain("/work@main");
  });

  test("a narrow info line drops the branch with what is said about it; the profile and description stay", () => {
    const state = stateWith("a", []);
    state.git = {
      branch: "feat/a-long-branch/06-12/23-55",
      dirty: true,
      upstream: false,
      ahead: 0,
      behind: 0,
    };
    state.notice = "failed to start: claude: not installed; agy: no login";
    const line = info(state, layoutFor(44));
    expect(line).toMatch(/claude · .*alpha/u);
    expect(line).not.toContain("fail");
    expect(line).not.toContain("upstream");
    expect(cells(line)).toBeLessThanOrEqual(44);
    expect(cells(info(state, layoutFor(20)))).toBeLessThanOrEqual(20);
    expect(cells(plain(statusLine(state, layoutFor(20))))).toBeLessThanOrEqual(20);
  });

  test("a framed style's borders keep their corners under long alerts and notices; a 1-column terminal draws", () => {
    const state = stateWith("a", []);
    state.connection = "reconnecting";
    state.notice = "failed to start: claude: not installed; agy: no login";
    const mascot = { width: 21, rows: 7 };
    for (const spec of Object.values(FRAMES)) {
      const foot = footGeometry(spec, 80, 30, mascot);
      const { top, bottom } = frameTexts(spec, state, foot, TONE.faint);
      expect(cells(plain(bottom))).toBe(foot.width);
      expect(plain(bottom)).toMatch(/─╯$/u);
      expect(cells(plain(top))).toBe(foot.width);
      expect(() =>
        frameTexts(spec, state, footGeometry(spec, 1, 30, mascot), TONE.faint),
      ).not.toThrow();
    }
  });

  test("git status: branch, dirt, upstream and how far it is ahead and behind", () => {
    const tracked = parseStatus(
      "# branch.oid 1234567890abcdef\n# branch.head main\n# branch.upstream origin/main\n# branch.ab +2 -1\n1 .M N... 100644 100644 100644 a b src/x.ts\n",
    );
    expect(tracked).toEqual({ branch: "main", dirty: true, upstream: true, ahead: 2, behind: 1 });
    const detached = parseStatus("# branch.oid 1234567890abcdef\n# branch.head (detached)\n");
    expect(detached).toEqual({
      branch: "1234567",
      dirty: false,
      upstream: false,
      ahead: 0,
      behind: 0,
    });
  });
});

describe("display width", () => {
  test("fit pads and clips by cells, never splitting wide chars", () => {
    expect(fit("日本語", 5)).toBe("日本…");
    expect(cells(fit("日本語", 4))).toBe(4);
    expect(fit("日本語", 4)).toBe("日… ");
    expect(fit("ab", 4)).toBe("ab  ");
    expect(clipCells("👩‍👩‍👧‍👦 family", 3)).toBe("👩‍👩‍👧‍👦…");
    expect(clipCells("anything", 0)).toBe("");
  });

  test("wrapCells and clipStart keep wide graphemes intact across boundary widths", () => {
    expect(wrapCells("abc", 5)).toEqual(["abc"]);
    expect(wrapCells("a日本b", 4)).toEqual(["a日", "本b"]);
    expect(wrapCells("🎉🎉a", 4)).toEqual(["🎉🎉", "a"]);
    expect(clipStart("/a/b", 10)).toBe("/a/b");
    expect(clipStart("/work/日本語", 7)).toBe("…日本語");
    expect(clipStart("ab🎉cd", 5)).toBe("…🎉cd");
  });

  test("wrapWords omits a blank row when leading spaces precede an oversize first word", () => {
    expect(wrapWords("  superlongword", 6)).toEqual(["superl", "ongwor", "d"]);
    expect(wrapWords("  longword", 8)).toEqual(["longword"]);
    expect(wrapWords("  hi superlong", 6)).toEqual(["  hi", "superl", "ong"]);
    expect(wrapWords("  hi there", 8)).toEqual(["  hi", "there"]);
    expect(wrapWords("", 6)).toEqual([""]);
    expect(wrapWords("  ", 6)).toEqual(["  "]);
  });

  test("eachLine decodes multi-chunk lines, split UTF-8 bytes, and CRLF", async () => {
    const raw = new TextEncoder().encode("first\r\n日本語-long-line\nlast");
    const chunks = [raw.slice(0, 6), raw.slice(6, 9), raw.slice(9, 15), raw.slice(15)];
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(chunk);
        }
        controller.close();
      },
    });
    const lines: string[] = [];
    await eachLine(stream, (line) => lines.push(line));
    expect(lines).toEqual(["first", "日本語-long-line", "last"]);
  });
});

describe("keys and groups", () => {
  test("shift letters and symbols resolve to their character", () => {
    const base = { ctrl: false, meta: false, shift: false };
    expect(keyName({ ...base, name: "r", sequence: "R", shift: true })).toBe("R");
    expect(keyName({ ...base, name: "G", sequence: "G" })).toBe("G");
    expect(keyName({ ...base, name: "/", sequence: "?", shift: true })).toBe("?");
    expect(keyName({ ...base, name: "space", sequence: " " })).toBe("space");
    expect(keyName({ ...base, name: "g", sequence: "\u0007", ctrl: true })).toBe("g");
  });

  test("a group shows ✓ only when all of its sessions are marked", () => {
    const state = stateWith("c", []);
    state.groups = [{ id: "g1", sessionIds: ["a", "b"], createdAt: 1, title: "pair" }];
    state.marked = new Set(["a"]);
    expect(plain(groupList(state, layoutFor(80), 5)).startsWith("✓")).toBe(false);
    state.marked.add("b");
    expect(plain(groupList(state, layoutFor(80), 5)).startsWith("✓")).toBe(true);
  });

  test("a group toggles its sessions as send targets and lists them", () => {
    const state = stateWith("a", [prompt("b")]);
    const group = { id: "g1", sessionIds: ["a", "b"], createdAt: 1, title: "review 日本" };
    state.groups = [group];
    expect(toggleGroupMarks(state, group)).toBe(true);
    expect([...state.marked]).toEqual(["a", "b"]);
    const row = plain(groupList(state, layoutFor(80), 5));
    expect(row).toContain("2× review 日本");
    expect(row.startsWith("✓?")).toBe(true);
    expect(cells(row.trimEnd().split("\n")[0] ?? "")).toBeLessThanOrEqual(78);
    expect(toggleGroupMarks(state, group)).toBe(false);
    expect(state.marked.size).toBe(0);
  });
});

describe("/new", () => {
  function starting(result: Pick<StartResult, "sessions" | "errors">) {
    const start = mock(async () => ({ group: null, ...result }));
    return { start } as unknown as PanClient;
  }

  test("names what started and what failed; only failures read as a failure", async () => {
    const state = stateWith("a", []);
    const failed = await runComposer(
      starting({ sessions: [], errors: ["claude: not installed", "agy: no login"] }),
      state,
      "/new claude,agy hi",
    );
    expect(failed.notice).toBe("failed to start: claude: not installed; agy: no login");
    const mixed = await runComposer(
      starting({ sessions: [session("x", "hi")], errors: ["agy: no login"] }),
      state,
      "/new claude,agy hi",
    );
    expect(mixed.notice).toBe("started claude · failed: agy: no login");
  });

  test("an agent written profile/model@effort starts on that model and effort", async () => {
    const client = starting({ sessions: [], errors: [] });
    await runComposer(client, stateWith("a", []), "/new claude@max,codex/gpt-6.2-astra@high hi");
    expect(client.start).toHaveBeenCalledWith(
      expect.objectContaining({
        agents: [
          { profile: "claude", effort: "max" },
          { profile: "codex", model: "gpt-6.2-astra", effort: "high" },
        ],
      }),
    );
  });
});

describe("transcript", () => {
  function withItems(items: Item[]) {
    const state = stateWith("a", []);
    state.timelines.set("a", { items, loaded: true });
    return state;
  }

  test("a user message without a time shows no 1970 date", () => {
    const state = withItems([{ id: "u1", kind: "user", text: "hi", at: 0 }]);
    const shown = plain(transcript(state, 40));
    expect(shown).toContain("▌ hi");
    expect(shown).not.toMatch(/19[67]\d/u);
  });

  test("a reply's rows, its profile header first, sit right of a bar in the session's provider color", () => {
    const text = "a reply long enough to wrap onto a second row\n\n```\ncode\n```";
    const state = withItems([{ id: "a1", kind: "assistant", text, at: 0 }]);
    const shown = transcript(state, 30);
    const rows = plain(shown).split("\n").filter(Boolean);
    expect(rows).toEqual([
      `▎ claude ${"─".repeat(21)}`,
      "▎ a reply long enough to wrap",
      "▎ onto a second row",
      "▎ ",
      "▎ │ code",
    ]);
    const bars = shown.chunks.filter((c) => c.text === "▎ ");
    expect(bars.map((c) => c.fg)).toEqual(rows.map(() => RGBA.fromHex(PROVIDER_COLOR.claude)));
  });

  test("an expanded failed tool keeps its output red", () => {
    const tool: Item = {
      id: "t1",
      kind: "tool",
      name: "Bash",
      action: "run",
      summary: "make",
      targets: ["make"],
      status: "failed",
      output: "err-1\nerr-2",
      at: 1,
    };
    const state = withItems([tool]);
    state.expanded.add("a");
    const output = transcript(state, 60).chunks.find((c) => c.text.includes("err-2"));
    expect(output?.fg).toEqual(TONE.red.color);
  });

  test("a user message keeps its indentation and tint to the end; empty thinking leaves no rows", () => {
    const state = withItems([
      { id: "u1", kind: "user", text: "def f():\n    return 1", at: 1 },
      { id: "r1", kind: "reasoning", text: "", at: 1 },
      { id: "a1", kind: "assistant", text: "ok", at: 1 },
      { id: "u2", kind: "user", text: "last", at: 1 },
    ]);
    const shown = transcript(state, 40);
    const rows = plain(shown).split("\n");
    expect(rows).toContain(`▌     return 1${" ".repeat(26)}`);
    expect(rows.filter((r) => r === "")).toHaveLength(2);
    expect(rows.at(-1)).toHaveLength(40);
  });

  test("a bare / runs nothing; the filter finds a session by the message its row shows", async () => {
    const send = mock(async () => undefined);
    const client = { runCommand: send, send } as unknown as PanClient;
    const state = stateWith("a", []);
    await expect(runComposer(client, state, "/")).rejects.toThrow("unknown command");
    expect(send).not.toHaveBeenCalled();
    state.sessions = [{ ...session("b", "title"), lastMessage: "the staging database" }];
    state.filter = "staging";
    expect(visibleSessions(state).map((s) => s.id)).toEqual(["b"]);
  });

  test("the transcript's key changes with its items, not with the draft", () => {
    const state = withItems([{ id: "a1", kind: "assistant", text: "hello", at: 1 }]);
    const before = transcriptKey(state, 80);
    state.draft = { text: "typing", attachments: [] };
    state.notice = "sent";
    expect(sameKey(before, transcriptKey(state, 80))).toBe(true);
    applyEvent(state, { type: "delta", sessionId: "a", itemId: "a1", text: " world" });
    expect(sameKey(before, transcriptKey(state, 80))).toBe(false);
  });

  test("markdown links carry hyperlink targets and skip targets over OpenTUI's byte limit", () => {
    const longUrl = `https://example.com/${"a".repeat(520)}`;
    const state = withItems([
      {
        id: "a1",
        kind: "assistant",
        text: `See [plan](vscode://file/a/plan.md) and [huge](${longUrl})`,
        at: 1,
      },
    ]);
    const shown = transcript(state, 80);
    expect(plain(shown)).toContain("See plan and huge");
    expect(plain(shown)).not.toContain("vscode://file/a/plan.md");
    const planChunk = shown.chunks.find((c) => c.text === "plan");
    const hugeChunk = shown.chunks.find((c) => c.text === "huge");
    expect(planChunk?.link).toEqual({ url: "vscode://file/a/plan.md" });
    expect(hugeChunk?.link).toBeUndefined();
  });

  test("setTimeline evicts oldest idle timelines past cap while keeping selected and running ones", () => {
    const state = stateWith("s1", []);
    state.turns.set("s2", Date.now());
    setTimeline(state, "s1", { items: [], loaded: true }, 3);
    setTimeline(state, "s2", { items: [], loaded: true }, 3);
    setTimeline(state, "s3", { items: [], loaded: true }, 3);
    setTimeline(state, "s4", { items: [], loaded: true }, 3);
    expect([...state.timelines.keys()]).toEqual(["s1", "s2", "s4"]);
    setTimeline(state, "s5", { items: [], loaded: true }, 3);
    expect([...state.timelines.keys()]).toEqual(["s1", "s2", "s5"]);
  });

  test("setTimeline and setSessions evict unpinned detached timelines and stale commands", () => {
    const state = stateWith("s1", []);
    state.sessions = [
      { ...session("s1", "One", 1), attached: false },
      { ...session("s2", "Two", 2), attached: false },
      { ...session("s3", "Three", 3), attached: true },
    ];
    state.commands.set("s2", [{ name: "foo", description: "", hint: "" }]);
    state.commands.set("s3", [{ name: "bar", description: "", hint: "" }]);
    setTimeline(state, "s2", { items: [], loaded: true });
    setTimeline(state, "s3", { items: [], loaded: true });
    setTimeline(state, "s1", { items: [], loaded: true });
    expect([...state.timelines.keys()].toSorted()).toEqual(["s1", "s3"]);
    setSessions(state, [
      { ...session("s1", "One", 1), attached: false },
      { ...session("s3", "Three", 3), attached: false },
    ]);
    expect([...state.timelines.keys()]).toEqual(["s1"]);
    expect([...state.commands.keys()]).toEqual([]);
  });

  test("a streaming reply re-parses only the text after its last finished paragraph; folded work is reused", () => {
    const tool: Item = {
      id: "t1",
      kind: "tool",
      name: "Read",
      action: "read",
      summary: "read a.ts",
      targets: ["a.ts"],
      status: "done",
      output: "",
      at: 1,
    };
    const text = "first\n\n```\ncode\n\nmore\n```\n\n- item\n\n  next";
    const reply: Item = { id: "a1", kind: "assistant", text, at: 0 };
    const state = withItems([{ id: "u1", kind: "user", text: "go", at: 0 }, tool, reply]);
    transcript(state, 60);
    const mdSpy = spyOn(markdown, "parseMarkdown");
    const targetSpy = spyOn(workMod, "shortTarget");
    try {
      applyEvent(state, { type: "delta", sessionId: "a", itemId: "a1", text: " more" });
      const shown = plain(transcript(state, 60));
      expect(shown).toContain(
        "▎ first\n▎ \n▎ │ code\n▎ │ \n▎ │ more\n▎ \n▎ • item\n▎ \n▎ next more",
      );
      expect(mdSpy.mock.calls.map(([arg]) => arg)).toEqual(["  next more"]);
      expect(targetSpy).not.toHaveBeenCalled();
    } finally {
      mdSpy.mockRestore();
      targetSpy.mockRestore();
    }
  });

  test("transcript caches immutable text items across streaming deltas and invalidates on width, provider, and midnight", () => {
    const dayOne = new Date(2026, 5, 10, 23, 59, 0);
    const dayTwo = new Date(2026, 5, 11, 0, 1, 0);
    setSystemTime(dayOne);
    const mdSpy = spyOn(markdown, "parseMarkdown");
    try {
      const user: Item = { id: "u1", kind: "user", text: "hello", at: dayOne.getTime() };
      const thought: Item = { id: "r1", kind: "reasoning", text: "hmm", at: dayOne.getTime() };
      const first: Item = {
        id: "a1",
        kind: "assistant",
        text: "first reply",
        at: dayOne.getTime(),
      };
      const tail: Item = { id: "a2", kind: "assistant", text: "streaming", at: dayOne.getTime() };
      const state = withItems([user, first]);
      state.expanded.add("a");

      // Render with `first` at the end so trimEnd runs on it; cached chunks must stay intact when `tail` is added.
      const initial = plain(transcript(state, 60));
      expect(initial).toContain("23:59");
      expect(mdSpy).toHaveBeenCalledTimes(1);

      state.timelines.get("a")!.items.push(thought, tail);
      const withTail = transcript(state, 60);
      expect(plain(withTail)).toMatch(
        /▎ first reply\n\nthinking · hmm\n▎ claude ─+ 23:59:00 \n▎ streaming/u,
      );
      expect(mdSpy).toHaveBeenCalledTimes(3);

      // Streaming delta only re-parses the changing tail item.
      applyEvent(state, { type: "delta", sessionId: "a", itemId: "a2", text: " more" });
      const streamed = transcript(state, 60);
      expect(plain(streamed)).toContain("streaming more");
      expect(mdSpy).toHaveBeenCalledTimes(4);

      // Provider change invalidates assistant lead color.
      state.sessions[0] = { ...state.sessions[0]!, provider: "codex" };
      const recolored = transcript(state, 60);
      const lead = recolored.chunks.find((c) => c.text === "claude");
      expect(lead?.fg).toEqual(RGBA.fromHex(PROVIDER_COLOR.codex));
      expect(mdSpy).toHaveBeenCalledTimes(6);

      // Midnight rollover updates both sides of the conversation.
      setSystemTime(dayTwo);
      const afterMidnight = plain(transcript(state, 60));
      expect(afterMidnight.match(/2026-06-10 23:59:00/gu)).toHaveLength(3);

      // Width change invalidates cached text items.
      mdSpy.mockClear();
      const narrow = transcript(state, 20);
      expect(plain(narrow)).toContain("streaming more");
      expect(mdSpy).toHaveBeenCalledTimes(3);
    } finally {
      mdSpy.mockRestore();
      setSystemTime();
    }
  });
});

const HOUR = 3_600_000;

describe("/filter", () => {
  function aged(id: string, profile: string, hours: number, lastMessage = ""): SessionInfo {
    const provider = profile === "work" ? "claude" : (profile as SessionInfo["provider"]);
    return {
      ...session(id, id, Date.now() - hours * HOUR),
      provider,
      profile,
      lastMessage,
    };
  }

  function listed(filter: string) {
    const state = initialState({
      cwd: "/work",
      permissions: "ask",
      filter,
      panchestrator: PANCHESTRATOR,
      sessionBackgrounds: SESSION_BACKGROUNDS,
      assistantBorder: true,
      agentOutput: "default",
      midTurn: "queue",
      store: EMPTY_STORE,
    });
    state.sessions = [
      aged("codex-12h", "codex", 12.5),
      aged("codex-2d", "codex", 2.5 * 24),
      aged("codex-old", "codex", 3.5 * 24),
      aged("claude-new", "claude", 1, "ask codex about it"),
      aged("work-new", "work", 13.5),
    ];
    return visibleSessions(state).map((s) => s.id);
  }

  test("an age keeps sessions active within it, its last unit included; a profile or provider keeps its own", () => {
    expect(listed("2d")).toEqual(["codex-12h", "codex-2d", "claude-new", "work-new"]);
    expect(listed("12h")).toEqual(["codex-12h", "claude-new"]);
    expect(listed("codex")).toEqual(["codex-12h", "codex-2d", "codex-old"]);
    expect(listed("codex 12h")).toEqual(["codex-12h"]);
    expect(listed("claude 1d")).toEqual(["claude-new", "work-new"]);
    expect(listed("work,codex 2d")).toEqual(["codex-12h", "codex-2d", "work-new"]);
    expect(listed("about 2d")).toEqual(["claude-new"]);
  });

  test("a bare number keeps that many most recent sessions, after the other words; a sub-session counts with its root", () => {
    expect(listed("1")).toEqual(["claude-new"]);
    expect(listed("2")).toEqual(["codex-12h", "claude-new"]);
    expect(listed("codex 2")).toEqual(["codex-12h", "codex-2d"]);
    expect(listed('"5"')).toEqual([]);
    const state = initialState({
      cwd: "/work",
      permissions: "ask",
      filter: "1",
      panchestrator: PANCHESTRATOR,
      sessionBackgrounds: SESSION_BACKGROUNDS,
      assistantBorder: true,
      agentOutput: "default",
      midTurn: "queue",
      store: EMPTY_STORE,
    });
    state.sessions = [
      { ...aged("child", "claude", 0.5), parentId: "root" },
      aged("other", "codex", 1),
      aged("root", "claude", 2),
    ];
    state.expandedParents.add("root");
    expect(visibleSessions(state).map((s) => s.id)).toEqual(["other"]);
    state.filter = "2";
    expect(visibleSessions(state).map((s) => s.id)).toEqual(["other", "root", "child"]);
  });

  test("unquoted words combine across fields; quotes match a literal phrase, including sources, ages and --flags", () => {
    const state = initialState({
      cwd: "/work",
      permissions: "ask",
      filter: "",
      panchestrator: PANCHESTRATOR,
      sessionBackgrounds: SESSION_BACKGROUNDS,
      assistantBorder: true,
      agentOutput: "default",
      midTurn: "queue",
      store: EMPTY_STORE,
    });
    state.sessions = [
      aged("codex-12h", "codex", 12.5, "fix --json output"),
      aged("claude-new", "claude", 1, "ask codex about it"),
    ];
    const run = (filter: string) => {
      state.filter = filter;
      return visibleSessions(state).map((s) => s.id);
    };
    expect(run("ask 2d it")).toEqual(["claude-new"]);
    expect(run("work about")).toEqual(["claude-new"]);
    expect(run('"ask codex about"')).toEqual(["claude-new"]);
    expect(run('"about ask"')).toEqual([]);
    expect(run('"--json"')).toEqual(["codex-12h"]);
    state.profiles = ["work"];
    expect(run("work")).toEqual([]);
    expect(run("work,codex")).toEqual(["codex-12h"]);
  });

  test("groups match by source, latest member activity, and text terms", () => {
    const state = initialState({
      cwd: "/work",
      permissions: "ask",
      filter: "",
      panchestrator: PANCHESTRATOR,
      sessionBackgrounds: SESSION_BACKGROUNDS,
      assistantBorder: true,
      agentOutput: "default",
      midTurn: "queue",
      store: EMPTY_STORE,
    });
    const now = Date.now();
    state.sessions = [aged("codex-new", "codex", 2), aged("claude-old", "claude", 5 * 24)];
    state.groups = [
      {
        id: "g1",
        title: "migrate auth",
        sessionIds: ["codex-new"],
        createdAt: now - 5 * 24 * HOUR,
      },
      { id: "g2", title: "old review", sessionIds: ["claude-old"], createdAt: now - 5 * 24 * HOUR },
    ];
    const run = (filter: string) => {
      state.filter = filter;
      return visibleGroups(state).map((g) => g.id);
    };
    expect(run("2d")).toEqual(["g1"]);
    expect(run("codex")).toEqual(["g1"]);
    expect(run('"migrate auth"')).toEqual(["g1"]);
    expect(run("claude 2d")).toEqual([]);
    expect(run("1")).toHaveLength(1);
  });

  test("--set-default saves a filter and applies it; --clear-default only drops the saved one; --clear drops both", async () => {
    const client = {} as PanClient;
    const state = initialState({
      cwd: "/work",
      permissions: "ask",
      filter: "",
      panchestrator: PANCHESTRATOR,
      sessionBackgrounds: SESSION_BACKGROUNDS,
      assistantBorder: true,
      agentOutput: "default",
      midTurn: "queue",
      store: EMPTY_STORE,
    });
    expect(await runComposer(client, state, "/filter --set-default agy 12h")).toMatchObject({
      defaultFilter: "agy 12h",
    });
    expect(state.filter).toBe("agy 12h");
    expect(await runComposer(client, state, "/filter --clear-default")).toMatchObject({
      defaultFilter: null,
    });
    expect(state.filter).toBe("agy 12h");
    const cleared = await runComposer(client, state, "/filter --clear");
    expect(cleared).toMatchObject({ defaultFilter: null });
    expect(state.filter).toBe("");
    expect(await runComposer(client, state, "/filter 2d")).not.toHaveProperty("defaultFilter");
    expect(await runComposer(client, state, '/filter "--json"')).not.toHaveProperty(
      "defaultFilter",
    );
    expect(state.filter).toBe('"--json"');
    await expect(runComposer(client, state, "/filter --set-default")).rejects.toThrow(
      "--set-default",
    );
    await expect(runComposer(client, state, "/filter --set-default --clear")).rejects.toThrow(
      "--set-default",
    );
    await expect(runComposer(client, state, "/filter --nope")).rejects.toThrow("--clear-default");
    await expect(runComposer(client, state, "/img")).rejects.toThrow("usage: /img PROMPT");
  });
});

describe("edge cases", () => {
  test("a usage bar below 0% is empty, not a RangeError", () => {
    expect(bar(-20, 4)).toBe("░░░░");
  });
});

describe("/amphetamine", () => {
  test("toggles on/off, supports explicit on/off, reports setup hint when idle-only, and renders status indicator", async () => {
    let current = { active: false, lidClosed: false };
    let lidClosed = false;
    const amphetamine = mock(async (next?: boolean) => {
      if (next !== undefined) {
        current = next ? { active: true, lidClosed } : { active: false, lidClosed: false };
      }
      return current;
    });
    const client = { amphetamine } as unknown as PanClient;
    const state = stateWith("a", []);

    expect(plain(statusLine(state, layoutFor(100)))).not.toContain("awake");

    const idleOn = await runComposer(client, state, "/amphetamine");
    expect(state.amphetamine).toEqual({ active: true, lidClosed: false });
    expect(idleOn.notice).toContain("idle only");
    expect(idleOn.output?.text).toContain("pmset -a disablesleep");
    expect(plain(statusLine(state, layoutFor(100)))).toContain("⚡ awake");

    const off = await runComposer(client, state, "/amphetamine");
    expect(state.amphetamine).toEqual({ active: false, lidClosed: false });
    expect(off.notice).toBe("amphetamine off");
    expect(plain(statusLine(state, layoutFor(100)))).not.toContain("awake");

    lidClosed = true;
    const lidOn = await runComposer(client, state, "/amphetamine on");
    expect(state.amphetamine).toEqual({ active: true, lidClosed: true });
    expect(lidOn.notice).toContain("lid-closed");
    expect(plain(statusLine(state, layoutFor(100)))).toContain("⚡ awake+lid");

    await runComposer(client, state, "/amphetamine off");
    expect(state.amphetamine).toEqual({ active: false, lidClosed: false });
    await expect(runComposer(client, state, "/amphetamine maybe")).rejects.toThrow("usage:");
  });

  test("slash completion offers choices for /perm and /amphetamine arguments", () => {
    const empty = { commands: [], models: [], model: null };
    expect(choiceMatches("/perm ", empty).map((c) => c.value)).toEqual(["ask", "auto", "full"]);
    expect(completeSlash("/perm f", empty)).toBe("/perm full ");
    expect(choiceMatches("/amphetamine ", empty).map((c) => c.value)).toEqual(["on", "off"]);
    expect(completeSlash("/amphetamine o", empty)).toBe("/amphetamine o");
    expect(completeSlash("/amphetamine of", empty)).toBe("/amphetamine off ");
  });
});

describe("panchestrator TUI and live session status", () => {
  test("optionLetter maps macOS π to p; /chestrator invokes client.orchestrate and expands parent", async () => {
    expect(optionLetter({ name: "π", sequence: "π", ctrl: false, meta: false, shift: false })).toBe(
      "p",
    );
    const created = { ...session("claude:orch1", "build it"), orchestrator: true };
    const orchestrate = mock(async () => created);
    const client = { orchestrate } as unknown as PanClient;
    const state = stateWith("a", []);
    const res = await runComposer(client, state, "/chestrator build it");
    expect(orchestrate).toHaveBeenCalledTimes(1);
    expect(res.reveal).toBe("claude:orch1");
    expect(state.expandedParents.has("claude:orch1")).toBe(true);
    await expect(runComposer(client, state, "/chestrator")).rejects.toThrow("usage:");
  });

  test("sessionList shows live working status + active tint on unselected running/waiting rows and ◈ badge for orchestrators", () => {
    const state = stateWith("a", []);
    state.sessions = [
      { ...session("a", "alpha", 3), orchestrator: true },
      { ...session("b", "beta", 2), state: "running", status: "Editing app.ts" },
      { ...session("c", "gamma", 1), state: "idle", status: "" },
    ];
    const rendered = sessionList(state, layoutFor(140), 5);
    const text = plain(rendered);
    expect(text).toContain("◈ alpha");
    expect(text).toContain("Editing app.ts");
    expect(text).not.toContain("beta");
    expect(text).toContain("gamma");

    const selected = rendered.chunks.find((c) => c.text.includes("alpha"));
    const running = rendered.chunks.find((c) => c.text.includes("Editing app.ts"));
    const idle = rendered.chunks.find((c) => c.text.includes("gamma"));
    expect(selected?.bg).toEqual(RGBA.fromHex("#2e3452"));
    expect(running?.bg).toEqual(RGBA.fromHex("#10362b"));
    expect(idle?.bg).toBeUndefined();
  });

  test("a collapsed category tracks member activity even before a waiting prompt arrives", () => {
    const state = stateWith("a", []);
    state.categorized = true;
    setCategory(state, ["b"], "shipping");
    for (const phase of ["starting", "running", "waiting", "idle"] as const) {
      state.sessions[1] = { ...session("b", "beta", 2), state: phase };
      const header = sessionList(state, layoutFor(140), 5).chunks.find((c) =>
        c.text.includes("shipping"),
      );
      expect(header?.bg).toEqual(RGBA.fromHex("#392a1b"));
      expect(Boolean((header?.attributes ?? 0) & TextAttributes.BOLD)).toBe(phase !== "idle");
    }
  });

  test("the launch bar expands all and only shows the configured model and effort for its coordinator", () => {
    const state = stateWith("a", []);
    state.focus = "orchestrate";
    state.profiles = ["claude", "codex", "agy", "local"];
    state.profileProviders.set("local", "codex");
    state.panchestrator = {
      ...PANCHESTRATOR,
      allowedProfiles: ["all"],
      model: "opus",
      effort: "high",
    };
    const room = { width: 120, rows: 4, spare: 4, most: 4 };
    const bar = promptBar(state, room);
    expect(bar.lines).toBe(2);
    expect(plain(bar.content)).toContain("claude/opus@high");
    expect(plain(bar.content)).toMatch(/\[✓\] claude +\[✓\] codex +\[✓\] agy +\[ \] local/u);
    state.orchestrateProfile = "local";
    const changed = promptBar(state, room).content;
    expect(plain(changed)).not.toMatch(/opus|high/u);
    expect(changed.chunks.find((c) => c.text === "local")?.fg).toEqual(
      RGBA.fromHex(PROVIDER_COLOR.codex),
    );
    const info = plain(infoBorder(state, layoutFor(140), TONE.orange));
    expect(info).toContain("panchestrator · local · max 4 · allow claude, codex, agy");
    state.prompts = [prompt("a")];
    expect(plain(promptBar(state, room).content)).not.toContain("panchestrator");
  });

  test("a narrow allow strip keeps the focused worker visible in its provider color", () => {
    const state = stateWith(null, []);
    state.focus = "orchestrate";
    state.profiles = ["claude", "codex", "agy"];
    state.orchestratePick = 2;
    const width = 28;
    const { content } = promptBar(state, { ...TALL, width });
    const selected = content.chunks.find((c) => c.text === "[✓] agy");
    expect(selected?.bg).toEqual(TONE.select.color);
    expect(selected?.fg).toEqual(RGBA.fromHex(PROVIDER_COLOR.agy));
    for (const row of plain(content).split("\n")) {
      expect(cells(row)).toBeLessThanOrEqual(width);
    }
  });

  test("orchestrate focus keeps the label in the info border and launch controls in the status line", () => {
    const state = stateWith("a", []);
    state.panchestrator = {
      profile: "agy",
      model: "gemini-pro",
      maxAgents: 3,
      permissions: "auto",
      worktree: "worktree",
    };
    state.focus = "orchestrate";
    const status = plain(statusLine(state, layoutFor(120)));
    const info = plain(infoBorder(state, layoutFor(120), TONE.orange));
    expect(status).not.toContain("panchestrator");
    expect(status).toMatch(/^auto +enter launch/u);
    expect(info).toContain("◈ panchestrator · agy/gemini-pro · max 3");
    expect(info).toContain("⌥p / esc cancel");
  });
});

const START = 1_000_000;

function engagedMascot(state: TuiState) {
  const mascot = initialMascot();
  handleMascotEvent(mascot, state, { type: "interact" }, START);
  return mascot;
}

function emitItem(state: TuiState, mascot: MascotState, sessionId: string, item: Item) {
  const event = { type: "item", sessionId, item } as const;
  applyEvent(state, event);
  handleMascotEvent(mascot, state, { type: "pan", event }, item.at);
}

function failedTool(id: string, at = START): Item {
  return {
    id,
    kind: "tool",
    name: "Bash",
    action: "run",
    summary: id,
    targets: [],
    status: "failed",
    output: "err",
    at,
  };
}

function emitFailures(state: TuiState, mascot: MascotState, id: string, ids: string[], at = START) {
  for (const tool of ids) {
    emitItem(state, mascot, id, failedTool(tool, at));
  }
}

function timingAt(state: TuiState, mascot: MascotState, now: number) {
  return [deriveMascotMood(state, mascot, now), nextMascotDeadline(state, mascot, now)];
}

test("mascot counts distinct failures across a steer and resets on the next turn", () => {
  const state = stateWith("a", []);
  const mascot = engagedMascot(state);
  state.turns.set("a", START);
  emitFailures(state, mascot, "a", ["1", "2", "1"]);
  expect(deriveMascotMood(state, mascot, START)).toBe("cooking");
  emitItem(state, mascot, "a", { kind: "user", id: "u", text: "steer", at: START });
  emitItem(state, mascot, "a", failedTool("3"));
  expect(deriveMascotMood(state, mascot, START)).toBe("angry");
  const next = START + ANGRY_FLASH_MS;
  const event = { type: "turn", sessionId: "a", phase: "started", error: null } as const;
  handleMascotEvent(mascot, state, { type: "pan", event }, next);
  emitItem(state, mascot, "a", failedTool("4", next));
  expect(deriveMascotMood(state, mascot, next)).toBe("cooking");
});

test("mascot flashes only for current targets until the last flash expires, even over a prompt", () => {
  const state = stateWith("a", [prompt("b")]);
  const mascot = engagedMascot(state);
  emitFailures(state, mascot, "a", ["1", "2", "3"]);
  state.marked.add("b");
  expect(timingAt(state, mascot, START)).toEqual(["confused", null]);
  emitFailures(state, mascot, "b", ["1", "2", "3"], START + 500);
  state.marked.add("a");
  const end = START + 500 + ANGRY_FLASH_MS;
  expect(nextMascotDeadline(state, mascot, START + 500)).toBe(end);
  expect(deriveMascotMood(state, mascot, end - 1)).toBe("angry");
  expect(deriveMascotMood(state, mascot, end)).toBe("confused");
});

test("mascot keeps prompts visible over drafts, orchestration and a pending send", () => {
  const state = stateWith("a", [prompt("b")]);
  const mascot = initialMascot();
  state.focus = "orchestrate";
  state.draft = { text: "launch!!", attachments: [] };
  expect(deriveMascotMood(state, mascot)).toBe("confused");
  handleMascotEvent(mascot, state, { type: "submit", text: "build", focus: state.focus });
  expect(deriveMascotMood(state, mascot)).toBe("confused");
  state.prompts = [];
  expect(deriveMascotMood(state, mascot)).toBe("cooking");
  handleMascotEvent(mascot, state, { type: "submitted" });
  expect(deriveMascotMood(state, mascot)).toBe("angry");
});

test("mascot draft overrides pause the turn clock display", () => {
  const state = stateWith("a", []);
  const mascot = engagedMascot(state);
  state.turns.set("a", START);
  state.focus = "composer";
  for (const [draft, mood] of [
    ["/consult codex", "confused"],
    ["/new claude", "happy"],
    ["/chestrator build", "orchestrating"],
  ] as const) {
    state.draft = { text: draft, attachments: [] };
    expect(timingAt(state, mascot, START)).toEqual([mood, null]);
  }
  state.draft = { text: "build", attachments: [] };
  state.focus = "orchestrate";
  expect(timingAt(state, mascot, START)).toEqual(["orchestrating", null]);
});

test("mascot inspects the list after engagement until idle sleep, unless a target is running", () => {
  const state = stateWith("a", []);
  const mascot = initialMascot();
  expect(timingAt(state, mascot, START)).toEqual(["happy", null]);
  handleMascotEvent(mascot, state, { type: "interact" }, START);
  const sleep = START + SLEEPY_MS + 1;
  expect(timingAt(state, mascot, sleep - 1)).toEqual(["inspecting", sleep]);
  expect(timingAt(state, mascot, sleep)).toEqual(["sleeping", null]);
  state.turns.set("a", START);
  expect(timingAt(state, mascot, sleep)).toEqual(["angry", null]);
});

function typeDraft(state: TuiState, mascot: MascotState, text: string, now: number) {
  state.draft = { text: text, attachments: [] };
  handleMascotEvent(mascot, state, { type: "draft", typed: true }, now);
}

test("only consecutive exclamations override a typed question and its deadline", () => {
  const state = stateWith("a", []);
  state.focus = "composer";
  const mascot = engagedMascot(state);
  typeDraft(state, mascot, "why? ! now!", START);
  const end = START + 3000;
  expect(timingAt(state, mascot, START)).toEqual(["confused", end]);
  typeDraft(state, mascot, "why? !! now!", START + 500);
  expect(timingAt(state, mascot, START + 500)).toEqual(["angry", null]);
  typeDraft(state, mascot, "why? !", end - 1);
  expect(timingAt(state, mascot, end - 1)).toEqual(["confused", end]);
  expect(timingAt(state, mascot, end)).toEqual(["happy", START + SLEEPY_MS + 1]);
});

test("mascot skips cooking on a numeric prompt answer", () => {
  const state = stateWith("a", []);
  state.focus = "composer";
  const mascot = initialMascot();
  handleMascotEvent(mascot, state, { type: "submit", text: "/1", focus: "composer" }, START);
  expect(deriveMascotMood(state, mascot, START)).toBe("happy");
  expect(nextMascotDeadline(state, mascot, START)).toBe(START + SLEEPY_MS + 1);
});

test("mascot sleeps after the latest marked activity and wakes to a marked question", () => {
  const state = stateWith("a", []);
  const mascot = engagedMascot(state);
  state.focus = "composer";
  state.marked = new Set(["b", "c"]);
  setTimeline(state, "b", {
    loaded: true,
    items: [{ id: "q", kind: "assistant", text: "**Continue?**", at: START }],
  });
  const event = { type: "turn", sessionId: "c", phase: "ended", error: null } as const;
  handleMascotEvent(mascot, state, { type: "pan", event }, START + 500);
  const end = START + 500 + SLEEPY_MS + 1;
  expect(nextMascotDeadline(state, mascot, START + 500)).toBe(end);
  expect(deriveMascotMood(state, mascot, end - 1)).toBe("confused");
  expect(timingAt(state, mascot, end)).toEqual(["sleeping", null]);
  handleMascotEvent(mascot, state, { type: "interact" }, end);
  expect(deriveMascotMood(state, mascot, end)).toBe("confused");
});

test("mascot uses the interaction clock even without a session", () => {
  const state = stateWith(null, []);
  state.sessions = [];
  state.focus = "composer";
  const mascot = engagedMascot(state);
  const end = START + SLEEPY_MS + 1;
  expect(nextMascotDeadline(state, mascot, START)).toBe(end);
  expect(deriveMascotMood(state, mascot, end)).toBe("sleeping");
  handleMascotEvent(mascot, state, { type: "interact" }, end);
  expect(deriveMascotMood(state, mascot, end)).toBe("happy");
  expect(nextMascotDeadline(state, mascot, end)).toBe(end + SLEEPY_MS + 1);
});

test("mascot times the earliest marked turn across both mood boundaries", () => {
  const state = stateWith("a", []);
  const mascot = engagedMascot(state);
  state.marked = new Set(["b", "c"]);
  state.turns.set("b", START + 500);
  state.turns.set("c", START);
  const confused = START + TURN_CONFUSED_MS + 1;
  const angry = START + TURN_ANGRY_MS + 1;
  expect(timingAt(state, mascot, confused - 1)).toEqual(["cooking", confused]);
  expect(timingAt(state, mascot, confused)).toEqual(["confused", angry]);
  expect(deriveMascotMood(state, mascot, angry - 1)).toBe("confused");
  expect(timingAt(state, mascot, angry)).toEqual(["angry", null]);
});

test("mascot recovers the latest timestamped user message on mid-turn attach", () => {
  const state = stateWith("a", []);
  const mascot = engagedMascot(state);
  const now = START + TURN_CONFUSED_MS + 1;
  state.sessions = [{ ...session("a", "alpha", now), state: "running" }];
  setTimeline(state, "a", {
    loaded: true,
    items: [
      { id: "old", kind: "user", text: "first", at: 1 },
      { id: "u", kind: "user", text: "second", at: START },
      { id: "a", kind: "assistant", text: "working", at: now },
    ],
  });
  expect(deriveMascotMood(state, mascot, now)).toBe("confused");
  expect(nextMascotDeadline(state, mascot, now)).toBe(START + TURN_ANGRY_MS + 1);
});

test("mascot holds the first observed start through updates until the session stops", () => {
  const state = stateWith("a", []);
  const mascot = engagedMascot(state);
  state.sessions = [{ ...session("a", "alpha", START), state: "starting" }];
  expect(nextMascotDeadline(state, mascot, START)).toBe(START + TURN_CONFUSED_MS + 1);
  const now = START + TURN_ANGRY_MS + 1;
  state.sessions = [{ ...session("a", "alpha", now), state: "running" }];
  expect(deriveMascotMood(state, mascot, now)).toBe("angry");
  state.sessions = [session("a", "alpha", now)];
  expect(timingAt(state, mascot, now)).toEqual(["inspecting", now + SLEEPY_MS + 1]);
  state.sessions = [{ ...session("a", "alpha", now), state: "running" }];
  expect(deriveMascotMood(state, mascot, now)).toBe("cooking");
});

function checkAnimation(mascot: MascotState) {
  const animation = MASCOT_ART[mascot.mood][mascot.variant];
  const cycle = animation.sequence ?? animation.frames;
  const frames = new Set<string>();
  for (let i = 0; i < cycle.length; i += 1) {
    const styled = mascotStyledText(mascot);
    frames.add(JSON.stringify(styled.chunks));
    const rows = plain(styled).split("\n");
    expect(rows).toHaveLength(MASCOT_ROWS);
    expect(rows.at(-1)).toBe("");
    expect(Math.max(...rows.map((row) => cells(row)))).toBeLessThanOrEqual(MASCOT_WIDTH);
    stepMascotFrame(mascot);
  }
  expect(frames.size).toBeGreaterThan(1);
}

test("every mascot variant animates within the composer slot", () => {
  for (const mood of [
    "happy",
    "confused",
    "cooking",
    "angry",
    "sleeping",
    "inspecting",
    "orchestrating",
    "handyman",
  ] as const) {
    for (const variant of [0, 1, 2] as const) {
      checkAnimation({ ...initialMascot(), mood, variant });
    }
  }
});

test("optionLetter decodes meta and Finnish Mac chords for archive (opt+d / ∂) and enhance (shift+opt+e / É)", () => {
  expect(
    optionLetter({ name: "d", sequence: "\x1bd", ctrl: false, meta: true, shift: false }),
  ).toBe("d");
  expect(optionLetter({ name: "∂", sequence: "∂", ctrl: false, meta: false, shift: false })).toBe(
    "d",
  );
  expect(optionLetter({ name: "e", sequence: "\x1bE", ctrl: false, meta: true, shift: true })).toBe(
    "E",
  );
  expect(optionLetter({ name: "É", sequence: "É", ctrl: false, meta: false, shift: false })).toBe(
    "E",
  );
});

test("handyman mood takes priority over idle moods while handymanBusy > 0", () => {
  const state = stateWith("a", []);
  const mascot = engagedMascot(state);
  expect(deriveMascotMood(state, mascot, START)).toBe("inspecting");
  state.handymanBusy = 1;
  expect(deriveMascotMood(state, mascot, START)).toBe("handyman");
  expect(deriveMascotMood(state, mascot, START + SLEEPY_MS + 1000)).toBe("handyman");
  state.handymanBusy = 0;
  expect(deriveMascotMood(state, mascot, START)).toBe("inspecting");
});

describe("category colors", () => {
  test("a rename carries the color, a merge keeps the joined category's, an emptied category drops it", () => {
    const state = stateWith(null, []);
    setCategory(state, ["a"], "red");
    setCategory(state, ["b"], "plain");
    state.categoryColors.set("red", "red");
    renameCategory(state, "red", "hot");
    expect(Object.fromEntries(state.categoryColors)).toEqual({ hot: "red" });
    renameCategory(state, "hot", "hot");
    expect(Object.fromEntries(state.categoryColors)).toEqual({ hot: "red" });
    renameCategory(state, "hot", "plain");
    expect(Object.fromEntries(state.categoryColors)).toEqual({});

    state.categoryColors.set("plain", "blue");
    setCategory(state, ["a", "b"], null);
    setCategory(state, ["c"], "plain");
    expect(Object.fromEntries(state.categoryColors)).toEqual({});
  });
});

describe("curated categories", () => {
  function curated(id: string, category: string | null) {
    return { id, name: id, category, error: null };
  }

  test("existing categories win, a new one is made from one proposal, placed sessions stay", () => {
    const state = stateWith(null, []);
    state.categories = new Map([
      ["a", "Auth"],
      ["b", "Auth"],
    ]);
    const result = applyCurated(state, [
      curated("a", "infra"),
      curated("b", "billing"),
      curated("c", "auth"),
      ...["d", "e", "f", "g"].map((id) => curated(id, id === "d" ? "Docs" : "docs")),
      ...["h", "i", "j"].map((id) => curated(id, "infra")),
      curated("k", "ops"),
    ]);
    expect(result).toEqual({ placed: 9, created: ["Docs", "infra", "ops"] });
    expect(Object.fromEntries(state.categories)).toEqual({
      a: "Auth",
      b: "Auth",
      c: "Auth",
      d: "Docs",
      e: "Docs",
      f: "Docs",
      g: "Docs",
      h: "infra",
      i: "infra",
      j: "infra",
      k: "ops",
    });
  });

  test("/curate passes already-categorized and child session IDs in skipCategoryIds", async () => {
    const state = stateWith("a", []);
    state.sessions = [
      session("a", "a"),
      session("b", "b"),
      { ...session("child", "child"), parentId: "b" },
      { ...session("orphan", "orphan"), parentId: "gone" },
    ];
    state.categories = new Map([["a", "Auth"]]);
    const calls: unknown[] = [];
    const client = {
      curate: async (req: unknown) => {
        calls.push(req);
        return { entries: [] };
      },
    } as unknown as PanClient;
    await runComposer(client, state, "/curate all");
    expect(calls).toEqual([
      {
        filter: "all",
        categories: ["Auth"],
        skipCategoryIds: ["a", "child"],
      },
    ]);
  });
});

test("task-list leaves the transcript alone on hidden deltas and unrelated session changes", () => {
  const state = stateWith("a", []);
  state.agentOutput = "task-list";
  state.sessions[0]!.state = "running";
  const items: Item[] = Array.from({ length: 5000 }, (_, i) => ({
    id: String(i),
    kind: "assistant",
    text: "working",
    at: i,
  }));
  state.timelines.set("a", { items, loaded: true });
  const before = transcriptKey(state, 80);
  applyEvent(state, { type: "delta", sessionId: "a", itemId: "4999", text: "..." });
  expect(sameKey(before, transcriptKey(state, 80))).toBe(true);
  applyEvent(state, { type: "session", session: session("z", "unrelated") });
  expect(sameKey(before, transcriptKey(state, 80))).toBe(true);
  applyEvent(state, { type: "session", session: { ...session("w", "child"), parentId: "a" } });
  expect(sameKey(before, transcriptKey(state, 80))).toBe(false);
});
