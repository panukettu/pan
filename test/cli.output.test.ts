import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import path from "node:path";

import { writeDaemonInfo } from "../src/cli/daemon.ts";
import { hitLines } from "../src/cli/output.ts";
import { Pan } from "../src/core/pan.ts";
import { serve } from "../src/server/server.ts";
import type { SessionInfo, StartResult, TranscriptHit } from "../src/types.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";

const CLI = path.join(import.meta.dir, "..", "src", "cli", "cli.ts");
const ESC = "\u001B[";
const CLAUDE_TRUECOLOR = `${ESC}38;2;217;119;87m`;
const CLAUDE_256 = `${ESC}38;5;173m`;
const WIDTH = 140;

/** A fake core served from this process, published in a scratch home the CLI runs against. */
const home = tempHome();
const { world, drivers } = fakeDrivers();
const pan = new Pan({
  config: testConfig(home),
  drivers,
  bridge: (t) => ({
    url: "http://127.0.0.1:7433/mcp",
    headers: { "x-pan-session": t },
    instructions: "use pan",
  }),
});
const token = "output-token";
const server = serve(pan, 0, { token });
writeDaemonInfo({ port: server.port ?? 0, pid: process.pid, token, home });

/** A saved session with a title of double-width characters; listings are cached, so it exists from the start. */
const wide = {
  nativeId: "wide-title",
  title: "日本語のタイトル".repeat(20),
  lastMessage: "",
  cwd: "/work/wide",
  updatedAt: Date.now(),
  model: null,
  effort: null,
  context: null,
  busyElsewhere: false,
};
world.saved.set(`claude:${wide.nativeId}`, { session: wide, items: [] });

const OSC52 = "\u001B]52;c;YWJj\u0007";
const CLEAR = "\u001B[2J";
const ESC_ID = "claude:esc-session";
world.saved.set(ESC_ID, {
  session: {
    nativeId: "esc-session",
    title: `safe${OSC52}title${CLEAR}`,
    lastMessage: "",
    cwd: "/work/esc",
    updatedAt: Date.now(),
    model: null,
    effort: null,
    context: null,
    busyElsewhere: false,
  },
  items: [
    {
      id: "a1",
      kind: "assistant",
      text: `hi ${OSC52}there ${CLEAR}[ok](https://example.com)`,
      at: Date.now(),
    },
  ],
});

let group: StartResult;
let asking: SessionInfo;

beforeAll(async () => {
  group = await pan.start({
    agents: [{ profile: "claude" }, { profile: "codex" }],
    cwd: "/work/pan",
    text: "FAST **bold** `code` [a](vscode://x)",
  });
  const permit = await pan.start({
    agents: [{ profile: "claude" }],
    cwd: "/work/other",
    text: "PERMIT x",
  });
  asking = permit.sessions[0]!;
  const deadline = Date.now() + 3000;
  while ((await pan.pending()).length === 0 && Date.now() < deadline) await Bun.sleep(10);
});

afterAll(async () => {
  await server.stop(true);
  await pan.dispose();
});

const TERMINAL_VARS = new Set(["FORCE_COLOR", "NO_COLOR", "COLORTERM", "TERM"]);

/** The inherited env without color or terminal preferences, so each test sets its own. */
function baseEnv(extra: Record<string, string>) {
  const inherited = Object.entries(process.env).filter(([key]) => !TERMINAL_VARS.has(key));
  return { ...Object.fromEntries(inherited), PAN_HOME: home, PAN_PORT: "0", ...extra };
}

/** Run the CLI with stdout piped. */
async function cli(args: string[], env: Record<string, string> = {}) {
  const proc = Bun.spawn([process.execPath, CLI, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: 10_000,
    env: baseEnv(env),
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
}

/** Run the CLI in a pseudo-terminal until its output contains `last`. */
async function tty(args: string[], env: Record<string, string>, last: string) {
  const decoder = new TextDecoder();
  let output = "";
  const proc = Bun.spawn([process.execPath, CLI, ...args], {
    env: baseEnv(env),
    timeout: 10_000,
    terminal: {
      cols: 120,
      rows: 50,
      data: (_term, data) => {
        output += decoder.decode(data, { stream: true });
      },
    },
  });
  await proc.exited;
  const deadline = Date.now() + 2000;
  while (!output.includes(last) && Date.now() < deadline) await Bun.sleep(10);
  return output;
}

function words(line: string | undefined) {
  return (line ?? "").trim().split(/\s+/u);
}

describe("pan ls", () => {
  test("piped: plain text, a header, and short ids that other commands accept", async () => {
    const run = await cli(["ls"]);
    const lines = run.stdout.trimEnd().split("\n");
    expect(run.stdout).not.toContain(ESC);
    expect(lines[0]).toMatch(/^ +ID +AGE +PROFILE +CWD +TITLE$/u);
    const [mark, short] = words(lines.find((l) => l.includes("/work/other")));
    expect(mark).toBe("?");
    expect(short!.length).toBeLessThan(asking.nativeId.length);
    expect(asking.nativeId.startsWith(short!)).toBe(true);
    const shown = await cli(["show", short!]);
    expect(shown.stdout).toContain(asking.id);
  });

  test("FORCE_COLOR, even empty, colors piped output: truecolor with COLORTERM, else the nearest 256 color", async () => {
    const truecolor = await cli(["ls"], { FORCE_COLOR: "1", COLORTERM: "truecolor" });
    expect(truecolor.stdout).toContain(`${CLAUDE_TRUECOLOR}claude`);
    const fallback = await cli(["ls"], { FORCE_COLOR: "" });
    expect(fallback.stdout).toContain(`${CLAUDE_256}claude`);
    expect(fallback.stdout).not.toContain(`${ESC}38;2;`);
  });

  test("a CJK title is clipped in terminal cells: every line fits the width", async () => {
    const lines = (await cli(["ls"])).stdout.trimEnd().split("\n");
    expect(lines.find((l) => l.includes("/work/wide"))).toEndWith("…");
    expect(Math.max(...lines.map((l) => Bun.stringWidth(l)))).toBeLessThanOrEqual(WIDTH);
  });
});

describe("terminal output", () => {
  test("a terminal gets color unless NO_COLOR is set", async () => {
    const last = "prints its usage.";
    const term = { TERM: "xterm-256color" };
    expect(await tty(["help"], term, last)).toContain(`${ESC}1msessions${ESC}0m`);
    const plain = await tty(["help"], { ...term, NO_COLOR: "1" }, last);
    expect(plain).toContain("sessions");
    expect(plain).not.toContain(ESC);
  });
});

describe("pending", () => {
  test("each prompt under its session's short id with option ids; --json is the API's data", async () => {
    const run = await cli(["pending"]);
    const [short, profile, ...title] = words(run.stdout.split("\n")[0]);
    const info = (await pan.sessions()).find((s) => s.id === asking.id);
    expect(asking.nativeId.startsWith(short!)).toBe(true);
    expect([profile, title.join(" ")]).toEqual(["claude", info!.title]);
    expect(run.stdout).toContain("  ? p1  Bash\n    rm -rf build\n    allow=Allow  deny=Deny\n");
    const json = await cli(["pending", "--json"]);
    expect(JSON.parse(json.stdout)).toMatchObject([{ id: "p1", sessionId: asking.id }]);
    const answered = await cli(["answer", short!, "p1", "allow"]);
    expect(answered.code).toBe(0);
    expect((await cli(["pending"])).stdout).toBe("");
  });
});

describe("profiles and groups", () => {
  test("aligned tables, --json for the raw form", async () => {
    const profiles = await cli(["profiles"]);
    expect(profiles.stdout).toMatch(/^ID +PROVIDER +MODEL\n/u);
    expect(profiles.stdout).toMatch(/^work +claude$/mu);
    const json = await cli(["profiles", "--json"]);
    expect(JSON.parse(json.stdout).map((p: { id: string }) => p.id)).toEqual([
      "claude",
      "codex",
      "agy",
      "work",
    ]);
    const groups = await cli(["groups"]);
    const ref = `g:${group.group!.id.slice(0, 8)}`;
    expect(groups.stdout).toMatch(new RegExp(`^${ref} +now +claude,codex +`, "mu"));
  });
});

describe("arguments", () => {
  test("a long id prefix resolves like a short one; -n takes a number; an option a command lacks fails", async () => {
    const id = group.sessions[0]!.id;
    const shown = await cli(["show", id.slice(0, 28)]);
    expect(shown.stdout).toContain("claude heard: FAST");
    const count = await cli(["ls", "-n", "abc"]);
    expect(count.code).toBe(1);
    expect(count.stderr).toContain("-n");
    const option = await cli(["stop", "--now", id]);
    expect(option.code).toBe(1);
    expect(option.stderr).toContain("--now");
  });
});

describe("pan show", () => {
  test("assistant markdown stays as written when piped and is rendered with color", async () => {
    const id = group.sessions[0]!.id;
    const plain = await cli(["show", id]);
    expect(plain.stdout).toContain("claude heard: FAST **bold** `code` [a](vscode://x)");
    const colored = await cli(["show", id], { FORCE_COLOR: "1", COLORTERM: "truecolor" });
    const osc = "\u001B]8;;vscode://x\u001B\\";
    const end = "\u001B]8;;\u001B\\";
    expect(colored.stdout).toContain(
      `claude heard: FAST ${ESC}1mbold${ESC}0m ${ESC}38;2;224;175;104mcode${ESC}0m ${osc}${ESC}38;2;122;162;247;4ma${ESC}0m${end}\n`,
    );
  });

  test("raw terminal escape sequences in session titles and replies are stripped from CLI output", async () => {
    const listed = await cli(["ls"]);
    expect(listed.stdout).toContain("safetitle");
    expect(listed.stdout).not.toContain("\u001B]52;");
    expect(listed.stdout).not.toContain("\u001B[2J");

    const plain = await cli(["show", ESC_ID]);
    expect(plain.stdout).toContain("hi there [ok](https://example.com)");
    expect(plain.stdout).not.toContain("\u001B");

    const colored = await cli(["show", ESC_ID], { FORCE_COLOR: "1", COLORTERM: "truecolor" });
    expect(colored.stdout).toContain("hi there ");
    expect(colored.stdout).toContain("\u001B]8;;https://example.com\u001B\\");
    expect(colored.stdout).not.toContain("\u001B]52;");
    expect(colored.stdout).not.toContain("\u001B[2J");
  });
});

describe("pan chestrator", () => {
  test("launches an orchestrator and streams by default; --no-wait detaches", async () => {
    const streamed = await cli(["chestrator", "--max-agents", "2", "FAST ship release"]);
    expect(streamed.code).toBe(0);
    expect(streamed.stdout).toMatch(/^orchestrator\tclaude:/mu);
    expect(streamed.stdout).toContain("claude heard:");

    const detached = await cli(["chestrator", "--no-wait", "SLOW background task"]);
    expect(detached.code).toBe(0);
    expect(detached.stdout).toMatch(/^orchestrator\tclaude:/mu);
    expect(detached.stdout).not.toContain("turn ended");
  });
});

test("pan ls hides archived sessions, --archived lists only them, and their short ids still resolve", async () => {
  await pan.archive({ ids: ["claude:wide-title"], archived: true });
  try {
    expect((await cli(["ls"])).stdout).not.toContain("/work/wide");
    const archived = await cli(["ls", "--archived"]);
    expect(archived.stdout).toContain("/work/wide");
    expect(archived.stdout).not.toContain("/work/esc");
    expect((await cli(["show", "wide"])).stdout).toContain("claude:wide-title");
  } finally {
    await pan.archive({ ids: ["claude:wide-title"], archived: false });
  }
});

test("pan search prints short id, age, folder and excerpt without terminal escapes", async () => {
  const found = await cli(["search", "-p", "claude", "-C", "/work/esc", "THERE"]);
  expect(found.stdout.trimEnd().split("\n")).toEqual([
    expect.stringMatching(/^esc-se\S* +now +\/work\/esc$/u),
    "    hi there [ok](https://example.com)",
  ]);
  const json = await cli(["search", "--json", "-n", "1", "there"]);
  expect(JSON.parse(json.stdout)).toMatchObject([{ sessionId: ESC_ID, kind: "assistant" }]);
  const sessions = spyOn(pan, "sessions");
  try {
    expect((await cli(["search", "-p", "codex", "there"])).stdout).toBe("");
    expect(sessions).not.toHaveBeenCalled();
  } finally {
    sessions.mockRestore();
  }
  expect((await cli(["search", "-n", "0", "there"])).stderr).toContain("-n takes a count");
});

test("search results strip terminal escapes from session ids", () => {
  const hit: TranscriptHit = {
    sessionId: `claude:ab${CLEAR}cdef`,
    provider: "claude",
    title: "",
    cwd: "/work",
    kind: "user",
    at: 0,
    excerpt: "found",
    start: 0,
    end: 5,
  };
  expect(hitLines({ items: [hit], all: [], color: "none" })[0]).toStartWith("claude:abcdef ");
});

test("pan new passes --worktree and --read-only to the host and refuses an unknown mode", async () => {
  const start = spyOn(pan, "start");
  try {
    await cli(["new", "--worktree", "none", "--read-only", "FAST look"]);
    expect(start.mock.calls[0]?.[0]).toMatchObject({ worktree: "none", readOnly: true });
    const bad = await cli(["new", "--worktree", "yes", "look"]);
    expect(bad.stderr).toContain('unknown worktree mode "yes" (none, worktree)');
    expect(start).toHaveBeenCalledTimes(1);
  } finally {
    start.mockRestore();
  }
});

test("send and archive resolve a batch against one session listing each", async () => {
  const sessions = spyOn(pan, "sessions");
  try {
    const ids = group.sessions.map((session) => session.id);
    const sent = await cli(["send", `g:${group.group!.id}`, "FAST batch"]);
    const archived = await cli(["archive", ...ids]);
    expect(sent.code).toBe(0);
    expect(archived.stdout).toContain("archived 2");
    expect(sessions).toHaveBeenCalledTimes(2);
  } finally {
    sessions.mockRestore();
  }
});
