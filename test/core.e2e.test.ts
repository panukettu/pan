import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, jest, setSystemTime, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, utimesSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import path from "node:path";

import { connect, NotSentError } from "../src/client/client.ts";
import { INSTRUCTIONS_DEFAULTS, loadConfig } from "../src/core/config.ts";
import { Pan } from "../src/core/pan.ts";
import { spawnLines } from "../src/core/proc.ts";
import { gitSnapshot } from "../src/core/prompts.ts";
import { Store } from "../src/core/store.ts";
import { UsageBoard } from "../src/core/usage.ts";
import { serve } from "../src/server/server.ts";
import type { ClassifyRequest, NativeSession, PanClient, PanEvent } from "../src/types.ts";
import { FAKE_CONTEXT, fakeDrivers, pauseOpen, tempHome, testConfig } from "./fake-driver.ts";
import { until } from "./fakes/harness.ts";

const home = tempHome();
const config = testConfig(home);

const { world, drivers } = fakeDrivers();
const pan = new Pan({
  config,
  drivers,
  bridge: (token) => ({
    url: "http://127.0.0.1:7433/mcp",
    headers: { "x-pan-session": token },
    instructions: "use pan",
  }),
});
const token = "e2e-token";
const server = serve(pan, 0, { token });
const endpoint = { url: `ws://127.0.0.1:${server.port}/ws`, token };
let client: PanClient;
const events: PanEvent[] = [];

beforeAll(async () => {
  client = await connect(endpoint);
  client.subscribe((event) => events.push(event));
});

afterAll(async () => {
  client.close();
  await server.stop(true);
  await pan.dispose();
});

function savedSession(session: Partial<NativeSession>) {
  return {
    session: {
      nativeId: "saved",
      title: "saved",
      lastMessage: "",
      cwd: "/work",
      updatedAt: Date.now(),
      model: null,
      effort: null,
      context: null,
      busyElsewhere: false,
      ...session,
    },
    items: [],
  };
}

async function turnsEnded(ids: string[]) {
  const deadline = Date.now() + 3000;
  const done = () =>
    ids.every((id) =>
      events.some((e) => e.type === "turn" && e.phase === "ended" && e.sessionId === id),
    );
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`turns did not end for ${ids.join(",")}`);
    await Bun.sleep(10);
  }
}

async function lastAssistant(id: string) {
  const detail = await client.detail(id);
  return detail.items.findLast((i) => i.kind === "assistant");
}

async function startOne(text: string, profile = "claude") {
  const result = await client.start({ agents: [{ profile: profile }], cwd: "/work", text });
  const id = result.sessions[0]?.id ?? "";
  await turnsEnded([id]);
  events.length = 0;
  return id;
}

async function raceAnswers(sessionId: string, promptId: string) {
  const second = await connect(endpoint);
  const answer = { sessionId, promptId, optionId: "deny" };
  try {
    await expect(second.answer({ ...answer, promptId: "stale" })).rejects.toThrow(
      "no pending request stale",
    );
    const results = await Promise.allSettled([client.answer(answer), second.answer(answer)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find((r) => r.status === "rejected")?.reason).toEqual(
      new Error(`no pending request ${promptId}`),
    );
    expect(await second.pending()).toEqual([]);
  } finally {
    second.close();
  }
}

describe("host defaults and paths over the websocket API", () => {
  test("host file completion works over WebSocket and round-trip timing ignores long-running calls", async () => {
    const project = path.join(home, "mentions");
    await Bun.write(path.join(project, "source.ts"), "");
    expect(Bun.spawnSync(["git", "init", "-q"], { cwd: project }).exitCode).toBe(0);
    expect(await client.listFiles(project)).toEqual(["source.ts"]);
    await client.hostInfo();
    expect(client.latencyMs()).toBeLessThan(300);
    await client.shell({ command: "sleep 0.4", cwd: project });
    expect(client.latencyMs()).toBeLessThan(300);
    const response = await fetch(`http://127.0.0.1:${server.port}/rpc/listFiles`, {
      method: "POST",
      body: JSON.stringify([project]),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    });
    expect(await response.json()).toMatchObject({ result: ["source.ts"] });
  });

  test("reports the host account and session defaults", async () => {
    expect(await client.hostInfo()).toMatchObject({
      protocol: 1,
      capabilities: [
        "files",
        "appMcp",
        "branchReview",
        "review",
        "github",
        "followups",
        "bootstrap",
        "transcriptSearch",
        "providerUpdates",
      ],
      homeDir: homedir(),
      username: userInfo().username,
      permissions: config.permissions,
      panchestrator: config.panchestrator,
    });
  });

  test("settings changes the host's defaults for this run, a nested one beside its siblings; an unknown profile fails", async () => {
    const before = await client.settings();
    expect(before).toMatchObject({ askProfile: "codex", "img.provider": "openrouter" });
    const after = await client.settings({ "img.provider": "agy", askProfile: "work" });
    expect(after).toEqual({ ...before, "img.provider": "agy", askProfile: "work" });
    expect(config.img).toEqual({ provider: "agy", model: "x", dir: home });
    await expect(client.settings({ askProfile: "nobody" })).rejects.toThrow("nobody");
    await expect(client.settings({ "panchestrator.profile": "nobody" })).rejects.toThrow("nobody");
    await expect(client.settings({ "handyman.profile": "nobody" })).rejects.toThrow("nobody");
    await expect(client.settings({ "handyman.effort": 5 as never })).rejects.toThrow("a name");
    const picked = {
      "img.aspectRatio": "16:9",
      "panchestrator.model": "fake-opus",
      "panchestrator.effort": "max",
      "panchestrator.permissions": "full" as const,
    };
    expect(await client.settings(picked)).toMatchObject(picked);
    expect(config.img.aspectRatio).toBe("16:9");
    expect(config.panchestrator).toMatchObject({
      model: "fake-opus",
      effort: "max",
      permissions: "full",
    });
    const unset = {
      "img.aspectRatio": null,
      "panchestrator.model": null,
      "panchestrator.effort": null,
      "panchestrator.permissions": null,
    };
    expect(await client.settings(unset)).toMatchObject(unset);
    expect(config.img).not.toHaveProperty("aspectRatio");
    expect(config.panchestrator).not.toHaveProperty("model");
    expect(config.panchestrator).not.toHaveProperty("permissions");
    await expect(client.settings({ "panchestrator.permissions": "nope" as never })).rejects.toThrow(
      "ask, auto, full",
    );
    await expect(client.settings({ "panchestrator.model": 5 as never })).rejects.toThrow("a name");
    await expect(client.settings({ "panchestrator.maxAgents": 0 })).rejects.toThrow("maxAgents");
    expect(await client.settings(before)).toEqual(before);
  });

  test("web.provider defaults to exa and changes live; an unknown provider fails", async () => {
    const before = await client.settings();
    expect(before["web.provider"]).toBe("exa");
    expect(await client.settings({ "web.provider": "zai" })).toMatchObject({
      "web.provider": "zai",
    });
    expect(config.web).toEqual({ provider: "zai" });
    await expect(client.settings({ "web.provider": "bing" as never })).rejects.toThrow("exa, zai");
    expect(await client.settings(before)).toEqual(before);
  });

  test("mcpServers lists masked entries, hot-reloads updates, preserves literal secrets, and resets defaults", async () => {
    const added = await client.mcpServers({
      docs: {
        type: "http",
        url: "https://docs.example.com/mcp",
        headers: { "x-api-key": "top-secret", Authorization: "Bearer $DOCS_MISSING_VAR" },
      },
    });
    const docs = added.find((s) => s.name === "docs");
    expect(docs).toEqual({
      name: "docs",
      config: {
        type: "http",
        url: "https://docs.example.com/mcp",
        headers: { "x-api-key": "***", Authorization: "Bearer $DOCS_MISSING_VAR" },
      },
      builtin: false,
      custom: true,
      missingEnv: ["DOCS_MISSING_VAR"],
    });
    // Re-saving with masked "***" keeps the underlying literal secret intact
    await client.mcpServers({
      docs: {
        type: "http",
        url: "https://docs.example.com/v2",
        headers: { "x-api-key": "***" },
      },
    });
    expect(config.mcpServers["docs"]).toEqual({
      type: "http",
      url: "https://docs.example.com/v2",
      headers: { "x-api-key": "top-secret" },
    });
    await expect(
      client.mcpServers({ bad__: { type: "http", url: "https://x.test" } }),
    ).rejects.toThrow('mcpServers name "bad__"');
    const afterRemove = await client.mcpServers({ docs: null });
    expect(afterRemove.find((s) => s.name === "docs")).toBeUndefined();
  });

  test("settings reads and changes other keys while askProfile names a profile that isn't loaded", async () => {
    const asked = config.askProfile;
    config.askProfile = "zai";
    try {
      expect(await client.settings()).toMatchObject({ askProfile: "zai" });
      expect(await client.settings({ worktree: config.worktree })).toMatchObject({
        askProfile: "zai",
      });
    } finally {
      config.askProfile = asked;
    }
  });

  test("resolves directories on the host and names invalid paths", async () => {
    const base = tempHome();
    const project = path.join(base, "project");
    mkdirSync(project);
    await Bun.write(path.join(base, "file"), "text");
    expect(await client.resolveDir({ path: "~", base })).toBe(homedir());
    expect(await client.resolveDir({ path: "~/.", base })).toBe(homedir());
    expect(await client.resolveDir({ path: "." })).toBe(homedir());
    expect(await client.resolveDir({ path: "project", base })).toBe(project);
    expect(await client.resolveDir({ path: project })).toBe(project);
    await expect(client.resolveDir({ path: "missing", base })).rejects.toThrow(
      "no such directory: missing",
    );
    await expect(client.resolveDir({ path: "file", base })).rejects.toThrow(
      "not a directory: file",
    );
  });

  test("reports the host working tree and returns null outside a repository", async () => {
    const cwd = tempHome();
    expect(Bun.spawnSync(["git", "init", "-b", "wave", cwd]).exitCode).toBe(0);
    await Bun.write(path.join(cwd, "untracked"), "new");
    expect(await client.gitStatus(cwd)).toEqual({
      branch: "wave",
      dirty: true,
      upstream: false,
      ahead: 0,
      behind: 0,
    });
    expect(await client.gitStatus(tmpdir())).toBeNull();
  });
});

describe("pan core over the websocket API", () => {
  test("launches all three agents as a group, streams their replies and lists them", async () => {
    const result = await client.start({
      agents: [{ profile: "all" }],
      cwd: "/work",
      text: "hello all",
    });
    const ids = result.sessions.map((s) => s.id);
    expect(result.group?.sessionIds).toEqual(ids);
    expect(ids.map((id) => id.split(":")[0])).toEqual(["claude", "codex", "agy"]);
    await turnsEnded(ids);
    expect(events.some((e) => e.type === "delta" && e.text === "codex heard: ")).toBe(true);
    expect(await lastAssistant(ids[2] ?? "")).toMatchObject({ text: "agy heard: hello all" });
    const listed = await client.sessions();
    expect(listed.filter((s) => ids.includes(s.id)).map((s) => s.title)).toContain("title claude");
    expect(world.opened.every((o) => o.bridge?.url === "http://127.0.0.1:7433/mcp")).toBe(true);

    events.length = 0;
    await client.send({ ids: ids.slice(0, 2), text: "only two" });
    await turnsEnded(ids.slice(0, 2));
    expect(world.sent.filter((s) => s.text === "only two").map((s) => s.provider)).toEqual([
      "claude",
      "codex",
    ]);
  });

  test("only one client can answer a pending request", async () => {
    const result = await client.start({
      agents: [{ profile: "codex" }],
      cwd: "/work",
      text: "PERMIT delete build",
    });
    const id = result.sessions[0]?.id ?? "";
    const deadline = Date.now() + 2000;
    while (!events.some((e) => e.type === "prompt")) {
      if (Date.now() > deadline) throw new Error("no prompt");
      await Bun.sleep(10);
    }
    const [prompt] = await client.pending();
    expect(prompt).toMatchObject({ sessionId: id, title: "Bash", detail: "rm -rf build" });
    await raceAnswers(id, prompt?.id ?? "");
    await turnsEnded([id]);
    expect(await lastAssistant(id)).toMatchObject({
      text: "codex heard: PERMIT delete build (deny)",
    });
    expect(await client.pending()).toEqual([]);
  });

  test("releasing a session that waits on a prompt resolves the prompt", async () => {
    const result = await client.start({
      agents: [{ profile: "agy" }],
      cwd: "/work",
      text: "PERMIT x",
    });
    const id = result.sessions[0]?.id ?? "";
    const deadline = Date.now() + 2000;
    while (!events.some((e) => e.type === "prompt" && e.prompt.sessionId === id)) {
      if (Date.now() > deadline) throw new Error("no prompt");
      await Bun.sleep(10);
    }
    await client.release(id);
    await Bun.sleep(50);
    expect(events).toContainEqual({
      type: "prompt_resolved",
      sessionId: id,
      promptId: "p1",
      outcome: "cancelled",
    });
    expect(await client.pending()).toEqual([]);
  });

  test("handoff starts the target with the source transcript and instruction", async () => {
    const source = await startOne("design the parser");
    const target = await client.handoff({ from: source, to: "agy", instruction: "implement it" });
    expect(target).toMatchObject({ profile: "agy", parentId: null, cwd: "/work" });
    const brief = world.sent.findLast((s) => s.provider === "agy")?.text ?? "";
    expect(brief).toContain("claude heard: design the parser");
    expect(brief).toContain("Your task now: implement it");
  });

  test("handoff from a child session keeps the source's parent", async () => {
    const parent = await startOne("plan it");
    expect(world.opened.at(-1)?.systemPrompt).toBe("use pan");
    const child = await client.start({
      agents: [{ profile: "codex" }],
      cwd: "/work",
      text: "child",
      parentId: parent,
    });
    const childId = child.sessions[0]?.id ?? "";
    const target = await client.handoff({ from: childId, to: "agy", instruction: "go on" });
    expect(target.parentId).toBe(parent);
    expect(world.opened.at(-1)?.systemPrompt).toBe(`use pan\n\n${config.instructions.worker}`);
  });

  test("handoff defaults to 192k chars, skips handyman when fitting, summarizes omitted overflow via handyman, and falls back on handyman failure", async () => {
    const prevHome = process.env["PAN_HOME"];
    process.env["PAN_HOME"] = tempHome();
    try {
      const defaults = await loadConfig();
      expect(defaults.handoffChars).toBe(192_000);
      expect(defaults.handoffChars).toBe(defaults.consultChars);
    } finally {
      if (prevHome === undefined) {
        delete process.env["PAN_HOME"];
      } else {
        process.env["PAN_HOME"] = prevHome;
      }
    }

    const home = tempHome();
    const fakes = fakeDrivers();
    const handymanPrompts: string[] = [];
    let failHandyman = false;
    const origOpen = fakes.drivers.claude.open;
    fakes.drivers.claude.open = async (opts, sink) => {
      const handle = await origOpen(opts, sink);
      if (!opts.ephemeral) {
        return handle;
      }
      handle.send = async (input) => {
        handymanPrompts.push(input.text);
        if (failHandyman) {
          throw new Error("handyman unavailable");
        }
        const answer = {
          id: crypto.randomUUID(),
          kind: "assistant" as const,
          text: "",
          at: Date.now(),
        };
        sink({ type: "turn", phase: "started", error: null });
        sink({ type: "item", item: answer });
        sink({ type: "delta", itemId: answer.id, text: "Goal: migrate auth to OAuth2." });
        sink({ type: "turn", phase: "ended", error: null });
      };
      return handle;
    };
    fakes.world.saved.set("codex:short", {
      session: {
        nativeId: "short",
        title: "short",
        lastMessage: "",
        cwd: "/work",
        updatedAt: Date.now(),
        model: null,
        effort: null,
        context: null,
        busyElsewhere: false,
      },
      items: [
        { id: "u1", kind: "user", text: "short task", at: 1 },
        { id: "a1", kind: "assistant", text: "short reply", at: 2 },
      ],
    });
    fakes.world.saved.set("codex:long", {
      session: {
        nativeId: "long",
        title: "long",
        lastMessage: "",
        cwd: "/work",
        updatedAt: Date.now(),
        model: null,
        effort: null,
        context: null,
        busyElsewhere: false,
      },
      items: [
        { id: "u1", kind: "user", text: "ORIGINAL GOAL: migrate auth to OAuth2", at: 1 },
        { id: "a1", kind: "assistant", text: `early details ${"x".repeat(400)}`, at: 2 },
        { id: "u2", kind: "user", text: "RECENT TURN: fix token refresh edge case", at: 3 },
        { id: "a2", kind: "assistant", text: "RECENT REPLY: updated refresh.ts", at: 4 },
      ],
    });
    const instructions = { ...INSTRUCTIONS_DEFAULTS, handoffSummary: "Summarize past decisions." };
    const core = new Pan({
      config: testConfig(home, { handoffChars: 200, instructions }),
      drivers: fakes.drivers,
    });
    try {
      // Fits in handoffChars -> zero handyman calls, verbatim transcript
      await core.handoff({ from: "codex:short", to: "agy", instruction: "FAST continue" });
      expect(handymanPrompts).toHaveLength(0);
      const shortBrief = fakes.world.sent.at(-1)?.text ?? "";
      expect(shortBrief).toContain("short task");
      expect(shortBrief).not.toContain("[Summary of earlier conversation]");

      // Overflows handoffChars -> handyman summarizes omitted older prefix, recent tail stays verbatim
      await core.handoff({ from: "codex:long", to: "agy", instruction: "FAST continue" });
      expect(handymanPrompts).toHaveLength(1);
      expect(handymanPrompts[0]).toStartWith(instructions.handoffSummary);
      expect(handymanPrompts[0]).toContain("ORIGINAL GOAL: migrate auth to OAuth2");
      expect(handymanPrompts[0]).not.toContain("RECENT TURN: fix token refresh edge case");
      expect(fakes.world.opened.find((o) => o.ephemeral)?.cwd).toBe(tmpdir());
      const compactBrief = fakes.world.sent.at(-1)?.text ?? "";
      expect(compactBrief).toContain(
        "[Summary of earlier conversation]\nGoal: migrate auth to OAuth2.",
      );
      expect(compactBrief).toContain("RECENT TURN: fix token refresh edge case");
      expect(compactBrief).toContain("RECENT REPLY: updated refresh.ts");
      expect(compactBrief).not.toContain("earlier conversation omitted");

      // Handyman failure logs to stderr and falls back to mechanical omission without failing handoff
      failHandyman = true;
      const stderrLines: string[] = [];
      const stderrSpy = spyOn(process.stderr, "write").mockImplementation((chunk) => {
        stderrLines.push(String(chunk));
        return true;
      });
      try {
        await core.handoff({ from: "codex:long", to: "agy", instruction: "FAST continue" });
      } finally {
        stderrSpy.mockRestore();
      }
      expect(stderrLines.join("")).toContain("handyman unavailable");
      const fallbackBrief = fakes.world.sent.at(-1)?.text ?? "";
      expect(fallbackBrief).toContain("[… earlier conversation omitted …]");
      expect(fallbackBrief).toContain("RECENT REPLY: updated refresh.ts");
    } finally {
      await core.dispose();
    }
  });

  test("consult asks peers with up to consultChars of transcript, full permissions and system instructions, and delivers the answers back", async () => {
    const source = await startOne(`pick a database ${"for the archive ".repeat(1000)}`);
    const results = await client.consult({
      id: source,
      profiles: ["codex", "agy"],
      question: "sqlite ok?",
      deliver: true,
    });
    expect(results.map((r) => [r.profile, r.ok])).toEqual([
      ["codex", true],
      ["agy", true],
    ]);
    expect(results[0]?.text).toContain("codex heard: Give your independent advice");
    const asks = world.opened.slice(-2);
    expect(
      asks.every(
        (o) => o.ephemeral && !o.readOnly && o.permissions === "full" && o.bridge === null,
      ),
    ).toBe(true);
    const asked = world.sent.findLast((s) => s.provider === "agy")?.text ?? "";
    expect(asks.map((o) => o.systemPrompt)).toEqual([
      config.instructions.ask,
      config.instructions.ask,
    ]);
    expect(asked).toStartWith(config.instructions.consult);
    expect(asked).toEndWith("Question: sqlite ok?");
    expect(asked).not.toContain(config.instructions.ask);
    expect(asked).toContain("### User\npick a database");
    expect(asked).not.toContain("earlier conversation omitted");
    const delivered = world.sent.findLast((s) => s.provider === "claude")?.text ?? "";
    expect(delivered).toContain("Opinions from other agents on: sqlite ok?");
    expect((await client.sessions()).some((s) => s.ephemeral)).toBe(false);
  });

  test("a released session lists what pan saw of it and resumes with its history when messaged again", async () => {
    const id = await startOne("remember FOX");
    // the transcript's token count is the fresher; its window and the latest message only pan saw
    const listed = { effort: "high", context: { usedTokens: 1200, windowTokens: null } };
    Object.assign(world.saved.get(id)?.session ?? {}, listed);
    await client.release(id);
    const released = (await client.sessions()).find((s) => s.id === id);
    expect(released).toMatchObject({
      attached: false,
      effort: "high",
      lastMessage: "claude heard: remember FOX",
      context: { usedTokens: 1200, windowTokens: FAKE_CONTEXT.windowTokens },
    });
    await client.send({ ids: [id], text: "what did I say?" });
    await turnsEnded([id]);
    expect(world.opened.at(-1)?.resume).toBe(id.split(":")[1]);
    expect((await client.detail(id)).session).toMatchObject({
      attached: true,
      effort: "high",
      lastMessage: "claude heard: what did I say?",
      context: FAKE_CONTEXT,
    });
    const texts = (await client.detail(id)).items.map((i) => (i.kind === "tool" ? "" : i.text));
    expect(texts).toContain("remember FOX");
    expect(texts).toContain("claude heard: what did I say?");
  });

  test("each provider opens on its requested model and uses the requested effort on turn one", async () => {
    const agents = ["claude", "codex", "agy"].map((profile) => ({
      profile,
      model: profile + "-model",
      effort: "high",
    }));
    const before = world.opened.length;
    const { sessions, errors } = await client.start({ agents, cwd: "/work", text: "FAST models" });
    expect(errors).toEqual([]);
    for (const agent of agents) {
      expect(sessions.find((s) => s.profile === agent.profile)).toMatchObject(agent);
      const open = world.opened.slice(before).find((o) => o.profile.id === agent.profile);
      expect(open?.model).toBe(agent.model);
    }
  });

  test("a released session whose listing omits model and effort keeps the last seen ones", async () => {
    const id = await startOne("hello agy", "agy");
    await client.configure({ id, model: "gemini-pro", effort: "high" });
    Object.assign(world.saved.get(id)?.session ?? {}, { model: null, effort: null });
    await client.release(id);
    const released = (await client.sessions()).find((s) => s.id === id);
    expect(released).toMatchObject({ attached: false, model: "gemini-pro", effort: "high" });
    // reading detail() must not wipe seen model/effort
    await client.detail(id);
    expect((await client.sessions()).find((s) => s.id === id)).toMatchObject({
      model: "gemini-pro",
      effort: "high",
    });
  });

  test("a switched model's window stays unknown until reported, so no listing takes the old one", async () => {
    const id = await startOne("before the switch");
    await client.configure({ id, model: "switched-model" });
    await client.release(id);
    const context = { usedTokens: 10, windowTokens: null };
    const listed = {
      nativeId: "other-run",
      title: "t",
      lastMessage: "",
      cwd: home,
      updatedAt: Date.now(),
    };
    const other = {
      ...listed,
      model: "switched-model",
      effort: null,
      context,
      busyElsewhere: false,
    };
    world.saved.set("claude:other-run", { session: other, items: [] });
    await startOne("refresh the listing", "codex");
    const found = (await client.sessions()).find((s) => s.id === "claude:other-run");
    expect(found?.context).toEqual(context);
  });

  test("a consult with no or an unknown profile fails before delivering anything", async () => {
    const id = await startOne("ask around");
    const question = { id, question: "is it sound?", deliver: true };
    await expect(client.consult({ ...question, profiles: [] })).rejects.toThrow("at least one");
    const unknown = client.consult({ ...question, profiles: ["nobody"] });
    await expect(unknown).rejects.toThrow("unknown profile");
    expect(world.sent.some((s) => s.text.includes("is it sound?"))).toBe(false);
  });

  test("a sub-agent lists under the session it ran in and takes no messages", async () => {
    const parent = await startOne("delegate it");
    const session = { nativeId: "agent-x", title: "Review core", lastMessage: "", cwd: home };
    const listed = { ...session, updatedAt: Date.now(), model: null, effort: null, context: null };
    const agent = { ...listed, busyElsewhere: false, parent: parent.split(":")[1] ?? "" };
    world.saved.set("claude:agent-x", { session: agent, items: [] });
    await client.release(parent);
    const found = (await client.sessions()).find((s) => s.id === "claude:agent-x");
    expect(found).toMatchObject({ parentId: parent, transcriptOnly: true });
    expect((await client.sessions()).find((s) => s.id === parent)?.transcriptOnly).toBe(false);
    const sending = client.send({ ids: ["claude:agent-x"], text: "more" });
    await expect(sending).rejects.toThrow("takes no messages");
    await expect(client.terminal("claude:agent-x")).rejects.toThrow("takes no messages");
  });

  test("a listed session pan never ran takes the window pan saw for its model", async () => {
    const context = { usedTokens: 50_000, windowTokens: null };
    const session = { nativeId: "never-ran", title: "elsewhere", lastMessage: "", cwd: home };
    const listed = { ...session, updatedAt: Date.now(), effort: null, busyElsewhere: false };
    world.saved.set("claude:never-ran", {
      session: { ...listed, model: "fake-model", context },
      items: [],
    });
    // starting a session drops the cached listing; its reply reports the model's window
    const text = "learn the window";
    const started = await client.start({
      agents: [{ profile: "claude", model: "fake-model" }],
      cwd: "/work",
      text,
    });
    await turnsEnded([started.sessions[0]?.id ?? ""]);
    const found = (await client.sessions()).find((s) => s.id === "claude:never-ran");
    expect(found?.context).toEqual({ usedTokens: 50_000, windowTokens: FAKE_CONTEXT.windowTokens });
  });

  test("a session process dying mid-turn ends the turn and detaches it", async () => {
    const result = await client.start({
      agents: [{ profile: "claude" }],
      cwd: "/work",
      text: "CRASH now",
    });
    const id = result.sessions[0]?.id ?? "";
    await turnsEnded([id]);
    expect(events).toContainEqual({
      type: "turn",
      sessionId: id,
      phase: "ended",
      error: "crashed",
    });
    expect((await client.sessions()).find((s) => s.id === id)?.attached).toBe(false);
  });

  test("a session whose first message failed is released and listed only in start errors", async () => {
    events.length = 0;
    const result = await client.start({
      agents: [{ profile: "claude" }],
      cwd: "/work",
      text: "BADSEND",
    });
    expect(result.sessions).toEqual([]);
    expect(result.errors).toEqual(["claude: send failed"]);
    const last = events.findLast((e) => e.type === "session");
    expect(last).toMatchObject({ session: { attached: false, state: "closed" } });
  });

  test("concurrent messages to a released session resume it once", async () => {
    const id = await startOne("count opens");
    await client.release(id);
    const before = world.opened.length;
    await client.send({ ids: [id, id], text: "twice" });
    expect(world.opened.length).toBe(before + 1);
  });

  test("releasing reports the exit once; a message sent meanwhile resumes the session after the close", async () => {
    const id = await startOne("close me");
    const released = pan.release(id);
    await pan.send({ ids: [id], text: "during close" });
    await released;
    await turnsEnded([id]);
    const closed = events.filter(
      (e) => e.type === "session" && e.session.id === id && e.session.state === "closed",
    );
    expect(closed).toHaveLength(1);
    expect(world.opened.at(-1)?.resume).toBe(id.split(":")[1]);
    expect(await lastAssistant(id)).toMatchObject({ text: "claude heard: during close" });
  });

  test("a message waiting on a release fails once dispose started instead of resuming", async () => {
    const fakes = fakeDrivers();
    const core = new Pan({ config: testConfig(tempHome()), drivers: fakes.drivers });
    const started = await core.start({
      agents: [{ profile: "claude" }],
      cwd: "/work",
      text: "FAST",
    });
    const id = started.sessions[0]?.id ?? "";
    const released = core.release(id);
    const sending = core.send({ ids: [id], text: "FAST late" });
    const disposed = core.dispose();
    await expect(sending).rejects.toThrow("pan is shutting down");
    await Promise.all([released, disposed]);
    expect(fakes.world.opened).toHaveLength(1);
  });

  test("calls on a closed connection reject instead of hanging", async () => {
    const other = serve(pan, 0, { token });
    const lost = await connect({ url: `ws://127.0.0.1:${other.port}/ws`, token });
    await other.stop(true);
    await Bun.sleep(100);
    await expect(lost.profiles()).rejects.toBeInstanceOf(NotSentError);
    lost.close();
  });

  test("a crashed session's bridge token stops resolving", async () => {
    const result = await client.start({
      agents: [{ profile: "claude" }],
      cwd: "/work",
      text: "CRASH bridge",
    });
    const id = result.sessions[0]?.id ?? "";
    await turnsEnded([id]);
    const token = world.opened.at(-1)?.bridge?.headers["x-pan-session"] ?? "";
    const error = await client.detail(`bridge:${token}`).catch((e: unknown) => String(e));
    expect(error).toContain("no longer attached");
  });

  test("amphetamine serializes concurrent toggles, restores pmset on failure/exit/dispose, and rejects non-macOS", async () => {
    let lidAllowed = true;
    let spawned = 0;
    let killed = 0;
    let lidRestored = 0;
    let failSpawn = false;
    let gateEnable = () => {};
    let holdEnable = false;
    const proc = { done: (_code: number) => {} };
    const awakePan = new Pan({
      config: testConfig(tempHome()),
      drivers: fakeDrivers().drivers,
      amphetamine: {
        platform: "darwin",
        readLidClosed: async () => Promise.resolve(false),
        enableLidClosed: async () => {
          if (holdEnable) {
            await new Promise<void>((resolve) => {
              gateEnable = resolve;
            });
          }
          return lidAllowed;
        },
        disableLidClosed: async () => {
          lidRestored += 1;
          return Promise.resolve(true);
        },
        spawn: () => {
          if (failSpawn) {
            throw new Error("spawn failed");
          }
          spawned += 1;
          return {
            kill: () => {
              killed += 1;
              proc.done(0);
            },
            exited: new Promise<number>((resolve) => {
              proc.done = resolve;
            }),
          };
        },
      },
    });
    const seen: { active: boolean; lidClosed: boolean }[] = [];
    awakePan.subscribe((event) => {
      if (event.type === "amphetamine") {
        seen.push(event.state);
      }
    });
    expect(await awakePan.amphetamine()).toEqual({ active: false, lidClosed: false });

    // Concurrent enable + disable serialize cleanly: only one spawn, ends disabled with pmset restored.
    holdEnable = true;
    const e1 = awakePan.amphetamine(true);
    const e2 = awakePan.amphetamine(true);
    const d1 = awakePan.amphetamine(false);
    await Bun.sleep(5);
    gateEnable();
    holdEnable = false;
    expect(await e1).toEqual({ active: true, lidClosed: true });
    expect(await e2).toEqual({ active: true, lidClosed: true });
    expect(await d1).toEqual({ active: false, lidClosed: false });
    expect([spawned, killed, lidRestored]).toEqual([1, 1, 1]);

    // Spawn failure after pmset succeeds still restores disablesleep 0.
    failSpawn = true;
    await expect(awakePan.amphetamine(true)).rejects.toThrow("spawn failed");
    expect(lidRestored).toBe(2);
    failSpawn = false;

    // Unexpected exit when lidClosed restores disablesleep 0 and emits off.
    expect(await awakePan.amphetamine(true)).toEqual({ active: true, lidClosed: true });
    proc.done(1);
    await Bun.sleep(10);
    expect(await awakePan.amphetamine()).toEqual({ active: false, lidClosed: false });
    expect(lidRestored).toBe(3);

    // Idle-only fallback + cleanup on dispose.
    lidAllowed = false;
    expect(await awakePan.amphetamine(true)).toEqual({ active: true, lidClosed: false });
    await awakePan.dispose();
    expect(killed).toBe(2);
    expect(seen).toEqual([
      { active: true, lidClosed: true },
      { active: false, lidClosed: false },
      { active: true, lidClosed: true },
      { active: false, lidClosed: false },
      { active: true, lidClosed: false },
    ]);

    const linuxPan = new Pan({
      config: testConfig(tempHome()),
      drivers: fakeDrivers().drivers,
      amphetamine: {
        platform: "linux",
        readLidClosed: async () => Promise.resolve(false),
        enableLidClosed: async () => Promise.resolve(false),
        disableLidClosed: async () => Promise.resolve(true),
        spawn: () => ({ kill: () => {}, exited: Promise.resolve(0) }),
      },
    });
    await expect(linuxPan.amphetamine(true)).rejects.toThrow("macOS");
    await linuxPan.dispose();
  });

  test("amphetamine reports failed pmset restore, preserves pre-existing disablesleep 1, and serializes unexpected exit with re-enable", async () => {
    let restoreOk = false;
    let enabled = 0;
    let disabled = 0;
    let priorLid = false;
    let holdDisable = false;
    let releaseDisable = () => {};
    const spawnLidFlags: boolean[] = [];
    const exits: ((code: number) => void)[] = [];
    const awakePan = new Pan({
      config: testConfig(tempHome()),
      drivers: fakeDrivers().drivers,
      amphetamine: {
        platform: "darwin",
        readLidClosed: async () => Promise.resolve(priorLid),
        enableLidClosed: async () => {
          enabled += 1;
          return Promise.resolve(true);
        },
        disableLidClosed: async () => {
          disabled += 1;
          if (holdDisable) {
            await new Promise<void>((resolve) => {
              releaseDisable = resolve;
            });
          }
          return Promise.resolve(restoreOk);
        },
        spawn: (lidClosed) => {
          spawnLidFlags.push(lidClosed);
          let done = (_code: number) => {};
          const exited = new Promise<number>((resolve) => {
            done = resolve;
          });
          exits.push(done);
          return { kill: () => done(0), exited };
        },
      },
    });
    const seen: { active: boolean; lidClosed: boolean }[] = [];
    awakePan.subscribe((event) => {
      if (event.type === "amphetamine") {
        seen.push(event.state);
      }
    });

    // Failed pmset restore throws and leaves lidClosed true until a retry succeeds.
    expect(await awakePan.amphetamine(true)).toEqual({ active: true, lidClosed: true });
    await expect(awakePan.amphetamine(false)).rejects.toThrow("disablesleep");
    expect(await awakePan.amphetamine()).toEqual({ active: false, lidClosed: true });
    restoreOk = true;
    expect(await awakePan.amphetamine(false)).toEqual({ active: false, lidClosed: false });
    expect([enabled, disabled]).toEqual([1, 2]);

    // Unexpected exit cleanup serializes with a concurrent re-enable so OFF never clobbers ON.
    expect(await awakePan.amphetamine(true)).toEqual({ active: true, lidClosed: true });
    holdDisable = true;
    exits.at(-1)?.(1);
    await Bun.sleep(10);
    const reEnable = awakePan.amphetamine(true);
    await Bun.sleep(10);
    holdDisable = false;
    releaseDisable();
    expect(await reEnable).toEqual({ active: true, lidClosed: true });
    expect(await awakePan.amphetamine()).toEqual({ active: true, lidClosed: true });
    expect(seen.at(-1)).toEqual({ active: true, lidClosed: true });
    expect(await awakePan.amphetamine(false)).toEqual({ active: false, lidClosed: false });

    // Pre-existing disablesleep 1 is never overwritten on enable or disable.
    priorLid = true;
    const beforeCounts = [enabled, disabled];
    expect(await awakePan.amphetamine(true)).toEqual({ active: true, lidClosed: true });
    expect(spawnLidFlags.at(-1)).toBe(false);
    expect(await awakePan.amphetamine(false)).toEqual({ active: false, lidClosed: false });
    expect([enabled, disabled]).toEqual(beforeCounts);
    await awakePan.dispose();
  });

  test("a resumed session keeps the permission mode it was started with", async () => {
    const result = await client.start({
      agents: [{ profile: "codex" }],
      cwd: "/work",
      text: "keep mode",
      permissions: "full",
    });
    const id = result.sessions[0]?.id ?? "";
    await turnsEnded([id]);
    await client.release(id);
    await client.send({ ids: [id], text: "again" });
    expect(world.opened.at(-1)).toMatchObject({ resume: id.split(":")[1], permissions: "full" });
  });

  test("a session switched to another permission mode is listed in it and resumes in it", async () => {
    const result = await client.start({
      agents: [{ profile: "claude" }],
      cwd: "/work",
      text: "stuck in ask",
    });
    const id = result.sessions[0]?.id ?? "";
    await turnsEnded([id]);
    await client.configure({ id, permissions: "auto" });
    await client.release(id);
    const listed = (await client.sessions()).find((s) => s.id === id);
    expect(listed?.permissions).toBe("auto");
    await client.send({ ids: [id], text: "again" });
    expect(world.opened.at(-1)).toMatchObject({ resume: id.split(":")[1], permissions: "auto" });
  });

  test("a live lease held by another process blocks resuming; a stale one does not", async () => {
    const id = await startOne("leased");
    await client.release(id);
    const other = new Store(home);
    expect(other.claim(id, process.ppid)).toBeNull();
    const error = await client.send({ ids: [id], text: "x" }).catch((e: unknown) => String(e));
    expect(error).toContain("open in another pan process");
    other.unclaim(id, process.ppid);
    expect(other.claim(id, 2 ** 22 + 7)).toBeNull();
    other.close();
    await client.send({ ids: [id], text: "taken over" });
    expect(world.opened.at(-1)?.resume).toBe(id.split(":")[1]);
  });

  test("a lease its holder stopped refreshing is stale even when the pid is alive again (reused)", async () => {
    const id = await startOne("reused pid");
    await client.release(id);
    const other = new Store(home);
    setSystemTime(new Date(Date.now() - 60 * 60_000));
    expect(other.claim(id, process.ppid)).toBeNull();
    setSystemTime();
    other.close();
    await client.send({ ids: [id], text: "not blocked" });
    expect(world.opened.at(-1)?.resume).toBe(id.split(":")[1]);
  });

  test("ask keeps files in the user turn and applies system instructions only to the initial answer", async () => {
    const file = path.join(home, "notes.txt");
    await Bun.write(file, "one change");
    const { id = "" } = await client.ask({
      cwd: home,
      text: "FAST review",
      files: [file],
      keep: true,
    });
    expect(world.sent.at(-1)?.text).toBe(
      `FAST review\n\n<file path="${file}">\none change\n</file>`,
    );
    expect(world.opened.at(-1)).toMatchObject({
      bridge: null,
      systemPrompt: config.instructions.ask,
    });

    await client.keep(id);
    await client.send({ ids: [id], text: "FAST implement" });
    expect(world.opened.at(-1)).toMatchObject({
      resume: id.split(":")[1],
      systemPrompt: "use pan",
    });
    expect(world.sent.at(-1)?.text).toBe("FAST implement");
  });

  test("empty ask instructions leave the question alone and omit the system prompt", async () => {
    const fakes = fakeDrivers();
    const instructions = { ...INSTRUCTIONS_DEFAULTS, ask: "" };
    const core = new Pan({
      config: testConfig(tempHome(), { instructions }),
      drivers: fakes.drivers,
    });
    try {
      await core.ask({ cwd: home, text: "FAST plain" });
      expect(fakes.world.sent.at(-1)?.text).toBe("FAST plain");
      expect(fakes.world.opened.at(-1)?.systemPrompt).toBeUndefined();
    } finally {
      await core.dispose();
    }
  });

  test("a kept ask is saved unlisted: keep lists it, discard deletes it, and neither touches other sessions", async () => {
    const listed = await startOne("a listed one");
    const before = world.saved.size;
    const plain = await client.ask({ cwd: "/work", text: "FAST plain" });
    expect([plain.profile, plain.id, world.saved.size]).toEqual(["codex", undefined, before]);
    const kept = await client.ask({
      profile: "claude",
      cwd: "/work",
      text: "FAST kept",
      keep: true,
    });
    const keptId = kept.id ?? "";
    expect(world.saved.has(keptId)).toBe(true);
    expect((await client.sessions()).map((s) => s.id)).not.toContain(keptId);
    await expect(client.discard(listed)).rejects.toThrow("not a kept answer");
    await client.keep(keptId);
    expect((await client.sessions()).map((s) => s.id)).toContain(keptId);
    await expect(client.discard(keptId)).rejects.toThrow("not a kept answer");
    const gone = (await client.ask({ cwd: "/work", text: "FAST gone", keep: true })).id ?? "";
    await client.discard(gone);
    expect(world.saved.has(gone)).toBe(false);
    await expect(client.discard(gone)).rejects.toThrow("not a kept answer");
  });

  test("a kept ask whose send fails can still be discarded; one open in its CLI can't", async () => {
    const failed = await client.ask({ cwd: "/work", text: "BADSEND", keep: true });
    expect(failed.ok).toBe(false);
    await client.discard(failed.id ?? "");
    const busy = (await client.ask({ cwd: "/work", text: "FAST busy", keep: true })).id ?? "";
    const saved = world.saved.get(busy);
    if (saved) {
      saved.session.busyElsewhere = true;
    }
    await expect(client.discard(busy)).rejects.toThrow("open in its CLI");
    expect(world.saved.has(busy)).toBe(true);
  });

  test("a discarded agy ask, which agy can't delete, stays saved and unlisted", async () => {
    const { id = "" } = await client.ask({
      profile: "agy",
      cwd: "/work",
      text: "FAST kept",
      keep: true,
    });
    await client.discard(id);
    expect(world.saved.has(id)).toBe(true);
    const listed = await client.sessions({ limit: 500 });
    expect(listed.map((s) => s.id)).not.toContain(id);
  });

  test("usage, profiles and the plain HTTP endpoint", async () => {
    const usage = await client.usage();
    expect(usage.map((u) => u.source).toSorted()).toEqual(["agy", "claude", "codex"]);
    const response = await fetch(`http://127.0.0.1:${server.port}/rpc/profiles`, {
      method: "POST",
      body: "[]",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    });
    const body = (await response.json()) as { result: { id: string }[] };
    expect(body.result.map((p) => p.id)).toEqual(["claude", "codex", "agy", "work"]);
    expect(await client.terminal("codex:abc")).toMatchObject({
      argv: ["codex", "--resume", "abc"],
    });
  });

  test("a session started from another records it as parent and inherits its permission mode", async () => {
    const started = await client.start({
      agents: [{ profile: "codex" }],
      cwd: "/work",
      text: "parent",
      permissions: "auto",
    });
    const parent = started.sessions[0]?.id ?? "";
    const bridgeToken = world.opened.at(-1)?.bridge?.headers["x-pan-session"] ?? "";
    const child = await client.start({
      agents: [{ profile: "agy" }],
      cwd: "/work",
      text: "child",
      parentId: `bridge:${bridgeToken}`,
    });
    expect(child.sessions[0]?.parentId).toBe(parent);
    expect(world.opened.at(-1)).toMatchObject({ permissions: "auto" });
    expect(config.permissions).toBe("ask");
  });

  test("concurrent usage refreshes share one fetch per source", async () => {
    const fakes = fakeDrivers();
    const { usage } = fakes.drivers.codex;
    let reads = 0;
    fakes.drivers.codex.usage = async (profile) => {
      reads += 1;
      return usage(profile);
    };
    const core = new Pan({ config: testConfig(tempHome()), drivers: fakes.drivers });
    await Promise.all([core.usage(true), core.usage(true)]);
    expect(reads).toBe(1);
    await core.usage(true);
    expect(reads).toBe(2);
    await core.dispose();
  });

  test("failed usage refresh keeps previous windows with error and retries without waiting 60s", async () => {
    const fakes = fakeDrivers();
    const { usage } = fakes.drivers.codex;
    let fail = false;
    let reads = 0;
    fakes.drivers.codex.usage = async (profile) => {
      reads += 1;
      if (fail) {
        throw new Error("network down");
      }
      return usage(profile);
    };
    const core = new Pan({ config: testConfig(tempHome()), drivers: fakes.drivers });
    try {
      const first = (await core.usage(true)).find((r) => r.source === "codex");
      expect(first?.error).toBeNull();
      expect(first?.windows).toHaveLength(1);

      fail = true;
      const stale = (await core.usage(true)).find((r) => r.source === "codex");
      expect(stale?.error).toContain("network down");
      expect(stale?.windows).toEqual(first?.windows);

      fail = false;
      const recovered = (await core.usage(false)).find((r) => r.source === "codex");
      expect(reads).toBe(3);
      expect(recovered?.error).toBeNull();
      expect(recovered?.windows).toEqual(first?.windows);
    } finally {
      await core.dispose();
    }
  });

  test("interrupt() times out on a wedged session handle and suggests releasing it", async () => {
    const fakes = fakeDrivers();
    const baseOpen = fakes.drivers.codex.open;
    fakes.drivers.codex.open = async (opts, sink) => {
      const handle = await baseOpen(opts, sink);
      handle.send = async () => {
        sink({ type: "turn", phase: "started", error: null });
        await Promise.resolve();
      };
      handle.interrupt = async () => new Promise(() => undefined);
      return handle;
    };
    const core = new Pan({ config: testConfig(tempHome()), drivers: fakes.drivers });
    try {
      const started = await core.start({
        agents: [{ profile: "codex" }],
        cwd: "/work",
        text: "hang",
      });
      const id = started.sessions[0]?.id ?? "";
      jest.useFakeTimers();
      const interrupting = core.interrupt(id);
      jest.advanceTimersByTime(5001);
      await expect(interrupting).rejects.toThrow("press R");
    } finally {
      jest.useRealTimers();
      await core.dispose();
    }
  });

  test("an interrupted turn cancels the consult it started; other consults keep running", async () => {
    const fakes = fakeDrivers();
    const core = new Pan({ config: testConfig(tempHome()), drivers: fakes.drivers });
    const started = await core.start({
      agents: [{ profile: "claude" }],
      cwd: "/work",
      text: "SLOW parent",
    });
    const parent = started.sessions[0]?.id ?? "";
    const consult = { id: parent, question: "which?", deliver: false };
    const withTurn = core.consult({ ...consult, profiles: ["codex"], withTurn: true });
    const plain = core.consult({ ...consult, profiles: ["agy"] });
    const deadline = Date.now() + 2000;
    while (fakes.world.sent.length < 3) {
      if (Date.now() > deadline) throw new Error("consults did not start");
      await Bun.sleep(5);
    }
    await core.interrupt(parent);
    expect(await withTurn).toEqual([
      { profile: "codex", ok: false, text: "cancelled with the asking turn" },
    ]);
    expect([...fakes.world.alive].filter((key) => key.startsWith("codex:"))).toEqual([]);
    expect((await plain)[0]).toMatchObject({ profile: "agy", ok: true });
    await core.dispose();
  });

  test("img with provider agy runs an ephemeral full-permission agy session and collects the generated image", async () => {
    const home = tempHome();
    const outDir = path.join(home, "out");
    const artifact = path.join(home, "artifact.png");
    const fakes = fakeDrivers();
    const prompts: string[] = [];
    let mode: "target" | "artifact" | "none" = "target";
    const baseOpen = fakes.drivers.agy.open;
    fakes.drivers.agy.open = async (opts, sink) => {
      const handle = await baseOpen(opts, sink);
      handle.send = async (input) => {
        prompts.push(input.text);
        sink({
          type: "item",
          item: { id: crypto.randomUUID(), kind: "user", text: input.text, at: Date.now() },
        });
        sink({ type: "turn", phase: "started", error: null });
        const match = /`(?<dest>[^`]+\.png)`/u.exec(input.text)?.groups?.["dest"];
        let reply = "no image produced";
        if (mode === "target" && match) {
          await Bun.write(match, "PNG-TARGET");
          reply = match;
        } else if (mode === "artifact") {
          await Bun.write(artifact, "PNG-ARTIFACT");
          reply = `saved at ${artifact}`;
        }
        sink({
          type: "item",
          item: { id: crypto.randomUUID(), kind: "assistant", text: reply, at: Date.now() },
        });
        sink({ type: "turn", phase: "ended", error: null });
      };
      return handle;
    };
    const agyConfig = {
      ...testConfig(home),
      instructions: { ...INSTRUCTIONS_DEFAULTS, image: "Use a watercolor style." },
      img: { provider: "agy" as const, model: "x", dir: outDir, aspectRatio: "16:9" },
    };
    const core = new Pan({ config: agyConfig, drivers: fakes.drivers });
    try {
      const first = await core.img({ prompt: "red boat" });
      expect(first).toHaveLength(1);
      expect(first[0]?.error).toBeNull();
      expect(first[0]?.model).toBe("agy");
      expect(first[0]?.path?.startsWith(outDir)).toBe(true);
      expect(await Bun.file(first[0]?.path ?? "").text()).toBe("PNG-TARGET");
      expect(fakes.world.opened.at(-1)).toMatchObject({
        ephemeral: true,
        readOnly: false,
        permissions: "full",
        bridge: null,
        cwd: outDir,
      });
      expect(prompts[0]).toStartWith(agyConfig.instructions.image);
      expect(prompts[0]).toContain("Brief: red boat");
      expect(prompts[0]).toContain("16:9");
      expect([...fakes.world.alive]).toEqual([]);
      expect(await core.sessions()).toEqual([]);

      mode = "artifact";
      const second = await core.img({ prompt: "blue pond" });
      expect(second[0]?.error).toBeNull();
      expect(second[0]?.path?.startsWith(outDir)).toBe(true);
      expect(second[0]?.path).not.toBe(artifact);
      expect(await Bun.file(second[0]?.path ?? "").text()).toBe("PNG-ARTIFACT");

      mode = "none";
      const third = await core.img({ prompt: "missing" });
      expect(third[0]).toMatchObject({ model: "agy", path: null });
      expect(third[0]?.error).toContain("no image");
    } finally {
      await core.dispose();
    }
  });

  test("img rejects failed turns, ignores old/ls images, handles spaces and %20, avoids filename collisions, and rejects bad provider", async () => {
    const home = tempHome();
    const outDir = path.join(home, "out");
    const spaceDir = path.join(home, "my images");
    mkdirSync(spaceDir, { recursive: true });
    const oldFile = path.join(home, "old.png");
    await Bun.write(oldFile, "OLD");
    const past = new Date(Date.now() - 60_000);
    utimesSync(oldFile, past, past);
    const spaceFile = path.join(spaceDir, "new art.png");
    const fakes = fakeDrivers();
    let scenario: "fail" | "ls-old" | "space" | "encoded" | "target" = "fail";
    const baseOpen = fakes.drivers.agy.open;
    fakes.drivers.agy.open = async (opts, sink) => {
      const handle = await baseOpen(opts, sink);
      handle.send = async (input) => {
        sink({ type: "turn", phase: "started", error: null });
        if (scenario === "fail") {
          const match = /to `([^`]+)`/u.exec(input.text)?.[1] ?? "";
          await Bun.write(match, "IGNORED");
          sink({
            type: "item",
            item: { id: crypto.randomUUID(), kind: "assistant", text: match, at: Date.now() },
          });
          sink({ type: "turn", phase: "ended", error: "tool crashed" });
          return;
        }
        if (scenario === "ls-old") {
          sink({
            type: "item",
            item: {
              id: crypto.randomUUID(),
              kind: "tool",
              name: "bash",
              action: "run",
              targets: ["ls"],
              summary: "ls",
              status: "done",
              output: oldFile,
              at: Date.now(),
            },
          });
          sink({
            type: "item",
            item: {
              id: crypto.randomUUID(),
              kind: "assistant",
              text: `saw ${oldFile}`,
              at: Date.now(),
            },
          });
          sink({ type: "turn", phase: "ended", error: null });
          return;
        }
        if (scenario === "space" || scenario === "encoded") {
          await Bun.write(spaceFile, "SPACE-PNG");
          const reply =
            scenario === "encoded"
              ? `saved to file://${spaceFile.replaceAll(" ", "%20")}`
              : `saved to \`${spaceFile}\``;
          sink({
            type: "item",
            item: { id: crypto.randomUUID(), kind: "assistant", text: reply, at: Date.now() },
          });
          sink({ type: "turn", phase: "ended", error: null });
          return;
        }
        const match = /to `([^`]+)`/u.exec(input.text)?.[1] ?? "";
        await Bun.write(match, "UNIQUE");
        sink({
          type: "item",
          item: { id: crypto.randomUUID(), kind: "assistant", text: match, at: Date.now() },
        });
        sink({ type: "turn", phase: "ended", error: null });
      };
      return handle;
    };
    const core = new Pan({
      config: {
        ...testConfig(home),
        img: { provider: "agy" as const, model: "x", dir: outDir },
      },
      drivers: fakes.drivers,
    });
    try {
      scenario = "fail";
      const failed = await core.img({ prompt: "boat" });
      expect(failed[0]?.path).toBeNull();
      expect(failed[0]?.error).toContain("tool crashed");

      scenario = "ls-old";
      const ignored = await core.img({ prompt: "boat" });
      expect(ignored[0]?.path).toBeNull();

      scenario = "space";
      const spaced = await core.img({ prompt: "boat" });
      expect(spaced[0]?.error).toBeNull();
      expect(await Bun.file(spaced[0]?.path ?? "").text()).toBe("SPACE-PNG");

      scenario = "encoded";
      const encoded = await core.img({ prompt: "boat" });
      expect(encoded[0]?.error).toBeNull();
      expect(await Bun.file(encoded[0]?.path ?? "").text()).toBe("SPACE-PNG");

      scenario = "target";
      const [a, b] = await Promise.all([
        core.img({ prompt: "same prompt" }),
        core.img({ prompt: "same prompt" }),
      ]);
      expect(a[0]?.path).not.toBe(b[0]?.path);

      await expect(core.img({ prompt: "x", provider: "agyy" as unknown as "agy" })).rejects.toThrow(
        'unknown img provider "agyy"',
      );
    } finally {
      await core.dispose();
    }
  });

  test("model catalog saves per profile to model-catalog.json, updates only on change, and feeds detached detail()", async () => {
    const home = tempHome();
    const catalogPath = path.join(home, "model-catalog.json");
    const fakes = fakeDrivers();
    let offered = [
      { name: "m1", label: "Model One", id: "m1", efforts: ["low", "high"] },
      { name: "m2", label: "Model Two", id: "m2", efforts: [] },
    ];
    const origOpen = fakes.drivers.claude.open;
    fakes.drivers.claude.open = async (opts, sink) => {
      const handle = await origOpen(opts, (e) => {
        if (e.type !== "models") {
          sink(e);
        }
      });
      sink({ type: "models", models: offered });
      return handle;
    };

    const core1 = new Pan({ config: testConfig(home), drivers: fakes.drivers });
    let id = "";
    try {
      const started = await core1.start({
        agents: [{ profile: "claude" }],
        cwd: "/repo",
        text: "FAST hello",
      });
      id = started.sessions[0]!.id;
      expect(await Bun.file(catalogPath).json()).toEqual({ claude: offered });

      // unchanged open does not rewrite the file
      const oldTime = new Date(Date.now() - 60_000);
      utimesSync(catalogPath, oldTime, oldTime);
      const beforeMtime = (await Bun.file(catalogPath).stat()).mtimeMs;
      await core1.start({ agents: [{ profile: "claude" }], cwd: "/repo", text: "FAST second" });
      expect((await Bun.file(catalogPath).stat()).mtimeMs).toBe(beforeMtime);

      // empty models event does not wipe the saved catalog
      offered = [];
      await core1.start({ agents: [{ profile: "claude" }], cwd: "/repo", text: "FAST empty" });
      expect(await Bun.file(catalogPath).json()).toHaveProperty("claude.0.name", "m1");
    } finally {
      await core1.dispose();
    }

    // fresh Pan reads model-catalog.json and returns it for detached sessions
    const core2 = new Pan({ config: testConfig(home), drivers: fakes.drivers });
    try {
      const detached = await core2.detail(id);
      expect(detached.session.attached).toBe(false);
      expect(await core2.catalog()).toHaveProperty("claude.0.name", "m1");
      expect(detached.models.map((m) => m.name)).toEqual(["m1", "m2"]);

      // updated models on a newly opened session overwrite the file
      offered = [{ name: "m3", label: "Model Three", id: "m3", efforts: ["max"] }];
      await core2.start({ agents: [{ profile: "claude" }], cwd: "/repo", text: "FAST update" });
      expect(await Bun.file(catalogPath).json()).toEqual({ claude: offered });
      expect((await core2.detail(id)).models).toEqual(offered);
    } finally {
      await core2.dispose();
    }
  });

  test("provider-scoped sessions() and detail() only list the requested provider", async () => {
    const home = tempHome();
    const fakes = fakeDrivers();
    const listed: string[] = [];
    for (const provider of ["claude", "codex", "agy"] as const) {
      const orig = fakes.drivers[provider].list;
      fakes.drivers[provider].list = async () => {
        listed.push(provider);
        return orig();
      };
    }
    const core = new Pan({ config: testConfig(home), drivers: fakes.drivers });
    try {
      await core.sessions({ provider: "claude" });
      await core.detail("codex:missing-id");
      expect(listed).toEqual(["claude", "codex"]);
    } finally {
      await core.dispose();
    }
  });

  test("list, detail and search share one provider listing while names and archive stay current", async () => {
    const fakes = fakeDrivers();
    fakes.world.saved.set("claude:shared", savedSession({ nativeId: "shared" }));
    const list = spyOn(fakes.drivers.claude, "list");
    const core = new Pan({ config: testConfig(tempHome()), drivers: fakes.drivers });
    try {
      await Promise.all([core.sessions(), core.sessions({ provider: "claude" })]);
      await core.detail("claude:shared");
      await core.searchTranscripts({ query: "anything" });
      await core.rename({ id: "claude:shared", name: "renamed" });
      expect(await core.sessions()).toMatchObject([{ name: "renamed" }]);
      expect(list).toHaveBeenCalledTimes(1);
    } finally {
      await core.dispose();
    }
  });

  test("a session its CLI saved after the cached listing still opens by id", async () => {
    const fakes = fakeDrivers();
    const core = new Pan({ config: testConfig(tempHome()), drivers: fakes.drivers });
    try {
      await core.sessions();
      fakes.world.saved.set("codex:fresh", savedSession({ nativeId: "fresh", title: "Fresh" }));
      expect((await core.detail("codex:fresh")).session.title).toBe("Fresh");
    } finally {
      await core.dispose();
    }
  });

  test("two details at once both find a session newer than the cached listing, and unknown ids reread it once", async () => {
    const fakes = fakeDrivers();
    const list = spyOn(fakes.drivers.claude, "list");
    const core = new Pan({ config: testConfig(tempHome()), drivers: fakes.drivers });
    try {
      await core.sessions();
      fakes.world.saved.set("claude:fresh", savedSession({ nativeId: "fresh", cwd: "/work/new" }));
      const both = await Promise.all([core.detail("claude:fresh"), core.detail("claude:fresh")]);
      expect(both.map((d) => d.session.cwd)).toEqual(["/work/new", "/work/new"]);

      list.mockClear();
      await Promise.all([core.detail("claude:unknown"), core.detail("claude:unknown")]);
      expect(list).toHaveBeenCalledTimes(1);
    } finally {
      await core.dispose();
    }
  });

  test("a failed listing is retried at once and one overtaken by a new session is not reused", async () => {
    const fakes = fakeDrivers();
    const saved = savedSession({ nativeId: "late" });
    let finish = () => {};
    const list = spyOn(fakes.drivers.claude, "list");
    const core = new Pan({ config: testConfig(tempHome()), drivers: fakes.drivers });
    try {
      list.mockRejectedValueOnce(new Error("busy"));
      expect(await core.sessions()).toEqual([]);
      fakes.world.saved.set("claude:late", saved);
      expect(await core.sessions()).toHaveLength(1);

      await core.start({ agents: [{ profile: "claude" }], cwd: "/work", text: "FAST one" });
      list.mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        return [];
      });
      const overtaken = core.sessions();
      await core.start({ agents: [{ profile: "claude" }], cwd: "/work", text: "FAST two" });
      finish();
      await overtaken;
      const listed = await core.sessions();
      expect(listed.map((s) => s.id)).toContain("claude:late");
    } finally {
      await core.dispose();
    }
  });

  test("sessions filters archived ones before the limit and lists both when unasked", async () => {
    const fakes = fakeDrivers();
    fakes.world.saved.set("claude:new", savedSession({ nativeId: "new", updatedAt: 2 }));
    fakes.world.saved.set("claude:old", savedSession({ nativeId: "old", updatedAt: 1 }));
    const core = new Pan({ config: testConfig(tempHome()), drivers: fakes.drivers });
    try {
      await core.archive({ ids: ["claude:new"], archived: true });
      expect(await core.sessions({ archived: false, limit: 1 })).toMatchObject([
        { nativeId: "old" },
      ]);
      expect(await core.sessions({ archived: true })).toMatchObject([{ nativeId: "new" }]);
      expect(await core.sessions()).toHaveLength(2);
    } finally {
      await core.dispose();
    }
  });

  test("archive cascades to descendants, persists across store reload, and unarchive restores both", async () => {
    const home = tempHome();
    const fakes = fakeDrivers();
    const now = Date.now();
    fakes.world.saved.set("claude:parent-1", {
      session: {
        nativeId: "parent-1",
        title: "parent task",
        lastMessage: "",
        cwd: home,
        updatedAt: now,
        model: null,
        effort: null,
        context: null,
        busyElsewhere: false,
      },
      items: [],
    });
    fakes.world.saved.set("claude:sub-1", {
      session: {
        nativeId: "sub-1",
        title: "subagent",
        lastMessage: "",
        cwd: home,
        updatedAt: now - 1000,
        model: null,
        effort: null,
        context: null,
        busyElsewhere: false,
        parent: "parent-1",
      },
      items: [],
    });
    const core1 = new Pan({ config: testConfig(home), drivers: fakes.drivers });
    try {
      const affected = await core1.archive({ ids: ["claude:parent-1"], archived: true });
      expect(new Set(affected)).toEqual(new Set(["claude:parent-1", "claude:sub-1"]));
      const listed = await core1.sessions();
      expect(listed.find((s) => s.id === "claude:parent-1")?.archived).toBe(true);
      expect(listed.find((s) => s.id === "claude:sub-1")?.archived).toBe(true);
    } finally {
      await core1.dispose();
    }

    const core2 = new Pan({ config: testConfig(home), drivers: fakes.drivers });
    try {
      const reloaded = await core2.sessions();
      expect(reloaded.find((s) => s.id === "claude:parent-1")?.archived).toBe(true);
      expect(reloaded.find((s) => s.id === "claude:sub-1")?.archived).toBe(true);
      await core2.archive({ ids: ["claude:parent-1"], archived: false });
      const restored = await core2.sessions();
      expect(restored.find((s) => s.id === "claude:parent-1")?.archived).toBe(false);
      expect(restored.find((s) => s.id === "claude:sub-1")?.archived).toBe(false);
    } finally {
      await core2.dispose();
    }
  });

  test("curate renames non-archived sessions via handyman ephemerally from the user's latest messages, and enhance rewrites drafts", async () => {
    const home = tempHome();
    const fakes = fakeDrivers();
    const now = Date.now();
    fakes.world.saved.set("codex:s1", {
      session: {
        nativeId: "s1",
        title: "initial auth debug",
        lastMessage: "found token expiry bug",
        cwd: "/nonexistent/worktrees/pan/main-codex-22-12-10-25/src",
        updatedAt: now,
        model: null,
        effort: null,
        context: null,
        busyElsewhere: false,
      },
      items: [
        { id: "u1", kind: "user", text: "can you change the working dir ".repeat(200), at: now },
        { id: "a1", kind: "assistant", text: "worktree chatter", at: now },
        { id: "u2", kind: "user", text: "debug oauth token refresh", at: now },
      ],
    });
    fakes.world.saved.set("codex:s2", {
      session: {
        nativeId: "s2",
        title: "archived one",
        lastMessage: "",
        cwd: "/repo/app",
        updatedAt: now - 1000,
        model: null,
        effort: null,
        context: null,
        busyElsewhere: false,
      },
      items: [],
    });
    fakes.world.saved.set("claude:sub-1", {
      session: {
        nativeId: "sub-1",
        title: "subagent transcript",
        lastMessage: "",
        cwd: "/repo/app",
        updatedAt: now - 500,
        model: null,
        effort: null,
        context: null,
        busyElsewhere: false,
        parent: "s1",
      },
      items: [],
    });
    const configured: unknown[] = [];
    const origOpen = fakes.drivers.claude.open;
    fakes.drivers.claude.open = async (opts, sink) => {
      const handle = await origOpen(opts, sink);
      const reply = (text: string) => {
        const answer = {
          id: crypto.randomUUID(),
          kind: "assistant" as const,
          text: "",
          at: Date.now(),
        };
        sink({ type: "turn", phase: "started", error: null });
        sink({ type: "item", item: answer });
        sink({ type: "delta", itemId: answer.id, text });
        sink({ type: "turn", phase: "ended", error: null });
      };
      const origConfigure = handle.configure.bind(handle);
      handle.configure = async (settings) => {
        configured.push(settings);
        await origConfigure(settings);
      };
      handle.send = async (input) => {
        fakes.world.sent.push({
          provider: "claude",
          nativeId: handle.nativeId,
          text: input.text,
          images: input.images ?? [],
        });
        if (input.text.includes("<draft>")) {
          reply("Fix the OAuth token refresh bug in src/auth.ts");
        } else if (input.text.includes('"category: <name>"')) {
          reply(`"OAuth refresh"\ncategory: ${proposal}`);
        } else {
          reply("Fix OAuth token refresh");
        }
      };
      return handle;
    };
    const asked: ClassifyRequest[] = [];
    let pick = "billing";
    let proposal = "sessions";
    const core = new Pan({
      config: testConfig(home, { handyman: { profile: "claude", model: "haiku", effort: "low" } }),
      drivers: fakes.drivers,
      classifier: {
        classify: async (req) => {
          asked.push(req);
          if (pick === "down") {
            throw new Error("classify failed (529): overloaded");
          }
          const category = {
            type: "choice" as const,
            choice: pick,
            confidence: 0.9,
            probabilities: {},
          };
          return Promise.resolve({
            model: "jev-test",
            answers: { category },
            usage: { inputTokens: 1, outputTokens: 0 },
          });
        },
      },
    });
    try {
      await core.archive({ ids: ["codex:s2"], archived: true });
      const curated = await core.curate({ filter: "all" });
      expect(curated.entries).toEqual([
        { id: "codex:s1", name: "Fix OAuth token refresh", category: null, error: null },
      ]);
      const sessions = await core.sessions();
      expect(sessions.find((s) => s.id === "codex:s1")?.name).toBe("Fix OAuth token refresh");
      expect(sessions.find((s) => s.id === "codex:s2")?.name).toBeNull();
      expect(sessions.find((s) => s.id === "claude:sub-1")?.name).toBeNull();
      expect(sessions.map((s) => s.id).sort()).toEqual(["claude:sub-1", "codex:s1", "codex:s2"]);
      expect(fakes.world.opened.at(-1)).toMatchObject({
        ephemeral: true,
        readOnly: true,
        model: "haiku",
        cwd: homedir(),
      });
      expect(configured).toContainEqual({ effort: "low" });

      expect(asked).toEqual([]);
      const categorize = { filter: "", ids: ["codex:s1"], categories: ["auth", "billing"] };
      expect((await core.curate(categorize)).entries).toEqual([
        { id: "codex:s1", name: "OAuth refresh", category: "billing", error: null },
      ]);
      expect(asked[0]?.state).toMatchObject({
        name: "OAuth refresh",
        folder: "pan/src",
        userMessages: ["debug oauth token refresh"],
      });
      expect(asked[0]?.questions).toEqual({
        category: {
          type: "choice",
          instructions: expect.stringContaining("project"),
          criteria: { auth: null, billing: null, "(none)": expect.any(String) },
        },
      });
      pick = "(none)";
      expect((await core.curate(categorize)).entries[0]?.category).toBe("sessions");
      proposal = "Auth";
      expect((await core.curate(categorize)).entries[0]?.category).toBeNull();
      proposal = "(none)";
      expect(
        (await core.curate({ ...categorize, categories: [] })).entries[0]?.category,
      ).toBeNull();
      proposal = "sessions";
      const prompt = fakes.world.sent.at(-3)?.text ?? "";
      expect(prompt).toContain("project");
      expect(prompt).toContain("Folder: pan/src");
      expect(prompt).not.toContain("Make it unlike");
      pick = "down";
      expect((await core.curate(categorize)).entries).toEqual([
        {
          id: "codex:s1",
          name: "OAuth refresh",
          category: null,
          error: "category: classify failed (529): overloaded",
        },
      ]);
      const asks = asked.length;
      expect((await core.curate({ ...categorize, categories: [] })).entries[0]?.category).toBe(
        "sessions",
      );
      expect(asked).toHaveLength(asks);
      expect((await core.curate({ ...categorize, skipCategoryIds: ["codex:s1"] })).entries).toEqual(
        [{ id: "codex:s1", name: "Fix OAuth token refresh", category: null, error: null }],
      );
      expect(asked).toHaveLength(asks);
      expect(prompt).toStartWith("Name this session.");
      expect(prompt).toContain("debug oauth token refresh\n</user_messages>");
      expect(prompt).not.toContain("working dir");
      expect(prompt).not.toContain("worktree chatter");

      await core.settings({ categorizationLevel: 0 });
      pick = "personal";
      expect((await core.curate({ ...categorize, categories: [] })).entries[0]?.category).toBe(
        "personal",
      );
      expect(asked.at(-1)?.questions).toMatchObject({
        category: { criteria: { work: null, personal: null, others: null } },
      });
      expect(fakes.world.sent.at(-1)?.text).not.toContain("category: <name>");
      pick = "billing";
      expect((await core.curate(categorize)).entries[0]?.category).toBe("others");
      await core.settings({ categorizationLevel: 2 });
      expect((await core.curate(categorize)).entries[0]?.category).toBe("billing");
      expect(asked.at(-1)?.questions).toMatchObject({
        category: { instructions: expect.stringContaining("topic") },
      });
      expect(fakes.world.sent.at(-1)?.text).toContain("topic");

      const rewritten = await core.enhance({ draft: "fix auth", cwd: "/repo/app" });
      expect(rewritten).toBe("Fix the OAuth token refresh bug in src/auth.ts");
      expect(fakes.world.sent.at(-1)?.text).toStartWith(INSTRUCTIONS_DEFAULTS.enhance);
      expect(fakes.world.opened.every((o) => !o.systemPrompt)).toBe(true);
    } finally {
      await core.dispose();
    }
  });

  test("parallel detail() calls for detached sessions of one provider share a single provider list scan", async () => {
    const fakes = fakeDrivers();
    for (const [nativeId, title, updatedAt] of [
      ["s1", "First", 100],
      ["s2", "Second", 200],
    ] as const) {
      fakes.world.saved.set(`codex:${nativeId}`, {
        session: {
          nativeId,
          title,
          lastMessage: "",
          cwd: "/work",
          updatedAt,
          model: null,
          effort: null,
          context: null,
          busyElsewhere: false,
        },
        items: [],
      });
    }
    let codexLists = 0;
    const origList = fakes.drivers.codex.list;
    fakes.drivers.codex.list = async () => {
      codexLists += 1;
      await Bun.sleep(20);
      return origList();
    };
    const core = new Pan({ config: testConfig(tempHome()), drivers: fakes.drivers });
    try {
      const [d1, d2] = await Promise.all([core.detail("codex:s1"), core.detail("codex:s2")]);
      expect(codexLists).toBe(1);
      expect(d1.session.title).toBe("First");
      expect(d2.session.title).toBe("Second");
    } finally {
      await core.dispose();
    }
  });

  test("UsageBoard prevents stale in-flight fetches from overwriting newer refresh or live merge", async () => {
    const fakes = fakeDrivers();
    let resolveSlow = () => {};
    let calls = 0;
    const reportOf = (usedPercent: number) => ({
      source: "claude",
      label: "claude",
      windows: [{ label: "5h", usedPercent, resetsAt: null }],
      note: null,
      fetchedAt: Date.now(),
      error: null,
    });
    fakes.drivers.claude.usage = async (_profile, refresh) => {
      calls += 1;
      const n = calls;
      if (!refresh && n === 1) {
        await new Promise<void>((resolve) => {
          resolveSlow = resolve;
        });
        return reportOf(10);
      }
      return reportOf(80);
    };
    const board = new UsageBoard(testConfig(tempHome()).profiles, fakes.drivers);

    // Case 1: slow refresh=false vs fast refresh=true
    const slow = board.all(false);
    await Bun.sleep(10);
    const fast = await board.all(true);
    expect(fast.find((r) => r.source === "claude")?.windows[0]?.usedPercent).toBe(80);
    resolveSlow();
    await slow;
    const cached = await board.all(false);
    expect(cached.find((r) => r.source === "claude")?.windows[0]?.usedPercent).toBe(80);

    // Case 2: slow refresh=true returning multiple windows vs live single-window merge()
    let resolveSecondSlow = () => {};
    fakes.drivers.claude.usage = async () => {
      await new Promise<void>((resolve) => {
        resolveSecondSlow = resolve;
      });
      return {
        ...reportOf(30),
        windows: [
          { label: "5h", usedPercent: 30, resetsAt: null },
          { label: "week", usedPercent: 60, resetsAt: null },
        ],
      };
    };
    const slowRefresh = board.all(true);
    await Bun.sleep(10);
    board.merge(reportOf(95));
    resolveSecondSlow();
    const refreshed = await slowRefresh;
    expect(refreshed.find((r) => r.source === "claude")?.windows).toEqual([
      { label: "5h", usedPercent: 95, resetsAt: null },
      { label: "week", usedPercent: 60, resetsAt: null },
    ]);
    const afterMerge = await board.all(false);
    expect(afterMerge.find((r) => r.source === "claude")?.windows).toEqual([
      { label: "5h", usedPercent: 95, resetsAt: null },
      { label: "week", usedPercent: 60, resetsAt: null },
    ]);
  });

  test("UsageBoard orders windows 7d, 5h, ext · 7d, ext · 5h, then others across fetches, stale errors and live merges", async () => {
    const fakes = fakeDrivers();
    let fail = false;
    fakes.drivers.agy.usage = async () => {
      if (fail) {
        return {
          source: "agy",
          label: "Antigravity",
          windows: [],
          note: null,
          error: "network down",
          fetchedAt: Date.now(),
        };
      }
      return {
        source: "agy",
        label: "Antigravity",
        windows: [
          { label: "ext · 5h", usedPercent: 10, resetsAt: null },
          { label: "5h", usedPercent: 20, resetsAt: null },
          { label: "1mo", usedPercent: 30, resetsAt: null },
          { label: "7d", usedPercent: 40, resetsAt: null },
          { label: "ext · 7d", usedPercent: 50, resetsAt: null },
        ],
        note: null,
        error: null,
        fetchedAt: Date.now(),
      };
    };
    const board = new UsageBoard(testConfig(tempHome()).profiles, fakes.drivers);
    const expected = ["7d", "5h", "ext · 7d", "ext · 5h", "1mo"];

    const fresh = (await board.all(true)).find((r) => r.source === "agy");
    expect(fresh?.windows.map((w) => w.label)).toEqual(expected);

    fail = true;
    const stale = (await board.all(true)).find((r) => r.source === "agy");
    expect(stale?.error).toBe("network down");
    expect(stale?.windows.map((w) => w.label)).toEqual(expected);

    const liveFirst = board.merge({
      source: "claude",
      label: "claude",
      windows: [
        { label: "7d Opus", usedPercent: 5, resetsAt: null },
        { label: "5h", usedPercent: 15, resetsAt: null },
      ],
      note: null,
      error: null,
      fetchedAt: Date.now(),
    });
    expect(liveFirst?.windows.map((w) => w.label)).toEqual(["5h", "week", "7d Opus"]);

    const liveSecond = board.merge({
      source: "claude",
      label: "claude",
      windows: [{ label: "7d", usedPercent: 25, resetsAt: null }],
      note: null,
      error: null,
      fetchedAt: Date.now(),
    });
    expect(liveSecond?.windows.map((w) => w.label)).toEqual(["7d", "5h", "week", "7d Opus"]);
  });

  test("live usage events neither stand in for a full fetch nor postpone the next one", async () => {
    const fakes = fakeDrivers();
    const start = Date.now();
    const usageAt = (label: string, fetchedAt: number) => ({
      source: "claude",
      label: "claude",
      windows: [{ label, usedPercent: 50, resetsAt: null }],
      note: null,
      fetchedAt,
      error: null,
    });
    const fetched = spyOn(fakes.drivers.claude, "usage").mockImplementation(async () =>
      usageAt("week", Date.now()),
    );
    const profiles = [{ id: "claude", provider: "claude" as const }];
    const board = new UsageBoard(profiles, fakes.drivers);
    try {
      board.merge(usageAt("5h", start));
      expect((await board.all(false))[0]?.windows.map((w) => w.label)).toEqual(["week"]);
      expect(fetched).toHaveBeenCalledTimes(1);

      setSystemTime(start + 50_000);
      board.merge(usageAt("5h", Date.now()));
      await board.all(false);
      expect(fetched).toHaveBeenCalledTimes(1);

      setSystemTime(start + 70_000);
      const running = board.all(false);
      board.merge(usageAt("5h", start + 80_000));
      expect((await running)[0]?.fetchedAt).toBe(start + 80_000);
      expect(fetched).toHaveBeenCalledTimes(2);
    } finally {
      setSystemTime();
    }
  });

  test("a lease heartbeat on a failing database warns instead of throwing", () => {
    const dir = tempHome();
    jest.useFakeTimers();
    const store = new Store(dir);
    const other = new Database(path.join(dir, "pan.db"));
    const warnings: string[] = [];
    const stderr = spyOn(process.stderr, "write").mockImplementation((chunk) => {
      warnings.push(String(chunk));
      return true;
    });
    try {
      store.claim("claude:heartbeat");
      other.exec("drop table leases");
      expect(() => jest.advanceTimersByTime(10_001)).not.toThrow();
      expect(warnings.join("")).toContain("lease heartbeat");
    } finally {
      stderr.mockRestore();
      jest.useRealTimers();
      other.close();
      store.close();
    }
  });

  test("Store skips unchanged putSeen and putWindow upserts while still clearing effort on model change", () => {
    const dir = tempHome();
    const store = new Store(dir);
    const observer = new Database(path.join(dir, "pan.db"));
    const dataVersion = () =>
      (observer.query("pragma data_version").get() as { data_version: number }).data_version;
    try {
      store.putWindow("gpt-5", 200_000);
      const v1 = dataVersion();
      store.putWindow("gpt-5", 200_000);
      expect(dataVersion()).toBe(v1);
      store.putWindow("gpt-5", 400_000);
      expect(dataVersion()).toBeGreaterThan(v1);
      expect(store.allWindows().get("gpt-5")).toBe(400_000);

      store.putSeen("codex:s1", {
        lastMessage: "hello",
        context: { usedTokens: 100, windowTokens: 200_000 },
        model: "gpt-5",
        effort: "high",
      });
      const v2 = dataVersion();
      // Identical values skip SQLite write.
      store.putSeen("codex:s1", {
        lastMessage: "hello",
        context: { usedTokens: 100, windowTokens: 200_000 },
        model: "gpt-5",
        effort: "high",
      });
      expect(dataVersion()).toBe(v2);
      // Empty / null fields keep prior values and also skip SQLite write.
      store.putSeen("codex:s1", { lastMessage: "", context: null });
      expect(dataVersion()).toBe(v2);

      // Model change clears effort to null and writes.
      store.putSeen("codex:s1", {
        lastMessage: "hello",
        context: { usedTokens: 100, windowTokens: 200_000 },
        model: "gpt-6",
        effort: null,
      });
      expect(dataVersion()).toBeGreaterThan(v2);
      expect(store.allSeen().get("codex:s1")).toMatchObject({
        lastMessage: "hello",
        model: "gpt-6",
        effort: null,
      });
    } finally {
      observer.close();
      store.close();
    }
  });
});

test("losing a lease stops only that provider and preserves the new owner's lease", async () => {
  const dir = tempHome();
  const { world, drivers } = fakeDrivers();
  jest.useFakeTimers();
  const core = new Pan({ config: testConfig(dir), drivers });
  const db = new Database(path.join(dir, "pan.db"));
  try {
    const { sessions } = await core.start({
      agents: [{ profile: "claude" }, { profile: "codex" }],
      cwd: "/work",
      text: "FAST hello",
    });
    const lost = sessions[0]!.id;
    const kept = sessions[1]!.id;
    db.query("update leases set pid = ? where id = ?").run(process.ppid, lost);
    jest.advanceTimersByTime(10_100);
    jest.useRealTimers();
    await until(() => !world.alive.has(lost), 1000);
    expect(world.alive.has(kept)).toBe(true);
    await expect(core.send({ ids: [lost], text: "another" })).rejects.toThrow(
      "open in another pan process",
    );
  } finally {
    jest.useRealTimers();
    db.close();
    await core.dispose();
  }
});

test("a missed heartbeat recovers but sustained renewal errors stop the provider at expiry", async () => {
  const dir = tempHome();
  const { world, drivers } = fakeDrivers();
  jest.useFakeTimers();
  const core = new Pan({ config: testConfig(dir), drivers });
  const db = new Database(path.join(dir, "pan.db"));
  const fail = "create trigger busy before update on leases begin select raise(abort, 'busy'); end";
  try {
    const { sessions } = await core.start({
      agents: [{ profile: "claude" }],
      cwd: "/work",
      text: "FAST hello",
    });
    const id = sessions[0]!.id;
    db.exec(fail);
    jest.advanceTimersByTime(10_000);
    db.exec("drop trigger busy");
    jest.advanceTimersByTime(10_000);
    db.exec(fail);
    jest.advanceTimersByTime(20_000);
    await core.send({ ids: [id], text: "FAST still here" });
    expect(world.opened).toHaveLength(1);
    jest.advanceTimersByTime(10_100);
    jest.useRealTimers();
    await until(() => !world.alive.has(id), 1000);
    expect((await core.detail(id)).session.attached).toBe(false);
  } finally {
    jest.useRealTimers();
    db.close();
    await core.dispose();
  }
});

test("a broken stderr stream still delivers the provider exit and its last diagnostic", async () => {
  const proc = Bun.spawn(["sh", "-c", "exit 7"], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const stderr = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("last diagnostic"));
    },
    pull(controller) {
      controller.error(new Error("broken stream"));
    },
  });
  Object.defineProperty(proc, "stderr", { value: stderr });
  const spawn = spyOn(Bun, "spawn").mockReturnValueOnce(proc);
  try {
    const exits: [number | null, string][] = [];
    spawnLines({
      argv: ["sh"],
      cwd: tmpdir(),
      onLine: () => {},
      onExit: (code, tail) => exits.push([code, tail]),
    });
    await until(() => exits.length > 0, 1000);
    expect(exits).toEqual([[7, "last diagnostic"]]);
  } finally {
    spawn.mockRestore();
  }
});

test("status and handoff discard output when a descendant holds git stdout past five seconds", async () => {
  const cmd = ["sh", "-c", "echo '# branch.head late'; sleep 7 & exit 0"];
  const status = Bun.spawn(cmd, { stdout: "pipe" });
  const snapshot = Bun.spawn(cmd, { stdout: "pipe" });
  const spawn = spyOn(Bun, "spawn").mockReturnValueOnce(status).mockReturnValueOnce(snapshot);
  try {
    const start = performance.now();
    const results = await Promise.all([pan.gitStatus(home), gitSnapshot(home)]);
    expect(performance.now() - start).toBeLessThan(6000);
    expect(results).toEqual([null, null]);
  } finally {
    spawn.mockRestore();
  }
}, 9000);

test("disposal drains opening sessions and closes their handles before disposing drivers", async () => {
  const { world, drivers } = fakeDrivers();
  const core = new Pan({ config: testConfig(tempHome()), drivers });
  const gate = pauseOpen(drivers.codex);
  const remaining: string[] = [];
  drivers.codex.dispose = async () => {
    remaining.push(...world.alive);
  };
  let token = "";
  const starting = core.start(
    { cwd: "/work", text: "late", agents: [{ profile: "codex" }] },
    (value) => {
      token = value;
    },
  );
  await gate.opening;
  const disposing = core.dispose();
  await Bun.sleep(0);
  gate.resume();
  const [result] = await Promise.all([starting, disposing]);
  expect(result.errors[0]).toContain("shutting down");
  expect(remaining).toEqual([]);
  expect(world.alive.size).toBe(0);
  expect(core.tokenInfo(token)).toBeNull();
  expect(world.sent).toEqual([]);
});

test("a late turn completion cannot cancel a resumed session's consult", async () => {
  const { world, drivers } = fakeDrivers();
  const core = new Pan({ config: testConfig(tempHome()), drivers });
  try {
    const start = await core.start({ cwd: "/work", text: "SLOW", agents: [{ profile: "agy" }] });
    const id = start.sessions[0]!.id;
    const old = world.sinks.get(id)!;
    await core.release(id);
    await core.send({ ids: [id], text: "PERMIT resumed" });
    const consult = core.consult({
      id,
      profiles: ["codex"],
      question: "SLOW review",
      context: false,
      withTurn: true,
      deliver: false,
    });
    await until(() => world.sent.some((m) => m.provider === "codex"));
    old({ type: "turn", phase: "ended", error: null });
    expect((await consult)[0]?.ok).toBe(true);
  } finally {
    await core.dispose();
  }
});

test("a rejected MCP header leaves the previous server configuration active", async () => {
  const core = new Pan({ config: testConfig(tempHome()), drivers: fakeDrivers().drivers });
  try {
    const before = await core.mcpServers({ docs: { type: "http", url: "https://docs.test" } });
    await expect(
      core.mcpServers({
        bad: { type: "http", url: "https://bad.test", headers: { bad: "a\nb" } },
      }),
    ).rejects.toThrow();
    expect(await core.mcpServers()).toEqual(before);
  } finally {
    await core.dispose();
  }
});

test("only natively saved asks leave session metadata after disposal", async () => {
  const dir = tempHome();
  const core = new Pan({ config: testConfig(dir), drivers: fakeDrivers().drivers });
  try {
    for (const profile of ["claude", "codex", "agy"]) {
      await core.ask({ profile, cwd: "/work", text: "FAST ephemeral" });
    }
    const saved = await core.ask({
      profile: "codex",
      cwd: "/work",
      text: "FAST saved",
      keep: true,
    });
    await core.keep(saved.id!);
  } finally {
    await core.dispose();
  }
  using db = new Database(path.join(dir, "pan.db"), { readonly: true });
  expect(db.query("select profile, ephemeral from sessions order by profile").all()).toEqual([
    { profile: "agy", ephemeral: 1 },
    { profile: "codex", ephemeral: 0 },
  ]);
});

test.each(["claude", "codex", "agy"])(
  "compact replies switch once and stay out of %s history after resume",
  async (profile) => {
    const other = await connect(endpoint);
    const hidden = /pan-bridge|24495|Stop applying/u;
    const start = "FAST check the parser output with a complete set of test cases";
    const request = "FAST review the parser output with a complete set of test cases";
    try {
      const {
        sessions: [session],
      } = await client.start({
        agents: [{ profile }],
        cwd: "/work",
        text: start,
        agentOutput: "compact",
      });
      const id = session!.id;
      const ids = [id];
      expect(world.sent.at(-1)?.text).toContain("ISO 24495-1:2023");
      await client.send({ ids, text: request, agentOutput: "compact" });
      expect(world.sent.at(-1)?.text).toBe(request);
      await other.send({ ids, text: request, agentOutput: "default" });
      expect(world.sent.at(-1)?.text).toContain("Stop applying");
      await client.send({ ids, text: request, agentOutput: "compact" });
      expect(world.sent.at(-1)?.text).toContain("ISO 24495-1:2023");
      expect(JSON.stringify(await client.detail(id))).not.toMatch(hidden);
      await client.release(id);
      expect(JSON.stringify(await client.detail(id))).not.toMatch(hidden);
      expect(await client.searchTranscripts({ query: "24495" })).toHaveLength(0);
      await other.send({ ids, text: request, agentOutput: "task-list" });
      expect(world.sent.at(-1)?.text).toContain("Stop applying");
      const { items } = await client.detail(id);
      const prompts = items.flatMap((i) => (i.kind === "user" ? [i.text] : []));
      expect(prompts).toEqual([start, request, request, request, request]);
      await client.handoff({ from: id, to: "claude", instruction: "continue" });
      expect(world.sent.at(-1)?.text).not.toMatch(hidden);
    } finally {
      other.close();
    }
  },
);

test("simultaneous direct sends apply transitions in provider delivery order", async () => {
  const { sessions } = await pan.start({
    agents: [{ profile: "claude" }],
    cwd: "/work",
    text: "FAST hello",
  });
  const ids = [sessions[0]!.id];
  await Promise.all([
    pan.send({ ids, text: "FAST first", agentOutput: "compact" }),
    pan.send({ ids, text: "FAST second", agentOutput: "default" }),
    pan.send({ ids, text: "FAST third", agentOutput: "compact" }),
  ]);
  const prompts = world.sent.slice(-3).map((s) => s.text);
  expect(prompts[0]).toContain("ISO 24495");
  expect(prompts[1]).toContain("Stop applying");
  expect(prompts[2]).toContain("ISO 24495");
});

test("quoted bridge examples and the text after them survive compact messages and resume", async () => {
  const text =
    "FAST explain this example from the transcript format\n\n<pan-bridge>\nexample\n</pan-bridge>\nKeep this ending";
  const { sessions } = await client.start({
    agents: [{ profile: "claude" }],
    cwd: "/work",
    text,
    agentOutput: "compact",
  });
  const id = sessions[0]!.id;
  expect((await client.detail(id)).items[0]).toMatchObject({ text });
  await client.release(id);
  expect((await client.detail(id)).items[0]).toMatchObject({ text });
});

test("Codex keeps the latest live plan on resume when native history only includes the prompt", async () => {
  const { sessions } = await client.start({
    agents: [{ profile: "codex" }],
    cwd: "/work",
    text: "FAST start work",
  });
  const id = sessions[0]!.id;
  const sink = world.sinks.get(id)!;
  const steps = [{ title: "Ship", status: "running" as const }];
  sink({ type: "plan", steps: [{ title: "Ship", status: "pending" }] });
  sink({ type: "plan", steps });
  await client.release(id);
  await client.send({ ids: [id], text: "FAST continue" });
  const { items } = await client.detail(id);
  expect(items[0]).toMatchObject({ text: "FAST start work", plan: steps });
  expect(items.filter((i) => i.kind === "user")).toHaveLength(2);
});

test("Pan startup sweeps dead leases, stale MCP config files, dead DB rows, and checkpoints WAL", async () => {
  const dir = tempHome();
  const liveRepo = path.join(dir, "live-repo");
  mkdirSync(liveRepo, { recursive: true });
  const mcpDir = path.join(dir, "mcp");
  mkdirSync(mcpDir, { recursive: true });
  const deadPid = 2 ** 22 + 7;
  const staleFile = path.join(mcpDir, `${deadPid}-dead-session-uuid.json`);
  const liveFile = path.join(mcpDir, `${process.pid}-live-session-uuid.json`);
  const otherFile = path.join(mcpDir, "keep.txt");
  await Bun.write(staleFile, "{}");
  await Bun.write(liveFile, "{}");
  await Bun.write(otherFile, "ok");

  const seed = new Store(dir);
  const oldAt = Date.now() - 48 * 60 * 60 * 1000;
  seed.claim("claude:dead-lease", deadPid);
  seed.claim("claude:live-lease", process.ppid);
  seed.putMeta({
    id: "claude:old-eph",
    cwd: dir,
    profile: "claude",
    groupId: null,
    parentId: null,
    ephemeral: true,
    createdAt: oldAt,
    permissions: "ask",
    orchestrator: false,
  });
  seed.putMeta({
    id: "claude:fresh-eph",
    cwd: dir,
    profile: "claude",
    groupId: null,
    parentId: null,
    ephemeral: true,
    createdAt: Date.now(),
    permissions: "ask",
    orchestrator: false,
  });
  seed.putMeta({
    id: "claude:normal",
    cwd: dir,
    profile: "claude",
    groupId: null,
    parentId: null,
    ephemeral: false,
    createdAt: oldAt,
    permissions: "ask",
    orchestrator: false,
  });
  seed.savePlan({ type: "plan", sessionId: "claude:old-eph", itemId: "p1", steps: [] });
  seed.savePlan({ type: "plan", sessionId: "codex:orphan-plan", itemId: "p2", steps: [] });
  seed.savePlan({ type: "plan", sessionId: "claude:normal", itemId: "p3", steps: [] });
  seed.putWorktree("claude:dead-wt", {
    repo: path.join(dir, "gone-repo"),
    path: path.join(dir, "gone-wt"),
    cwd: path.join(dir, "gone-wt"),
    branch: "pan/main/claude/01-01/00-00",
    base: "main",
    baseCommit: "abc",
  });
  seed.putWorktree("claude:normal", {
    repo: liveRepo,
    path: path.join(dir, "removed-wt"),
    cwd: path.join(dir, "removed-wt"),
    branch: "pan/main/claude/01-01/00-01",
    base: "main",
    baseCommit: "def",
  });
  seed.close();

  const booted = new Pan({ config: testConfig(dir), drivers: fakeDrivers().drivers });
  await booted.dispose();

  expect(existsSync(staleFile)).toBe(false);
  expect(existsSync(liveFile)).toBe(true);
  expect(existsSync(otherFile)).toBe(true);

  const db = new Database(path.join(dir, "pan.db"), { readonly: true });
  try {
    const leases = db
      .query<{ id: string }, []>("select id from leases")
      .all()
      .map((r) => r.id);
    expect(leases).toEqual(["claude:live-lease"]);
    const metas = db
      .query<{ id: string }, []>("select id from sessions order by id")
      .all()
      .map((r) => r.id);
    expect(metas).toEqual(["claude:fresh-eph", "claude:normal"]);
    const plans = db
      .query<{ id: string }, []>("select id from plans")
      .all()
      .map((r) => r.id);
    expect(plans).toEqual(["claude:normal"]);
    const wts = db
      .query<{ id: string }, []>("select id from worktrees")
      .all()
      .map((r) => r.id);
    expect(wts).toEqual(["claude:normal"]);
  } finally {
    db.close();
  }
  const wal = path.join(dir, "pan.db-wal");
  expect(!existsSync(wal) || Bun.file(wal).size === 0).toBe(true);
});
