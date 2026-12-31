import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, utimesSync } from "node:fs";
import path from "node:path";

import { stopProc } from "../src/core/proc.ts";
import { pruneStaleAgyMcpDirs } from "../src/providers/agy/busy.ts";
import { AgyHost } from "../src/providers/agy/host.ts";
import { agyDriver } from "../src/providers/agy/index.ts";
import type { OpenOptions, PendingPrompt, Profile, SessionCommand } from "../src/types.ts";
import {
  afterFirstTurn,
  fakeCli,
  isAlive,
  openOptions,
  panOn,
  Recorder,
  replyTo,
  afterTurnOf,
} from "./fakes/harness.ts";

const cli = fakeCli("agy");

afterAll(cli.remove);

function testDriver() {
  return agyDriver({ summaries: path.join(cli.root, "conversation_summaries.db") });
}

async function open(extra: Partial<OpenOptions> = {}, env: Record<string, string> = {}) {
  const profile: Profile = { id: "agy-fake", provider: "agy", env };
  const driver = agyDriver({ summaries: path.join(cli.root, "conversation_summaries.db") });
  const rec = new Recorder();
  const handle = await driver.open(openOptions(profile, extra), rec.sink);
  return { driver, handle, rec };
}

test("agy streams a turn's text chunks into one assistant item", async () => {
  const { driver, handle, rec } = await open();
  await handle.send({ text: "hello" });
  await rec.reply(1);
  expect(rec.replies()).toEqual(["heard: hello"]);
  expect(rec.deltas()).toBe(2);
  await driver.dispose();
});

test("agy sessions show their model, thought level and context use", async () => {
  const pan = panOn(testDriver());
  const session = await afterFirstTurn(pan, "agy", "hello");
  expect(session).toMatchObject({
    model: "gemini-fake",
    effort: "high",
    context: { usedTokens: 42_000, windowTokens: 1_000_000, costUsd: 0.23 },
  });
  await pan.dispose();
});

test("agy offers its model options with its thought levels, then switches a session's model and thought level, refusing ones it doesn't offer", async () => {
  const pan = panOn(testDriver());
  const { id } = await afterFirstTurn(pan, "agy", "hello");
  expect((await pan.detail(id)).models).toEqual([
    { name: "gemini-fake", label: "Gemini Fake", id: "gemini-fake", efforts: ["low", "high"] },
    { name: "gemini-other", label: "Gemini Other", id: "gemini-other", efforts: ["low", "high"] },
  ]);
  await pan.configure({ id, model: "gemini-other" });
  await pan.configure({ id, effort: "low" });
  expect((await pan.detail(id)).session).toMatchObject({ model: "gemini-other", effort: "low" });
  expect(await replyTo(pan, id, "SETTINGS")).toBe("gemini-other low default");
  await expect(pan.configure({ id, model: "gemini-astra" })).rejects.toThrow(
    "agy has no model gemini-astra (has: gemini-fake, gemini-other)",
  );
  await expect(pan.configure({ id, effort: "max" })).rejects.toThrow(
    "agy has no effort max (has: low, high)",
  );
  await pan.dispose();
});

test("agy offers the commands it reports and runs one as a turn", async () => {
  const pan = panOn(testDriver());
  const offered = new Promise<SessionCommand[]>((resolve) => {
    pan.subscribe((e) => (e.type === "commands" ? resolve(e.commands) : undefined));
  });
  const { id } = await afterFirstTurn(pan, "agy", "hello");
  const commands = [
    { name: "goal", description: "Set a goal", hint: "<goal>" },
    { name: "compact", description: "Compact the conversation", hint: "" },
  ];
  expect(await offered).toEqual(commands);
  expect((await pan.detail(id)).commands).toEqual(commands);
  const ran = await afterTurnOf(pan, id, async () =>
    pan.runCommand({ id, name: "goal", args: "ship it" }),
  );
  expect(ran).toBe("heard: /goal ship it");
  await pan.dispose();
});

test("agy switched to full approves its permission requests itself", async () => {
  const pan = panOn(testDriver());
  const { id } = await afterFirstTurn(pan, "agy", "hello");
  await pan.configure({ id, permissions: "full" });
  expect((await pan.detail(id)).session.permissions).toBe("full");
  expect(await replyTo(pan, id, "SETTINGS")).toBe("gemini-fake high auto");
  expect(await replyTo(pan, id, "PERMIT")).toBe("allow");
  expect(await pan.pending()).toEqual([]);
  await pan.dispose();
});

test("agy advertises form elicitation and asks the user even with full permissions", async () => {
  const { driver, handle, rec } = await open({ permissions: "full" });
  try {
    await handle.send({ text: "CAPABILITIES" });
    expect(JSON.parse(await rec.reply(1))).toMatchObject({ elicitation: { form: {} } });
    await handle.send({ text: "ASK" });
    const prompt = await rec.prompt((p) => p.kind === "question");
    expect(prompt).toMatchObject({
      title: "Pick one",
      options: [
        { id: "0", kind: "answer", label: "Alpha" },
        { id: "1", kind: "answer", label: "Beta" },
      ],
    });
    await handle.answer(prompt.id, "0");
    expect(JSON.parse(await rec.reply(2))).toEqual({ action: "accept", content: { q1: "1" } });
    expect(rec.prompts()).toHaveLength(1);
  } finally {
    await driver.dispose();
  }
});

test("agy sends a custom answer from Pan to the paired other field", async () => {
  const pan = panOn(testDriver());
  try {
    const { id } = await afterFirstTurn(pan, "agy", "hello");
    const asked = new Promise<PendingPrompt>((resolve) => {
      pan.subscribe((e) => e.type === "prompt" && resolve(e.prompt));
    });
    const reply = replyTo(pan, id, "ASK");
    const prompt = await asked;
    expect(await pan.pending()).toEqual([prompt]);
    await pan.answer({ sessionId: id, promptId: prompt.id, optionId: "text", text: "custom" });
    expect(JSON.parse(await reply)).toEqual({ action: "accept", content: { q1_other: "custom" } });
    expect(await pan.pending()).toEqual([]);
  } finally {
    await pan.dispose();
  }
});

test("agy accepts multi-select titles and constants over ACP", async () => {
  const { driver, handle, rec } = await open();
  try {
    await handle.send({ text: "ASK-MANY" });
    const prompt = await rec.prompt((p) => p.kind === "question");
    expect(prompt.options.map((o) => o.label)).toEqual(["Alpha", "Beta"]);
    await handle.answer(prompt.id, "text", "Beta, 1");
    expect(JSON.parse(await rec.reply(1))).toEqual({
      action: "accept",
      content: { q1: ["2", "1"] },
    });
  } finally {
    await driver.dispose();
  }
});

test("agy permission requests round-trip an allow and a reject, refusing unlisted options", async () => {
  const { driver, handle, rec } = await open();
  await handle.send({ text: "PERMIT" });
  const first = await rec.prompt((p) => p.kind === "permission");
  expect(first).toMatchObject({ title: "rm -rf build", detail: "rm -rf build" });
  expect(first.options.map((o) => o.kind)).toEqual(["allow", "deny"]);
  await expect(handle.answer(first.id, "text", "go ahead")).rejects.toThrow();
  await handle.answer(first.id, "allow");
  expect(await rec.reply(1)).toBe("allow");
  await handle.send({ text: "PERMIT" });
  const second = await rec.prompt((p) => p.id !== first.id);
  await handle.answer(second.id, "reject");
  expect(await rec.reply(2)).toBe("reject");
  await driver.dispose();
});

test("agy read-only sessions cancel a permission request that offers no reject option", async () => {
  const { driver, handle, rec } = await open({ readOnly: true });
  await handle.send({ text: "PERMIT-NOREJECT" });
  expect(await rec.reply(1)).toBe("cancelled");
  expect(rec.prompts()).toEqual([]);
  await driver.dispose();
});

test("agy acp that fails initialize is not left running", async () => {
  const pidFile = path.join(cli.root, "init.pid");
  const failing = { FAKE_INIT: "fail", FAKE_PID_FILE: pidFile };
  await expect(open({}, failing)).rejects.toThrow();
  expect(isAlive(Number(readFileSync(pidFile, "utf8")))).toBe(false);
});

test("AgyHost holds idle shutdown while held and reaps agy acp once idle", async () => {
  const pidFile = path.join(cli.root, "idle.pid");
  const host = new AgyHost(
    { FAKE_PID_FILE: pidFile },
    80,
    path.join(cli.root, "conversation_summaries.db"),
  );
  const release = host.hold();
  await host.agent();
  const pid = Number(readFileSync(pidFile, "utf8"));
  expect(isAlive(pid)).toBe(true);
  await Bun.sleep(140);
  expect(isAlive(pid)).toBe(true);
  release();
  const deadline = Date.now() + 2000;
  while (isAlive(pid) && Date.now() < deadline) {
    await Bun.sleep(20);
  }
  expect(isAlive(pid)).toBe(false);
  await host.dispose();
});

test("stopProc escalates to SIGKILL when a subprocess ignores SIGTERM", async () => {
  const proc = Bun.spawn(
    [
      process.execPath,
      "-e",
      'process.on("SIGTERM", () => {}); console.log("ready"); setInterval(() => {}, 1000);',
    ],
    { stdout: "pipe", stderr: "ignore", stdin: "ignore" },
  );
  const reader = proc.stdout.getReader();
  await reader.read();
  reader.releaseLock();
  await stopProc(proc, 100);
  expect(isAlive(proc.pid)).toBe(false);
});

test("AgyHost runs single-process agy acp, shares it across concurrent sessions, and recycles it once idle", async () => {
  const pidFile = path.join(cli.root, "recycle.pid");
  const profile: Profile = { id: "agy-fake", provider: "agy", env: { FAKE_PID_FILE: pidFile } };
  const driver = agyDriver({ summaries: path.join(cli.root, "conversation_summaries.db") });
  try {
    const first = await driver.open(openOptions(profile), new Recorder().sink);
    const firstPid = Number(readFileSync(pidFile, "utf8"));
    const concurrent = await driver.open(openOptions(profile), new Recorder().sink);
    expect(Number(readFileSync(pidFile, "utf8"))).toBe(firstPid);
    await first.close();
    await concurrent.close();

    const next = await driver.open(openOptions(profile), new Recorder().sink);
    const nextPid = Number(readFileSync(pidFile, "utf8"));
    expect(nextPid).not.toBe(firstPid);
    expect(isAlive(firstPid)).toBe(false);
    await next.close();
  } finally {
    await driver.dispose();
  }
});

test("AgyHost does not pass --process-per-session for normal sessions", async () => {
  const host = new AgyHost({}, 60_000, path.join(cli.root, "conversation_summaries.db"));
  try {
    await host.agent();
    expect(host.supportsHttpMcp()).toBe(false);
  } finally {
    await host.dispose();
  }
});

test("pruneStaleAgyMcpDirs removes stale pan_<hex> cache dirs while keeping pan and user servers", () => {
  const root = path.join(cli.root, "agy-mcp-prune");
  const mcpDir = path.join(root, "mcp");
  for (const name of ["pan", "colab-mcp", "pan_deadbeef", "pan_01234567", "pan_nothexzz"]) {
    mkdirSync(path.join(mcpDir, name), { recursive: true });
  }
  const now = Date.now();
  const old = new Date(now - 25 * 60 * 60 * 1000);
  const recent = new Date(now - 5 * 60 * 1000);
  utimesSync(path.join(mcpDir, "pan_deadbeef"), old, old);
  utimesSync(path.join(mcpDir, "pan_01234567"), recent, recent);

  // While an Agy conversation is running, keep recent pan_<hex> dirs and only prune >24h ones.
  pruneStaleAgyMcpDirs(mcpDir, { active: true, now });
  expect(existsSync(path.join(mcpDir, "pan_deadbeef"))).toBe(false);
  expect(existsSync(path.join(mcpDir, "pan_01234567"))).toBe(true);
  expect(existsSync(path.join(mcpDir, "pan"))).toBe(true);
  expect(existsSync(path.join(mcpDir, "colab-mcp"))).toBe(true);
  expect(existsSync(path.join(mcpDir, "pan_nothexzz"))).toBe(true);

  // Once idle, prune recent (>60s) pan_<hex> dirs too, still keeping pan and user servers.
  pruneStaleAgyMcpDirs(mcpDir, { active: false, now });
  expect(existsSync(path.join(mcpDir, "pan_01234567"))).toBe(false);
  expect(existsSync(path.join(mcpDir, "pan"))).toBe(true);
  expect(existsSync(path.join(mcpDir, "colab-mcp"))).toBe(true);
  expect(existsSync(path.join(mcpDir, "pan_nothexzz"))).toBe(true);
});

test("agy prompt preparation failure does not consume compact instructions", async () => {
  const pan = panOn(testDriver());
  try {
    const { id } = await afterFirstTurn(pan, "agy", "hello");
    const prompt = { ids: [id], text: "explain", agentOutput: "compact" as const };
    await afterTurnOf(pan, id, async () =>
      pan.send({ ...prompt, images: ["/missing-pan-image.png"] }),
    );
    expect(await afterTurnOf(pan, id, async () => pan.send(prompt))).toContain("ISO 24495");
  } finally {
    await pan.dispose();
  }
});
