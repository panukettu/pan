import { expect, jest, test } from "bun:test";
import { copyFileSync, mkdirSync, renameSync, rmSync, symlinkSync, utimesSync } from "node:fs";
import path from "node:path";

import { checkConfig } from "../src/core/config.ts";
import {
  findSessionFile,
  listClaude,
  readClaudeHistory,
  removeClaudeSession,
} from "../src/providers/claude/catalog.ts";
import { claudeArgs, ClaudeSession } from "../src/providers/claude/session.ts";
import {
  firstPrompt,
  linesToItems,
  parseLines,
  titleOf,
} from "../src/providers/claude/transcript.ts";
import { parseReset } from "../src/providers/claude/usage.ts";
import { tempHome } from "./fake-driver.ts";
import { fakeCli, openOptions, Recorder, until } from "./fakes/harness.ts";

const fixture = path.join(import.meta.dir, "fixtures", "claude-compacted.jsonl");
const lines = parseLines(await Bun.file(fixture).text());
const items = linesToItems(lines);

test("claude transcript maps prompts, replies, reasoning and tool results", () => {
  const texts = items.flatMap((i) => (i.kind === "tool" ? [] : [`${i.kind}: ${i.text}`]));
  expect(texts).toContain("user: Find why the build fails");
  expect(texts).toContain("assistant: Running the build.");
  expect(texts).toContain("reasoning: Add a test for foo.");
  const tool = items.find((i) => i.kind === "tool");
  expect(tool).toMatchObject({ action: "run", targets: ["bun run build"], status: "failed" });
  expect(tool?.kind === "tool" && tool.output).toBe("error: missing export foo");
  expect(titleOf(lines)).toBe("Fix failing build");
});

test("a saved claude message lists its images, even without text", () => {
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "" } };
  const user = (content: object[]) => JSON.stringify({ type: "user", message: { content } });
  const noted = "look\n\n<pan-bridge>\nhidden\n</pan-bridge>";
  const raw = [user([{ type: "text", text: noted }, image, image]), user([image])].join("\n");
  const shown = linesToItems(parseLines(raw)).map((i) => i.kind === "user" && i.text);
  expect(shown).toEqual(["look\n\n[image]\n[image]", "[image]"]);
});

test("claude compaction: boundary is a notice, summary and /compact noise are hidden", () => {
  const users = items
    .filter((i) => i.kind === "user")
    .map((i) => (i.kind === "user" ? i.text : ""));
  expect(users).toEqual(["Find why the build fails", "Now add a regression test"]);
  const notices = items.filter((i) => i.kind === "notice");
  expect(notices).toHaveLength(1);
  expect(notices[0]).toMatchObject({
    level: "info",
    text: "Conversation compacted (manual, 96k tokens)",
  });
  const order = items.map((i) => i.kind);
  expect(order.indexOf("notice")).toBeLessThan(order.lastIndexOf("user"));
  const summaryOnly = lines.filter((l) => l.isCompactSummary);
  expect(firstPrompt(summaryOnly)).toBe("");
});

test("claude listing shows the latest message and the main thread's last model, effort and context use, with no window", async () => {
  const dir = tempHome();
  mkdirSync(path.join(dir, "projects", "app"), { recursive: true });
  copyFileSync(fixture, path.join(dir, "projects", "app", "s1.jsonl"));
  const [session] = await listClaude([dir]);
  expect(session).toMatchObject({
    lastMessage: "Added test/foo.test.ts.",
    model: "claude-opus-4-5",
    effort: "high",
    context: {
      usedTokens: 11_904,
      windowTokens: null,
      inputTokens: 11_904,
      cacheReadTokens: 11_000,
    },
  });
});

test("claude listing caches unchanged files by mtime/size and refreshes busyElsewhere", async () => {
  const dir = tempHome();
  const file = path.join(dir, "projects", "app", "s1.jsonl");
  mkdirSync(path.dirname(file), { recursive: true });
  copyFileSync(fixture, file);
  const first = await listClaude([dir]);
  expect(first[0]?.busyElsewhere).toBe(false);

  // Add a live session marker without touching s1.jsonl: busyElsewhere updates from live marker.
  mkdirSync(path.join(dir, "sessions"), { recursive: true });
  await Bun.write(
    path.join(dir, "sessions", "live.json"),
    JSON.stringify({ sessionId: "s1", pid: process.pid, kind: "interactive", entrypoint: "cli" }),
  );
  const second = await listClaude([dir]);
  expect(second[0]?.busyElsewhere).toBe(true);
  expect(second[0]?.lastMessage).toBe("Added test/foo.test.ts.");

  // Modify s1.jsonl: cache invalidates and picks up the new assistant message.
  const extra = JSON.stringify({
    type: "assistant",
    cwd: "/work",
    message: {
      role: "assistant",
      model: "claude-opus-4-5",
      content: [{ type: "text", text: "Updated reply." }],
    },
  });
  await Bun.write(file, `${await Bun.file(file).text()}\n${extra}\n`);
  const third = await listClaude([dir]);
  expect(third[0]?.lastMessage).toBe("Updated reply.");
  expect(third[0]?.busyElsewhere).toBe(true);
});

const SUB_AGENT = [
  { type: "user", message: { role: "user", content: "Review the store" } },
  {
    type: "assistant",
    message: {
      role: "assistant",
      model: "claude-opus-5-5",
      content: [{ type: "text", text: "Found two bugs." }],
      usage: { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    },
  },
].map((line) => JSON.stringify({ ...line, isSidechain: true, cwd: "/work", sessionId: "s1" }));

test("a claude sub-agent lists under its session by its description and reads like a session", async () => {
  const dir = tempHome();
  const project = path.join(dir, "projects", "app");
  mkdirSync(path.join(project, "s1", "subagents"), { recursive: true });
  copyFileSync(fixture, path.join(project, "s1.jsonl"));
  await Bun.write(path.join(project, "s1", "subagents", "agent-a1.jsonl"), SUB_AGENT.join("\n"));
  const meta = { agentType: "general-purpose", description: "Review core" };
  await Bun.write(
    path.join(project, "s1", "subagents", "agent-a1.meta.json"),
    JSON.stringify(meta),
  );
  const listed = await listClaude([dir]);
  expect(listed.find((s) => s.nativeId === "agent-a1")).toMatchObject({
    title: "Review core",
    parent: "s1",
    lastMessage: "Found two bugs.",
    model: "claude-opus-5-5",
    cwd: "/work",
  });
  expect(listed.find((s) => s.nativeId === "s1")?.parent).toBeUndefined();
  const items = await readClaudeHistory([dir], "agent-a1");
  expect(items.map((i) => (i.kind === "tool" ? "" : i.text))).toEqual([
    "Review the store",
    "Found two bugs.",
  ]);
});

test("claude listing skips dot-dirs and symlinked dirs, and refreshes sub-agent title when meta changes", async () => {
  const dir = tempHome();
  const project = path.join(dir, "projects", "app");
  const subDir = path.join(project, "s1", "subagents");
  mkdirSync(subDir, { recursive: true });
  mkdirSync(path.join(project, "memory"), { recursive: true });
  mkdirSync(path.join(project, ".hidden", "subagents"), { recursive: true });
  const target = path.join(dir, "outside");
  mkdirSync(path.join(target, "subagents"), { recursive: true });
  symlinkSync(target, path.join(project, "linked"));

  await Bun.write(path.join(subDir, "agent-a1.jsonl"), SUB_AGENT.join("\n"));
  await Bun.write(
    path.join(project, ".hidden", "subagents", "agent-dot.jsonl"),
    SUB_AGENT.join("\n"),
  );
  await Bun.write(path.join(target, "subagents", "agent-link.jsonl"), SUB_AGENT.join("\n"));
  const metaPath = path.join(subDir, "agent-a1.meta.json");
  await Bun.write(metaPath, JSON.stringify({ description: "Initial title" }));

  const first = await listClaude([dir]);
  expect(first.map((s) => [s.nativeId, s.title])).toEqual([["agent-a1", "Initial title"]]);

  await Bun.write(metaPath, JSON.stringify({ description: "Renamed title" }));
  const bumped = new Date(Date.now() + 5000);
  utimesSync(metaPath, bumped, bumped);
  const second = await listClaude([dir]);
  expect(second.map((s) => [s.nativeId, s.title])).toEqual([["agent-a1", "Renamed title"]]);
});

test("transcripts and sub-agents added after a claude listing appear in the next one, removed folders go", async () => {
  const dir = tempHome();
  const project = path.join(dir, "projects", "app");
  const subagents = path.join(project, "s1", "subagents");
  mkdirSync(path.join(project, "s1"), { recursive: true });
  copyFileSync(fixture, path.join(project, "s1.jsonl"));
  const listed = async () => (await listClaude([dir])).map((s) => s.nativeId).toSorted();
  expect(await listed()).toEqual(["s1"]);

  copyFileSync(fixture, path.join(project, "s2.jsonl"));
  expect(await listed()).toEqual(["s1", "s2"]);

  mkdirSync(subagents);
  await Bun.write(path.join(subagents, "agent-a1.jsonl"), SUB_AGENT.join("\n"));
  expect(await listed()).toEqual(["agent-a1", "s1", "s2"]);

  await Bun.write(path.join(subagents, "agent-a2.jsonl"), SUB_AGENT.join("\n"));
  expect(await listed()).toEqual(["agent-a1", "agent-a2", "s1", "s2"]);

  rmSync(project, { recursive: true });
  expect(await listed()).toEqual([]);
});

test("a transcript added to a folder whose mtime is then restored still lists", async () => {
  const dir = tempHome();
  const project = path.join(dir, "projects", "app");
  const mtime = new Date("2026-12-01T10:00:00Z");
  mkdirSync(project, { recursive: true });
  copyFileSync(fixture, path.join(project, "s1.jsonl"));
  utimesSync(project, mtime, mtime);
  expect(await listClaude([dir])).toHaveLength(1);

  copyFileSync(fixture, path.join(project, "s2.jsonl"));
  utimesSync(project, mtime, mtime);
  expect(await listClaude([dir])).toHaveLength(2);
});

test("claude usage reset times are read in the zone they name, not the machine's", () => {
  const now = new Date("2026-12-06T10:00:00Z");
  expect(parseReset("3pm (Asia/Tokyo)", now)).toBe(Date.parse("2026-12-07T06:00:00Z"));
  expect(parseReset("Jul 1 at 9am (Europe/Helsinki)", now)).toBe(
    Date.parse("2027-07-01T06:00:00Z"),
  );
});

test("claude usage reset times in a zone Intl rejects are read in the machine's zone", () => {
  const now = new Date("2026-12-06T10:00:00Z");
  expect(parseReset("3pm (PST)", now)).toBe(parseReset("3pm", now));
  expect(parseReset("Jul 1 at 9am (GMT+2)", now)).toBe(parseReset("Jul 1 at 9am", now));
});

test("readClaudeHistory streams past progress lines and clips tool outputs cleanly", async () => {
  const dir = tempHome();
  const project = path.join(dir, "projects", "app");
  mkdirSync(project, { recursive: true });
  const big = "x".repeat(12_000);
  const rows = [
    JSON.stringify({ type: "progress", data: big }),
    JSON.stringify({ type: "user", cwd: "/work", message: { role: "user", content: "hi" } }),
    JSON.stringify({
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "a.ts" } }],
      },
    }),
    JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t1", content: big }],
      },
    }),
  ];
  await Bun.write(path.join(project, "s-big.jsonl"), rows.join("\n"));
  const items = await readClaudeHistory([dir], "s-big");
  expect(items.map((i) => i.kind)).toEqual(["user", "tool"]);
  const tool = items[1];
  expect(tool?.kind === "tool" && tool.output.length).toBe(4000);
});

test("findSessionFile keeps config dirs apart, follows a moved transcript and forgets a removed one", async () => {
  const dirA = tempHome();
  const dirB = tempHome();
  const fileA = path.join(dirA, "projects", "app", "s-cache.jsonl");
  const movedA = path.join(dirA, "projects", "moved", "s-cache.jsonl");
  const fileB = path.join(dirB, "projects", "other", "s-cache.jsonl");
  mkdirSync(path.dirname(fileA), { recursive: true });
  mkdirSync(path.dirname(movedA), { recursive: true });
  mkdirSync(path.dirname(fileB), { recursive: true });
  copyFileSync(fixture, fileA);
  copyFileSync(fixture, fileB);

  await listClaude([dirA]);
  expect(await findSessionFile([dirA], "s-cache")).toBe(fileA);
  expect(await findSessionFile([dirB], "s-cache")).toBe(fileB);

  renameSync(fileA, movedA);
  expect(await findSessionFile([dirA], "s-cache")).toBe(movedA);

  await removeClaudeSession([dirA], "s-cache");
  expect(await findSessionFile([dirA], "s-cache")).toBeNull();
});

test("claude appends system instructions without an MCP bridge", async () => {
  const cli = fakeCli("claude");
  const rec = new Recorder();
  const systemPrompt = "Give advice only";
  const opts = openOptions({ id: "claude", provider: "claude" }, { bridge: null, systemPrompt });
  const session = new ClaudeSession(opts, rec.sink);
  try {
    await session.send({ text: "ARGS" });
    const argv = await rec.reply(1);
    expect(argv).toContain(`--append-system-prompt ${systemPrompt}`);
    expect(argv).not.toContain("--mcp-config");
  } finally {
    await session.close();
    cli.remove();
  }
});

test("a timed-out permission change ends Claude before another turn can run", async () => {
  const cli = fakeCli("claude");
  const recorder = new Recorder();
  const session = new ClaudeSession(
    openOptions({ id: "claude", provider: "claude" }),
    recorder.sink,
  );
  try {
    await until(() => recorder.events.some((e) => e.type === "meta" && e.effort === "high"));
    jest.useFakeTimers();
    const changing = session.configure({ permissions: "full" });
    await Promise.resolve();
    jest.advanceTimersByTime(30_001);
    jest.useRealTimers();
    await expect(changing).rejects.toThrow("control request timed out");
    await until(() => recorder.events.some((e) => e.type === "exit"), 1000);
    await expect(session.send({ text: "SETTINGS" })).rejects.toThrow("claude exited");
  } finally {
    jest.useRealTimers();
    await session.close();
    cli.remove();
  }
});

test("an unanswered settings read leaves the Claude session running", async () => {
  const cli = fakeCli("claude");
  const recorder = new Recorder();
  const profile = {
    id: "claude",
    provider: "claude" as const,
    env: { FAKE_CLAUDE_MUTE_SETTINGS: "1" },
  };
  let ended = () => {};
  const session = new ClaudeSession(openOptions(profile), (event) => {
    recorder.sink(event);
    if (event.type === "turn" && event.phase === "ended") {
      ended();
    }
  });
  try {
    await until(() => recorder.events.some((e) => e.type === "models"));
    jest.useFakeTimers();
    const turn = new Promise<void>((resolve) => {
      ended = resolve;
    });
    await session.send({ text: "first" });
    await turn;
    jest.advanceTimersByTime(30_001);
    jest.useRealTimers();
    await session.send({ text: "second" });
    await recorder.reply(2);
    expect(recorder.events.some((e) => e.type === "exit")).toBe(false);
  } finally {
    jest.useRealTimers();
    await session.close();
    cli.remove();
  }
});

test("skipWorkerPlugins disables named or all Claude plugins on worker and ephemeral sessions only", async () => {
  const dir = tempHome();
  await Bun.write(
    path.join(dir, "settings.json"),
    JSON.stringify({
      enabledPlugins: {
        "remember@claude-plugins-official": true,
        "superpowers@anthropic-plugin-directory": true,
        "typescript-lsp@claude-plugins-official": true,
        "aws-core@synced": false,
      },
    }),
  );
  const named = {
    id: "claude",
    provider: "claude" as const,
    config: dir,
    skipWorkerPlugins: ["remember", "superpowers", "extra@vendor"],
  };
  const normal = claudeArgs(openOptions(named, { ephemeral: false }), "s1");
  expect(normal).not.toContain("--settings");

  const worker = claudeArgs(openOptions(named, { ephemeral: false, worker: true }), "s2");
  const settingsAt = worker.indexOf("--settings");
  expect(settingsAt).toBeGreaterThan(-1);
  expect(JSON.parse(worker[settingsAt + 1] ?? "{}")).toEqual({
    enabledPlugins: {
      "remember@claude-plugins-official": false,
      "superpowers@anthropic-plugin-directory": false,
      "extra@vendor": false,
    },
  });

  const all = { ...named, skipWorkerPlugins: true };
  const eph = claudeArgs(openOptions(all, { ephemeral: true }), "s3");
  const allAt = eph.indexOf("--settings");
  expect(allAt).toBeGreaterThan(-1);
  expect(JSON.parse(eph[allAt + 1] ?? "{}")).toEqual({
    enabledPlugins: {
      "remember@claude-plugins-official": false,
      "superpowers@anthropic-plugin-directory": false,
      "typescript-lsp@claude-plugins-official": false,
    },
  });

  expect(() => checkConfig({ profiles: [named, all] })).not.toThrow();
  expect(() =>
    checkConfig({ profiles: [{ id: "claude", provider: "claude", skipWorkerPlugins: [""] }] }),
  ).toThrow("skipWorkerPlugins");
});
