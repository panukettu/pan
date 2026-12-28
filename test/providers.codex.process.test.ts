import { afterAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { CodexHost } from "../src/providers/codex/host.ts";
import { codexDriver } from "../src/providers/codex/index.ts";
import type { Profile } from "../src/types.ts";
import {
  afterFirstTurn,
  fakeCli,
  isAlive,
  openOptions,
  panOn,
  Recorder,
  replyTo,
  afterTurnOf,
  until,
} from "./fakes/harness.ts";

const cli = fakeCli("codex");

afterAll(cli.remove);

async function open(env: Record<string, string> = {}) {
  const profile: Profile = { id: "codex-fake", provider: "codex", env };
  const driver = codexDriver();
  const rec = new Recorder();
  const handle = await driver.open(openOptions(profile), rec.sink);
  return { driver, handle, rec };
}

test("codex streams a turn's text deltas into one assistant item", async () => {
  const { driver, handle, rec } = await open();
  await handle.send({ text: "hello" });
  await rec.reply(1);
  expect(rec.replies()).toEqual(["heard: hello"]);
  expect(rec.deltas()).toBe(2);
  await driver.dispose();
});

test("codex sessions show their model, effort and the last request's context use", async () => {
  const pan = panOn(codexDriver());
  const session = await afterFirstTurn(pan, "codex", "hello");
  expect(session).toMatchObject({
    model: "gpt-fake",
    effort: "high",
    context: {
      usedTokens: 30_000,
      windowTokens: 258_000,
      cacheReadTokens: 28_000,
      inputTokens: 30_000,
    },
  });
  await pan.dispose();
});

test("codex offers its listed models, then switches a session's model and effort from its next turn on", async () => {
  const pan = panOn(codexDriver());
  const { id } = await afterFirstTurn(pan, "codex", "hello");
  expect((await pan.detail(id)).models).toEqual([
    { name: "gpt-fake", label: "GPT-FAKE", id: "gpt-fake", efforts: ["low", "high"] },
    { name: "gpt-other", label: "GPT-OTHER", id: "gpt-other", efforts: ["low", "high"] },
  ]);
  await pan.configure({ id, model: "gpt-other" });
  await pan.configure({ id, effort: "low" });
  expect((await pan.detail(id)).session).toMatchObject({ model: "gpt-other", effort: "low" });
  expect(await replyTo(pan, id, "SETTINGS")).toBe("gpt-other low untrusted workspace-write");
  await pan.dispose();
});

test("codex offers its enabled skills and compaction; a skill runs as a turn with its skill item", async () => {
  const pan = panOn(codexDriver());
  const { id } = await afterFirstTurn(pan, "codex", "hello");
  expect((await pan.detail(id)).commands).toEqual([
    { name: "compact", description: "Compact the conversation", hint: "" },
    { name: "plan-work", description: "Plan the work", hint: "" },
  ]);
  const ran = await afterTurnOf(pan, id, async () =>
    pan.runCommand({ id, name: "plan-work", args: "the parser" }),
  );
  expect(ran).toBe("skill plan-work /skills/plan-work/SKILL.md: $plan-work the parser");
  await afterTurnOf(pan, id, async () => pan.runCommand({ id, name: "compact" }));
  const notices = (await pan.detail(id)).items.flatMap((i) =>
    i.kind === "notice" ? [i.text] : [],
  );
  expect(notices).toContain("Conversation compacted");
  await expect(pan.runCommand({ id, name: "nope" })).rejects.toThrow("codex has no command nope");
  await pan.dispose();
});

test("codex switches a session's permission mode from its next turn on", async () => {
  const pan = panOn(codexDriver());
  const { id } = await afterFirstTurn(pan, "codex", "hello");
  await pan.configure({ id, permissions: "full" });
  expect((await pan.detail(id)).session.permissions).toBe("full");
  expect(await replyTo(pan, id, "SETTINGS")).toBe("gpt-fake high never dangerFullAccess");
  await pan.dispose();
});

test("codex approval requests round-trip an allow and a deny, refusing unlisted options", async () => {
  const { driver, handle, rec } = await open();
  await handle.send({ text: "PERMIT" });
  const first = await rec.prompt((p) => p.kind === "permission");
  expect(first).toMatchObject({ title: "shell", detail: "rm -rf build" });
  await expect(handle.answer(first.id, "text", "go ahead")).rejects.toThrow();
  await handle.answer(first.id, "accept");
  expect(await rec.reply(1)).toBe("accept");
  await handle.send({ text: "PERMIT" });
  const second = await rec.prompt((p) => p.id !== first.id);
  await handle.answer(second.id, "decline");
  expect(await rec.reply(2)).toBe("decline");
  await driver.dispose();
});

test("switched to full, codex's running turn has its approvals granted, the one waiting too; questions still ask", async () => {
  const { driver, handle, rec } = await open();
  await handle.send({ text: "PERMIT" });
  const waiting = await rec.prompt((p) => p.kind === "permission");
  await handle.configure({ permissions: "full" });
  expect(await rec.reply(1)).toBe("accept");
  expect(rec.events).toContainEqual({
    type: "prompt_resolved",
    promptId: waiting.id,
    outcome: "allowed",
  });
  await handle.send({ text: "PERMIT" });
  expect(await rec.reply(2)).toBe("accept");
  expect(rec.prompts()).toHaveLength(1);
  await handle.send({ text: "ASK" });
  await rec.prompt((p) => p.kind === "question");
  await driver.dispose();
});

test("codex asks several questions one prompt at a time and replies with every answer", async () => {
  const { driver, handle, rec } = await open();
  await handle.send({ text: "ASK" });
  const color = await rec.prompt((p) => p.id.endsWith("#0"));
  expect(color).toMatchObject({ kind: "question", title: "Which color?", detail: "1/3 · Color" });
  await handle.answer(color.id, "0");
  const size = await rec.prompt((p) => p.id.endsWith("#1"));
  expect(size).toMatchObject({ title: "Which size?", detail: "2/3 · Size" });
  await handle.answer(size.id, "text", "extra large");
  const ship = await rec.prompt((p) => p.id.endsWith("#2"));
  await handle.answer(ship.id, "1");
  expect(JSON.parse(await rec.reply(1))).toEqual({
    answers: {
      color: { answers: ["red"] },
      size: { answers: ["extra large"] },
      ship: { answers: ["no"] },
    },
  });
  expect(rec.resolved()).toEqual([color.id, size.id, ship.id]);
  await driver.dispose();
});

test("codex async questions surface as Pan prompts even in full mode and steer the answer back", async () => {
  const { driver, handle, rec } = await open();
  await handle.configure({ permissions: "full" });
  await handle.send({ text: "ASK-ASYNC-ONE" });
  const single = await rec.prompt((p) => p.kind === "question");
  expect(single).toMatchObject({
    title: "Which color?",
    detail: "",
    options: [
      { id: "0", label: "red", kind: "answer" },
      { id: "1", label: "blue", kind: "answer" },
    ],
  });
  await handle.answer(single.id, "1");
  expect(await rec.reply(1)).toBe("steered: blue");

  await handle.send({ text: "ASK-ASYNC" });
  const first = await rec.prompt((p) => p.id.endsWith("#0") && p.id !== single.id);
  expect(first).toMatchObject({ title: "Which color?", detail: "1/2" });
  await handle.answer(first.id, "0");
  const second = await rec.prompt((p) => p.id.endsWith("#1"));
  expect(second).toMatchObject({ title: "Extra note?", detail: "2/2", options: [] });
  await expect(handle.answer(second.id, "text", "")).rejects.toThrow();
  await handle.answer(second.id, "text", "ship today");
  expect(await rec.reply(2)).toBe("steered: - Which color?: red\n- Extra note?: ship today");
  expect(rec.resolved()).toEqual([single.id, first.id, second.id]);
  await driver.dispose();
});

test("manual send dismisses a pending codex async question", async () => {
  const { driver, handle, rec } = await open();
  await handle.send({ text: "ASK-ASYNC-ONE" });
  const prompt = await rec.prompt((p) => p.kind === "question");
  await handle.send({ text: "dock at rest" });
  expect(await rec.reply(1)).toBe("steered: dock at rest");
  expect(rec.events).toContainEqual({
    type: "prompt_resolved",
    promptId: prompt.id,
    outcome: "cancelled",
  });
  await driver.dispose();
});

interface Logged {
  id?: number;
  method?: string;
  result?: unknown;
}

function logged(log: string): Logged[] {
  return readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Logged);
}

test("codex close() answers a pending question with no answers before interrupting the turn", async () => {
  const log = path.join(cli.root, "close.log");
  const { driver, handle, rec } = await open({ FAKE_LOG: log });
  await handle.send({ text: "ASK" });
  const prompt = await rec.prompt((p) => p.kind === "question");
  await handle.close();
  const requestId = Number(prompt.id.split("#")[0]);
  const received = await until(() => {
    const lines = logged(log);
    return lines.some((m) => m.id === requestId && !m.method) && lines;
  });
  const replied = received.findIndex((m) => m.id === requestId && !m.method);
  expect(received[replied]?.result).toEqual({ answers: {} });
  expect(replied).toBeLessThan(received.findIndex((m) => m.method === "turn/interrupt"));
  await driver.dispose();
});

test("codex app-server that fails initialize is not left running", async () => {
  const pidFile = path.join(cli.root, "init.pid");
  await expect(open({ FAKE_INIT: "fail", FAKE_PID_FILE: pidFile })).rejects.toThrow(
    "initialize refused",
  );
  expect(isAlive(Number(readFileSync(pidFile, "utf8")))).toBe(false);
});

test("CodexHost stays alive while active, reaps once idle, and respawns on the next request", async () => {
  const pidFile = path.join(cli.root, "idle.pid");
  const host = new CodexHost({ FAKE_PID_FILE: pidFile }, 100);
  const unlisten = host.listen("t-idle", {
    notify: () => undefined,
    request: () => undefined,
    exit: () => undefined,
  });
  await host.request("account/rateLimits/read", undefined);
  const firstPid = Number(readFileSync(pidFile, "utf8"));
  expect(isAlive(firstPid)).toBe(true);
  await Bun.sleep(150);
  expect(isAlive(firstPid)).toBe(true);

  // Unlisten starts the idle clock; a request mid-window resets it.
  unlisten();
  await Bun.sleep(60);
  await host.request("account/rateLimits/read", undefined);
  await Bun.sleep(60);
  expect(isAlive(firstPid)).toBe(true);

  // Going quiet reaps the process, and a subsequent request boots a fresh one.
  await until(() => !isAlive(firstPid));
  expect(host.isRunning()).toBe(false);
  await host.request("account/rateLimits/read", undefined);
  const secondPid = Number(readFileSync(pidFile, "utf8"));
  expect(secondPid).not.toBe(firstPid);
  expect(isAlive(secondPid)).toBe(true);
  await host.dispose();
});

test("follow-ups leave async questions open, steering reaches the active turn before the next start", async () => {
  const pan = panOn(codexDriver());
  const replies: string[] = [];
  let waiting = false;
  pan.subscribe((e) => {
    if (e.type === "prompt") waiting = true;
    if (e.type === "delta") replies.push(e.text);
  });
  try {
    const { id } = await afterFirstTurn(pan, "codex", "hello");
    await pan.send({ ids: [id], text: "ASK-ASYNC-ONE" });
    await until(() => waiting);
    await pan.send({ ids: [id], text: "later", delivery: "queue" });
    expect((await pan.detail(id)).prompts).toHaveLength(1);
    await pan.send({ ids: [id], text: "blue", delivery: "steer" });
    await until(() => replies.join("").includes("heard: later"));
    expect(replies.join("")).toContain("steered: blueheard: later");
    const transcript = (await pan.detail(id)).items.map((item) =>
      "text" in item ? item.text : "",
    );
    expect(transcript.slice(-4)).toEqual(["blue", "steered: blue", "later", "heard: later"]);
  } finally {
    await pan.dispose();
  }
});

test("a late steering acknowledgement leaves the next queued turn's question open", async () => {
  const pan = panOn(codexDriver());
  let questions = 0;
  pan.subscribe((e) => {
    if (e.type === "prompt") questions += 1;
  });
  try {
    const { id } = await afterFirstTurn(pan, "codex", "hello");
    await pan.send({ ids: [id], text: "ASK-ASYNC-ONE" });
    await until(() => questions === 1);
    await pan.send({ ids: [id], text: "ASK-ASYNC-ONE", delivery: "queue", agentOutput: "default" });
    await pan.send({ ids: [id], text: "LATE-ACK", delivery: "steer", agentOutput: "default" });
    expect(questions).toBe(2);
    expect((await pan.detail(id)).prompts).toHaveLength(1);
  } finally {
    await pan.dispose();
  }
});

async function waitingCodex(pan: ReturnType<typeof panOn>, next: string) {
  let waiting = false;
  pan.subscribe((e) => {
    if (e.type === "prompt") waiting = true;
  });
  const { id } = await afterFirstTurn(pan, "codex", "hello");
  await pan.send({ ids: [id], text: "ASK-ASYNC-ONE" });
  await until(() => waiting);
  await pan.send({ ids: [id], text: next, delivery: "queue" });
  return id;
}

test("late steer ACK keeps accepted user items in provider order and preserves the last reply", async () => {
  const pan = panOn(codexDriver());
  const users: string[] = [];
  pan.subscribe((e) => {
    if (e.type === "item" && e.item.kind === "user") users.push(e.item.text);
  });
  try {
    const id = await waitingCodex(pan, "next");
    await pan.send({ ids: [id], text: "LATE-ACK", delivery: "steer" });
    const result = await pan.wait({ ids: [id], timeoutSec: 1 });
    expect(result.entries[0]?.reply).toBe("heard: next");
    const detail = await pan.detail(id);
    expect(detail.items.slice(-4).map((i) => "text" in i && i.text)).toEqual([
      "LATE-ACK",
      "steered: LATE-ACK",
      "next",
      "heard: next",
    ]);
    expect(users).toEqual(["hello", "ASK-ASYNC-ONE", "LATE-ACK", "next"]);
  } finally {
    await pan.dispose();
  }
});

test("rejected queued starts leave no phantom message and retry publishes it once", async () => {
  const pan = panOn(codexDriver());
  const users: string[] = [];
  let paused = "";
  pan.subscribe((e) => {
    if (e.type === "item" && e.item.kind === "user") users.push(e.item.text);
    if (e.type === "followups" && e.followups.messages.length) paused = e.followups.paused ?? "";
  });
  try {
    const id = await waitingCodex(pan, "REFUSE-ONCE");
    await pan.send({ ids: [id], text: "blue", delivery: "steer" });
    await until(() => Boolean(paused));
    expect(paused).toContain("refused start");
    expect(users).not.toContain("REFUSE-ONCE");
    expect((await pan.wait({ ids: [id] })).entries[0]?.reply).toBe("steered: blue");
    await pan.updateQueue({ id, action: "resume" });
    expect((await pan.wait({ ids: [id] })).entries[0]?.reply).toBe("heard: REFUSE-ONCE");
    expect(users.filter((text) => text === "REFUSE-ONCE")).toHaveLength(1);
  } finally {
    await pan.dispose();
  }
});

for (const status of ["interrupted", "failed"]) {
  test(`Codex reports ${status} without a message and pauses the next turn`, async () => {
    const pan = panOn(codexDriver());
    try {
      const id = await waitingCodex(pan, "later");
      await pan.send({ ids: [id], text: status, delivery: "steer" });
      const { entries } = await pan.wait({ ids: [id], timeoutSec: 1 });
      const detail = await pan.detail(id);
      expect(detail.followups?.paused).toBe(status);
      expect(detail.followups?.messages.map((m) => m.text)).toEqual(["later"]);
      const failed = status === "failed";
      expect(entries[0]?.state).toBe(failed ? "error" : "idle");
      expect(entries[0]?.error).toBe(failed ? "failed" : null);
      expect(detail.items.some((i) => i.kind === "notice" && i.level === "error")).toBe(failed);
    } finally {
      await pan.dispose();
    }
  });
}

test("Codex thread compaction renews compact instructions on the next prompt", async () => {
  const pan = panOn(codexDriver());
  try {
    const { id } = await afterFirstTurn(pan, "codex", "hello");
    const prompt = { ids: [id], text: "explain", agentOutput: "compact" as const };
    await afterTurnOf(pan, id, async () => pan.send(prompt));
    await afterTurnOf(pan, id, async () => pan.runCommand({ id, name: "compact" }));
    expect(await afterTurnOf(pan, id, async () => pan.send(prompt))).toContain("ISO 24495");
  } finally {
    await pan.dispose();
  }
});
