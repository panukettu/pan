import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, statSync } from "node:fs";
import path from "node:path";

import { Pan } from "../src/core/pan.ts";
import { claudeDriver } from "../src/providers/claude/index.ts";
import type { OpenOptions, PanEvent, Profile } from "../src/types.ts";
import { fakeDrivers, testConfig } from "./fake-driver.ts";
import {
  afterFirstTurn,
  fakeCli,
  openOptions,
  panOn,
  Recorder,
  replyTo,
  afterTurnOf,
  until,
} from "./fakes/harness.ts";

const cli = fakeCli("claude");
const profile: Profile = { id: "claude", provider: "claude" };
const driver = claudeDriver([]);

afterAll(cli.remove);

async function open(extra: Partial<OpenOptions> = {}) {
  const rec = new Recorder();
  const handle = await driver.open(openOptions(profile, extra), rec.sink);
  return { handle, rec };
}

test("claude streams a turn's text deltas into one assistant item", async () => {
  const { handle, rec } = await open();
  await handle.send({ text: "hello" });
  await rec.reply(1);
  expect(rec.replies()).toEqual(["heard: hello"]);
  expect(rec.deltas()).toBe(2);
  await handle.close();
});

test("a sent image shows by name under the message, without the hidden note", async () => {
  const pan = panOn(driver);
  try {
    const { id } = await afterFirstTurn(pan, "claude", "hello");
    const image = path.join(pan.config.home, "shot.png");
    await Bun.write(image, "png");
    await pan.send({ ids: [id], text: "look", images: [image] });
    const { items } = await pan.detail(id);
    expect(items.findLast((i) => i.kind === "user")).toMatchObject({
      text: "look\n\n[image: shot.png]",
    });
  } finally {
    await pan.dispose();
  }
});

test("claude reports only unambiguous foreground Bash exits in the live transcript", async () => {
  const pan = panOn(driver);
  try {
    const { id } = await afterFirstTurn(pan, "claude", "BASH-RESULTS");
    const { items } = await pan.detail(id);
    const runs = items.filter((item) => item.kind === "tool");
    expect(runs).toHaveLength(12);
    expect(runs[0]).toMatchObject({ status: "done", exitCode: 0 });
    expect(runs[1]).toMatchObject({ status: "failed", exitCode: 17 });
    for (const run of runs.slice(2)) {
      expect(run).not.toHaveProperty("exitCode");
    }
  } finally {
    await pan.dispose();
  }
});

test("claude permission requests round-trip an allow and a deny, refusing unlisted options", async () => {
  const { handle, rec } = await open();
  await handle.send({ text: "PERMIT" });
  const first = await rec.prompt((p) => p.kind === "permission");
  expect(first).toMatchObject({ title: "Bash", detail: "rm -rf build" });
  await expect(handle.answer(first.id, "text", "go ahead")).rejects.toThrow();
  await handle.answer(first.id, "allow");
  expect(await rec.reply(1)).toBe("allow");
  await handle.send({ text: "PERMIT" });
  const second = await rec.prompt((p) => p.id !== first.id);
  await handle.answer(second.id, "deny");
  expect(await rec.reply(2)).toBe("deny");
  await handle.close();
});

test("claude keeps a session's reported cost and window while a later turn's request reports its usage", async () => {
  const { handle, rec } = await open();
  await handle.send({ text: "hello" });
  await rec.reply(1);
  await handle.send({ text: "TOOL" });
  const prompt = await rec.prompt((p) => p.kind === "permission");
  const contexts = rec.events.flatMap((e) => (e.type === "meta" && e.context ? [e.context] : []));
  expect(contexts.at(-1)).toEqual({
    usedTokens: 30_503,
    inputTokens: 30_503,
    cacheReadTokens: 30_000,
    windowTokens: 200_000,
    costUsd: 0.14,
  });
  await handle.answer(prompt.id, "allow");
  await rec.reply(2);
  await handle.close();
});

test("closing a claude that has to be killed isn't reported as a failure", async () => {
  const { handle, rec } = await open();
  await handle.send({ text: "LINGER" });
  await rec.reply(1);
  await handle.close();
  const exit = await until(() => rec.events.find((e) => e.type === "exit"));
  expect(exit).toEqual({ type: "exit", error: null });
});

test("claude read-only sessions get only the Read, Grep and Glob tools", async () => {
  const { handle, rec } = await open({ readOnly: true });
  await handle.send({ text: "ARGS" });
  expect(await rec.reply(1)).toContain("--permission-mode dontAsk --tools Read,Grep,Glob ");
  await handle.close();
});

test("claude passes MCP bridge config via a 0600 file instead of exposing the bearer token on argv", async () => {
  const saved = process.env["PAN_HOME"];
  process.env["PAN_HOME"] = path.join(cli.root, "mcp-home");
  try {
    const bridge = {
      url: "http://127.0.0.1:7433/mcp",
      headers: { authorization: "Bearer secret-daemon-token", "x-pan-session": "sess-1" },
    };
    const systemPrompt = "use pan's tools, never agent CLIs";
    const { handle, rec } = await open({ bridge, systemPrompt });
    await handle.send({ text: "ARGS" });
    const argv = await rec.reply(1);
    expect(argv).not.toContain("secret-daemon-token");
    expect(argv).toContain(`--append-system-prompt ${systemPrompt}`);
    const match = /--mcp-config\s+(\S+)/u.exec(argv);
    const configPath = match?.[1] ?? "";
    expect(existsSync(configPath)).toBe(true);
    expect(statSync(configPath).mode % 0o1000).toBe(0o600);
    expect(await Bun.file(configPath).json()).toEqual({
      mcpServers: { pan: { type: "http", url: bridge.url, headers: bridge.headers } },
    });
    await handle.close();
    expect(existsSync(configPath)).toBe(false);
  } finally {
    if (saved === undefined) {
      delete process.env["PAN_HOME"];
    } else {
      process.env["PAN_HOME"] = saved;
    }
  }
});

test("claude asks several questions one prompt at a time and replies with every answer", async () => {
  const { handle, rec } = await open();
  await handle.send({ text: "ASK" });
  const color = await rec.prompt((p) => p.id.endsWith("#0"));
  expect(color).toMatchObject({ kind: "question", title: "Which color?", detail: "1/3 · Color" });
  expect(color.options.map((o) => o.label)).toEqual(["red", "blue"]);
  await handle.answer(color.id, "0");
  const size = await rec.prompt((p) => p.id.endsWith("#1"));
  expect(size).toMatchObject({ title: "Which size?", detail: "2/3 · Size" });
  await expect(handle.answer(size.id, "text", "")).rejects.toThrow();
  await handle.answer(size.id, "text", "extra large");
  const ship = await rec.prompt((p) => p.id.endsWith("#2"));
  await handle.answer(ship.id, "1");
  expect(JSON.parse(await rec.reply(1))).toEqual({
    "Which color?": "red",
    "Which size?": "extra large",
    "Ship it?": "no",
  });
  expect(rec.resolved()).toEqual([color.id, size.id, ship.id]);
  await handle.close();
});

test("claude sessions show their model, effort and the main thread's context use, not a sub-agent's or a synthetic reply's", async () => {
  const pan = panOn(driver);
  const { id } = await afterFirstTurn(pan, "claude", "SUBAGENT");
  // the CLI's settings reply, which names the effort, may land after the turn
  const deadline = Date.now() + 3000;
  let session = (await pan.detail(id)).session;
  while (session.effort === null && Date.now() < deadline) {
    await Bun.sleep(10);
    session = (await pan.detail(id)).session;
  }
  expect(session).toMatchObject({
    model: "fake-sonnet",
    effort: "high",
    context: {
      usedTokens: 20_503,
      windowTokens: 200_000,
      cacheReadTokens: 20_000,
      inputTokens: 20_503,
      costUsd: 0.14,
    },
  });
  await pan.dispose();
});

test("claude offers its CLI's models, then switches a session's model and effort for its next turns, refusing models it doesn't offer", async () => {
  const pan = panOn(driver);
  const { id } = await afterFirstTurn(pan, "claude", "hello");
  expect((await pan.detail(id)).models).toEqual([
    {
      name: "fake-opus",
      label: "Fake Opus",
      id: "claude-fake-opus-1",
      efforts: ["low", "high", "max"],
    },
    { name: "fake-haiku", label: "Fake Haiku", id: "fake-haiku", efforts: [] },
  ]);
  await pan.configure({ id, model: "fake-opus" });
  await pan.configure({ id, effort: "low" });
  expect((await pan.detail(id)).session).toMatchObject({ model: "fake-opus", effort: "low" });
  expect(await replyTo(pan, id, "SETTINGS")).toBe("fake-opus low default");
  await expect(pan.configure({ id, model: "unknown" })).rejects.toThrow(
    "claude has no model unknown (has: fake-opus, fake-haiku)",
  );
  await expect(pan.configure({ id, model: "fake-opus", effort: "xhigh" })).rejects.toThrow(
    "fake-opus has no effort xhigh (has: low, high, max)",
  );
  expect((await pan.detail(id)).session.model).toBe("fake-opus");
  await pan.configure({ id, model: "claude-fake-opus-1" });
  expect((await pan.detail(id)).session.model).toBe("claude-fake-opus-1");
  await pan.dispose();
});

test("claude offers its CLI's commands, follows their changes and runs one as a turn", async () => {
  const pan = panOn(driver);
  const { id } = await afterFirstTurn(pan, "claude", "hello");
  expect((await pan.detail(id)).commands).toEqual([
    { name: "compact", description: "Clear history but keep a summary", hint: "<instructions>" },
    { name: "review", description: "Review a pull request", hint: "" },
  ]);
  await replyTo(pan, id, "SKILLS");
  expect((await pan.detail(id)).commands.map((c) => c.name)).toEqual([
    "compact",
    "review",
    "fresh-skill",
  ]);
  const ran = await afterTurnOf(pan, id, async () =>
    pan.runCommand({ id, name: "compact", args: "keep the plan" }),
  );
  expect(ran).toBe("heard: /compact keep the plan");
  await pan.dispose();
});

test("claude switches a session started in ask to auto and to full", async () => {
  const pan = panOn(driver);
  const { id } = await afterFirstTurn(pan, "claude", "hello");
  expect((await pan.detail(id)).session.permissions).toBe("ask");
  await pan.configure({ id, permissions: "auto" });
  expect(await replyTo(pan, id, "SETTINGS")).toBe("fake-sonnet high auto");
  await pan.configure({ id, permissions: "full" });
  expect((await pan.detail(id)).session.permissions).toBe("full");
  expect(await replyTo(pan, id, "SETTINGS")).toBe("fake-sonnet high bypassPermissions");
  await pan.dispose();
});

test("claude shows a compaction notice as soon as the stream reports one", async () => {
  const { handle, rec } = await open();
  await handle.send({ text: "COMPACT" });
  await rec.reply(1);
  const notices = rec.events.flatMap((e) =>
    e.type === "item" && e.item.kind === "notice" ? [e.item.text] : [],
  );
  expect(notices).toEqual(["Conversation compacted (auto, 96k tokens)"]);
  await handle.close();
});

test("rate limits from another account's session update its own report, not the Claude subscription's", async () => {
  const home = path.join(cli.root, "home");
  mkdirSync(home);
  const saved = process.env["PAN_HOME"];
  process.env["PAN_HOME"] = home;
  const keyed: Profile = {
    id: "keyed",
    provider: "claude",
    env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:9" },
  };
  const other: Profile = {
    id: "other",
    provider: "claude",
    config: path.join(home, "other"),
  };
  const config = testConfig(home, { profiles: [profile, keyed, other] });
  const pan = new Pan({ config, drivers: { ...fakeDrivers().drivers, claude: driver } });
  const events: PanEvent[] = [];
  pan.subscribe((e) => events.push(e));
  const turnsEnded = (n: number) =>
    until(() => events.filter((e) => e.type === "turn" && e.phase === "ended").length >= n);
  const usageEvents = () => events.flatMap((e) => (e.type === "usage" ? [e.usage] : []));
  try {
    await pan.start({
      agents: [{ profile: "keyed" }, { profile: "other" }],
      cwd: home,
      text: "hello",
    });
    await turnsEnded(2);
    const window = { label: "5h", usedPercent: 90, resetsAt: 1_900_000_000_000 };
    expect(usageEvents().map((u) => [u.source, u.label, u.windows])).toEqual([
      ["other", "other", [window]],
    ]);
    const report = (await pan.usage()).find((u) => u.source === "claude");
    expect(report?.windows.map((w) => [w.label, w.usedPercent, typeof w.resetsAt])).toEqual([
      ["7d", 10, "number"],
      ["5h", 24, "number"],
      ["7d Fable", 8, "number"],
    ]);
    await pan.start({ agents: [{ profile: "claude" }], cwd: home, text: "hello" });
    await turnsEnded(3);
    expect(usageEvents().map((u) => u.source)).toEqual(["other", "claude"]);
  } finally {
    await pan.dispose();
    if (saved === undefined) {
      delete process.env["PAN_HOME"];
    } else {
      process.env["PAN_HOME"] = saved;
    }
  }
});

test("pan lists a profile's literal env values masked, and its sessions still get the real ones", async () => {
  const home = path.join(cli.root, "masked-home");
  mkdirSync(home);
  const secret: Profile = {
    ...profile,
    id: "secret",
    env: { MADE_UP_TOKEN: "made-up-secret", MADE_UP_REF: "$PATH" },
  };
  const config = testConfig(home, { profiles: [secret] });
  const pan = new Pan({ config, drivers: { ...fakeDrivers().drivers, claude: driver } });
  const events: PanEvent[] = [];
  pan.subscribe((e) => events.push(e));
  try {
    const listed = (await pan.profiles()).find((p) => p.id === "secret");
    expect(listed?.env).toEqual({ MADE_UP_TOKEN: "***", MADE_UP_REF: "$PATH" });
    await pan.start({ agents: [{ profile: "secret" }], cwd: home, text: "ENV MADE_UP_TOKEN" });
    await until(() => events.some((e) => e.type === "turn" && e.phase === "ended"));
    expect(JSON.stringify(events)).toContain("made-up-secret");
  } finally {
    await pan.dispose();
  }
});

test("isolated claude profiles accept proxy models outside the CLI's built-in list", async () => {
  const keyed: Profile = {
    id: "zai",
    provider: "claude",
    env: { ANTHROPIC_BASE_URL: "https://api.z.ai/api/anthropic" },
  };
  const handle = await driver.open(
    {
      cwd: cli.root,
      profile: keyed,
      resume: null,
      permissions: "ask",
      bridge: null,
      ephemeral: true,
      readOnly: false,
      model: null,
    },
    () => {},
  );
  try {
    await handle.configure({ model: "fake-opus" });
    await handle.configure({ model: "glm-5.4", effort: "xhigh" });
  } finally {
    await handle.close();
  }
});

test("interrupt cancels a Claude message still preparing its content", async () => {
  const { handle, rec } = await open();
  try {
    const pending = handle.send({ text: "do not run" });
    await handle.interrupt();
    await expect(pending).rejects.toThrow("interrupted");
    await handle.send({ text: "fresh" });
    expect(await rec.reply(1)).toBe("heard: fresh");
  } finally {
    await handle.close();
  }
});

test("claude steers an active turn ahead of queued follow-ups", async () => {
  const pan = panOn(driver);
  const replies: string[] = [];
  pan.subscribe((e) => {
    if (e.type === "delta") replies.push(e.text);
  });
  try {
    const { id } = await afterFirstTurn(pan, "claude", "hello");
    expect((await pan.detail(id)).followups?.canSteer).toBe(true);
    await pan.send({ ids: [id], text: "HOLD" });
    await pan.send({ ids: [id], text: "later", delivery: "queue" });
    await pan.send({ ids: [id], text: "blue", delivery: "steer" });
    await until(() => replies.join("").includes("heard: later"));
    const transcript = (await pan.detail(id)).items.map((item) =>
      "text" in item ? item.text : "",
    );
    expect(transcript.slice(-4)).toEqual(["blue", "steered: blue", "later", "heard: later"]);
  } finally {
    await pan.dispose();
  }
});

test("claude holds queued follow-ups until a steer that misses the active turn finishes its own result", async () => {
  const pan = panOn(driver);
  const replies: string[] = [];
  pan.subscribe((e) => {
    if (e.type === "delta") replies.push(e.text);
  });
  try {
    const { id } = await afterFirstTurn(pan, "claude", "hello");
    await pan.send({ ids: [id], text: "HOLD" });
    await pan.send({ ids: [id], text: "later", delivery: "queue" });
    await pan.send({ ids: [id], text: "SPLIT", delivery: "steer" });
    await until(() => replies.join("").includes("heard: later"));
    const transcript = (await pan.detail(id)).items.map((item) =>
      "text" in item ? item.text : "",
    );
    expect(transcript.slice(-5)).toEqual([
      "SPLIT",
      "first-half",
      "steered-next: SPLIT",
      "later",
      "heard: later",
    ]);
  } finally {
    await pan.dispose();
  }
});

test("claude refuses to steer when no turn is active", async () => {
  const { handle, rec } = await open();
  try {
    await handle.send({ text: "hello" });
    await rec.reply(1);
    await expect(handle.steer!({ text: "too late" })).rejects.toThrow(
      "the turn ended before steering",
    );
  } finally {
    await handle.close();
  }
});

test("claude interrupt cancels pending steers so no zombie turn runs before the next send", async () => {
  const pan = panOn(driver);
  const replies: string[] = [];
  pan.subscribe((e) => {
    if (e.type === "delta") replies.push(e.text);
  });
  try {
    const { id } = await afterFirstTurn(pan, "claude", "hello");
    await pan.send({ ids: [id], text: "HOLD" });
    await pan.send({ ids: [id], text: "WAIT-INTERRUPT", delivery: "steer" });
    await pan.interrupt(id);
    await pan.wait({ ids: [id], timeoutSec: 1 });
    await Bun.sleep(40);
    expect(replies.join("")).not.toContain("zombie:");
    expect(await replyTo(pan, id, "fresh")).toBe("heard: fresh");
  } finally {
    await pan.dispose();
  }
});

test("claude handles hook-blocked steers, error_max_turns before a pending steer, and raced interrupts", async () => {
  const pan = panOn(driver);
  const replies: string[] = [];
  pan.subscribe((e) => {
    if (e.type === "delta") replies.push(e.text);
  });
  try {
    const { id } = await afterFirstTurn(pan, "claude", "hello");

    await pan.send({ ids: [id], text: "HOLD" });
    await pan.send({ ids: [id], text: "after-hook", delivery: "queue" });
    await pan.send({ ids: [id], text: "HOOK-BLOCK", delivery: "steer" });
    await until(() => replies.join("").includes("heard: after-hook"));
    expect(replies.join("")).toContain("only-first");

    await pan.send({ ids: [id], text: "HOLD" });
    await pan.send({ ids: [id], text: "after-max", delivery: "queue" });
    await pan.send({ ids: [id], text: "MAX-TURNS", delivery: "steer" });
    await until(() => replies.join("").includes("heard: after-max"));
    expect(replies.join("")).toContain("steered-next: MAX-TURNS");

    await pan.send({ ids: [id], text: "HOLD" });
    await pan.send({ ids: [id], text: "RACED-INT", delivery: "steer" });
    await Bun.sleep(15);
    await pan.interrupt(id);
    await pan.wait({ ids: [id], timeoutSec: 1 });
    expect(await replyTo(pan, id, "after-race")).toBe("heard: after-race");
  } finally {
    await pan.dispose();
  }
});

test("claude steers during an open permission prompt and handles multiple steers", async () => {
  const pan = panOn(driver);
  let promptId = "";
  const replies: string[] = [];
  pan.subscribe((e) => {
    if (e.type === "prompt") promptId = e.prompt.id;
    if (e.type === "delta") replies.push(e.text);
  });
  try {
    const { id } = await afterFirstTurn(pan, "claude", "hello");
    await pan.send({ ids: [id], text: "PERMIT-HOLD" });
    await until(() => Boolean(promptId));
    await pan.send({ ids: [id], text: "blue", delivery: "steer" });
    expect((await pan.detail(id)).prompts).toHaveLength(1);
    await pan.answer({ sessionId: id, promptId, optionId: "allow" });
    await until(() => replies.join("").includes("allow+blue"));

    await pan.send({ ids: [id], text: "HOLD" });
    await pan.send({ ids: [id], text: "after-pair", delivery: "queue" });
    await pan.send({ ids: [id], text: "PAIR-1", delivery: "steer" });
    await pan.send({ ids: [id], text: "PAIR-2", delivery: "steer" });
    await until(() => replies.join("").includes("heard: after-pair"));
    expect(replies.join("")).toContain("steered-pair: PAIR-1+PAIR-2");
  } finally {
    await pan.dispose();
  }
});

test("claude gates steering on system/init capabilities and republishes once advertised", async () => {
  const legacy: Profile = { id: "legacy", provider: "claude", env: { FAKE_CLAUDE_LEGACY: "1" } };
  const deferred: Profile = {
    id: "deferred",
    provider: "claude",
    env: { FAKE_CLAUDE_DEFER_INIT: "1" },
  };
  const config = testConfig(path.join(cli.root, "caps-home"), { profiles: [legacy, deferred] });
  const pan = new Pan({ config, drivers: { ...fakeDrivers().drivers, claude: driver } });
  const advertised: boolean[] = [];
  pan.subscribe((e) => {
    if (e.type === "followups") advertised.push(e.followups.canSteer);
  });
  try {
    const legacyId = (await afterFirstTurn(pan, "legacy", "hello")).id;
    expect((await pan.detail(legacyId)).followups?.canSteer).toBe(false);
    await pan.send({ ids: [legacyId], text: "HOLD" });
    await pan.send({ ids: [legacyId], text: "queued-instead", delivery: "steer" });
    expect((await pan.detail(legacyId)).followups?.messages.map((m) => m.text)).toEqual([
      "queued-instead",
    ]);

    advertised.length = 0;
    const { sessions } = await pan.start({
      agents: [{ profile: "deferred" }],
      cwd: cli.root,
      text: "HOLD",
    });
    const deferredId = sessions[0]!.id;
    await until(() => advertised.includes(true));
    expect(advertised[0]).toBe(false);
    expect((await pan.detail(deferredId)).followups?.canSteer).toBe(true);
    await pan.send({ ids: [deferredId], text: "green", delivery: "steer" });
    expect((await pan.wait({ ids: [deferredId], timeoutSec: 1 })).entries[0]?.reply).toBe(
      "steered: green",
    );
  } finally {
    await pan.dispose();
  }
});

test("claude ends the turn when cancel_queued cancels a queued send with no result", async () => {
  const pan = panOn(driver);
  try {
    const { id } = await afterFirstTurn(pan, "claude", "hello");
    await pan.send({ ids: [id], text: "CANCEL-QUEUED-SEND" });
    await pan.interrupt(id);
    const waited = await pan.wait({ ids: [id], timeoutSec: 1 });
    expect(waited.timedOut).toBe(false);
    expect((await pan.detail(id)).session.state).toBe("idle");
    expect(await replyTo(pan, id, "fresh")).toBe("heard: fresh");
  } finally {
    await pan.dispose();
  }
});

test("claude ends the first turn when cancel_queued cancels it after system/init arrives", async () => {
  const pan = panOn(driver);
  try {
    const { sessions } = await pan.start({
      agents: [{ profile: "claude" }],
      cwd: cli.root,
      text: "CANCEL-QUEUED-SEND",
    });
    const id = sessions[0]!.id;
    await until(async () => (await pan.detail(id)).followups?.canSteer === true);
    await pan.interrupt(id);
    const waited = await pan.wait({ ids: [id], timeoutSec: 1 });
    expect(waited.timedOut).toBe(false);
    expect((await pan.detail(id)).session.state).toBe("idle");
    expect(await replyTo(pan, id, "fresh")).toBe("heard: fresh");
  } finally {
    await pan.dispose();
  }
});

test("Claude compact_boundary renews compact instructions on the next prompt", async () => {
  const pan = panOn(driver);
  try {
    const { id } = await afterFirstTurn(pan, "claude", "hello");
    const prompt = { ids: [id], text: "explain", agentOutput: "compact" as const };
    await afterTurnOf(pan, id, async () => pan.send(prompt));
    await replyTo(pan, id, "COMPACT");
    expect(await afterTurnOf(pan, id, async () => pan.send(prompt))).toContain("ISO 24495");
  } finally {
    await pan.dispose();
  }
});
