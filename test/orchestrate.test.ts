import { describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";

import { textItem } from "../src/core/items.ts";
import { Pan } from "../src/core/pan.ts";
import { mcpHttpHandler } from "../src/mcp/server.ts";
import { wire } from "../src/shared/wire.ts";
import type { Config, PanEvent } from "../src/types.ts";
import { fakeDrivers, pauseOpen, tempHome, testConfig } from "./fake-driver.ts";

interface McpReply {
  id: number | null;
  result?: { content?: { text: string }[]; isError?: boolean };
  error?: { code: number; message: string };
}

function rig(extra: Partial<Config> = {}) {
  const { world, drivers } = fakeDrivers();
  const home = tempHome();
  const config = testConfig(home, extra);
  const pan = new Pan({
    config,
    drivers,
    bridge: (token) => ({
      url: "http://127.0.0.1:7433/mcp",
      headers: { "x-pan-session": token },
      instructions: "use pan",
    }),
  });
  const handle = mcpHttpHandler(pan);
  return { world, drivers, home, config, pan, handle };
}

async function callTool(
  handle: ReturnType<typeof mcpHttpHandler>,
  token: string,
  name: string,
  args: Record<string, unknown>,
) {
  const request = new Request("http://127.0.0.1:7433/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const response = await handle(request, token);
  const reply = wire<McpReply>(await response.json());
  return {
    text: reply.result?.content?.[0]?.text ?? "",
    isError: Boolean(reply.result?.isError),
  };
}

function tokenOf(world: ReturnType<typeof fakeDrivers>["world"], index = -1) {
  return world.opened.at(index)?.bridge?.headers["x-pan-session"] ?? "";
}

async function startOne(pan: Pan, text: string, parentId?: string) {
  const { sessions } = await pan.start({
    agents: [{ profile: "claude" }],
    cwd: "/work",
    text,
    ...(parentId ? { parentId } : {}),
  });
  return sessions[0]?.id ?? "";
}

function updatesTo(world: ReturnType<typeof fakeDrivers>["world"], id: string) {
  return world.sent
    .filter(
      (m) => `${m.provider}:${m.nativeId}` === id && m.text.startsWith("[pan] worker update:"),
    )
    .map((m) => m.text);
}

async function gitRepo() {
  const dir = path.join(tempHome(), "repo");
  mkdirSync(dir, { recursive: true });
  for (const args of [
    ["git", "init", "-b", "main"],
    ["git", "config", "user.email", "test@example.com"],
    ["git", "config", "user.name", "Test"],
    ["git", "config", "commit.gpgsign", "false"],
  ]) {
    const proc = Bun.spawn(args, { cwd: dir, stdout: "ignore", stderr: "ignore" });
    await proc.exited;
  }
  await Bun.write(path.join(dir, "README.md"), "hello\n");
  for (const args of [
    ["git", "add", "README.md"],
    ["git", "commit", "-m", "init"],
  ]) {
    const proc = Bun.spawn(args, { cwd: dir, stdout: "ignore", stderr: "ignore" });
    await proc.exited;
  }
  return dir;
}

describe("panchestrator core and MCP", () => {
  test("orchestrate requires bridge, sets name and orchestrator flag, and keeps flag on resume", async () => {
    const noBridge = new Pan({
      config: testConfig(tempHome(), { bridge: false }),
      drivers: fakeDrivers().drivers,
    });
    await expect(noBridge.orchestrate({ cwd: "/work", text: "build feature" })).rejects.toThrow(
      /bridge/iu,
    );
    await noBridge.dispose();

    const { pan, world, drivers, config } = rig({
      panchestrator: {
        profile: "claude",
        model: "claude-opus-4-6",
        effort: "high",
        maxAgents: 2,
        allowedProfiles: ["codex", "agy"],
        worktree: "none",
      },
    });
    const session = await pan.orchestrate({
      cwd: "/work",
      text: "FAST ship panchestrator",
      images: ["design.png"],
      maxAgents: 1,
    });
    expect(session.orchestrator).toBe(true);
    expect(session.name).toBe("FAST ship panchestrator");
    expect(session.profile).toBe("claude");
    expect(session.model).toBe("claude-opus-4-6");
    expect(session.effort).toBe("high");
    const instructions = world.opened[0]?.systemPrompt;
    expect(instructions).toStartWith(`use pan\n\n${config.instructions.orchestrator}\n\n`);
    expect(instructions).toContain(
      "at most 1 live worker(s) at once; allowed profiles: codex, agy.",
    );
    expect(instructions).toEndWith(config.instructions.orchestratorShared);
    expect(instructions).toContain("end your turn");
    expect(instructions).not.toContain("FAST ship panchestrator");
    expect(world.sent[0]).toMatchObject({
      text: "FAST ship panchestrator",
      images: ["design.png"],
    });

    const liveDetail = await pan.detail(session.id);
    const liveUser = liveDetail.items.find((i) => i.kind === "user");
    expect(liveUser?.kind === "user" ? liveUser.text : "").toBe("FAST ship panchestrator");

    await pan.release(session.id);
    const detachedDetail = await pan.detail(session.id);
    const detachedUser = detachedDetail.items.find((i) => i.kind === "user");
    expect(detachedUser?.kind === "user" ? detachedUser.text : "").toBe("FAST ship panchestrator");

    const pan2 = new Pan({ config, drivers });
    await pan2.send({ ids: [session.id], text: "FAST continue" });
    const resumed = await pan2.detail(session.id);
    expect(resumed.session.orchestrator).toBe(true);
    expect(resumed.session.name).toBe("FAST ship panchestrator");
    const resumedUser = resumed.items.find((i) => i.kind === "user");
    expect(resumedUser?.kind === "user" ? resumedUser.text : "").toBe("FAST ship panchestrator");
    await pan2.dispose();
    await pan.dispose();
  });

  test("only the first user turn in older orchestrator history loses its wrapper", async () => {
    const { pan, world } = rig();
    try {
      const { id } = await pan.orchestrate({ cwd: "/work", text: "FAST ship" });
      await pan.release(id);
      const saved = world.saved.get(id)!;
      const old = "<orchestrator>\n\nOld instructions\n\n</orchestrator>\n\nFAST ship";
      saved.items[0] = textItem("user", old);
      saved.session.lastMessage = old;
      const detached = await pan.detail(id);
      expect(detached.items[0]).toMatchObject({ text: "FAST ship" });
      expect(detached.session.lastMessage).not.toContain("<orchestrator>");

      expect(await pan.searchTranscripts({ query: "Old instructions" })).toEqual([]);
      const hits = await pan.searchTranscripts({ query: "FAST ship" });
      expect(hits[0]?.excerpt).toBe("FAST ship");

      const example = "<orchestrator>\nexample\n</orchestrator>\nFAST explain this";
      await pan.send({ ids: [id], text: example });
      const resumed = await pan.detail(id);
      await pan.release(id);
      expect(await pan.searchTranscripts({ query: "example" })).toContainEqual(
        expect.objectContaining({ kind: "user", excerpt: expect.stringContaining("example") }),
      );
      for (const { items } of [resumed, await pan.detail(id)]) {
        expect(items.flatMap((i) => (i.kind === "user" ? [i.text] : []))).toEqual([
          "FAST ship",
          example,
        ]);
      }
    } finally {
      await pan.dispose();
    }
  });

  test("orchestrate does not inherit config model/effort when profile is overridden and cleans up on send failure", async () => {
    const { pan, world } = rig({
      panchestrator: {
        profile: "claude",
        model: "claude-opus-4-6",
        effort: "max",
        maxAgents: 2,
        worktree: "none",
      },
    });
    const session = await pan.orchestrate({
      cwd: "/work",
      profile: "codex",
      text: "FAST override profile",
    });
    expect(session.profile).toBe("codex");
    expect(session.model).toBeNull();
    expect(session.effort).toBeNull();

    await expect(pan.orchestrate({ cwd: "/work", text: "BADSEND fail first" })).rejects.toThrow(
      "send failed",
    );
    expect(world.alive.size).toBe(1);
    await pan.dispose();
  });

  test("enforces allowedProfiles (including 'all'), maxAgents (concurrent + grandchildren), and worktree isolation", async () => {
    const repo = await gitRepo();
    const { pan, world, handle } = rig({
      worktree: "none",
      panchestrator: {
        profile: "claude",
        maxAgents: 2,
        allowedProfiles: ["codex", "agy"],
        worktree: "worktree",
      },
    });
    const orch = await pan.orchestrate({ cwd: repo, text: "FAST coordinate" });
    const orchToken = tokenOf(world);
    expect(orch.cwd).toBe(repo);

    // Disallowed profile rejected (including via "all")
    const bad = await callTool(handle, orchToken, "start_sessions", {
      agents: [{ profile: "claude" }],
      prompt: "FAST nope",
    });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain("allowedProfiles");

    const badAll = await callTool(handle, orchToken, "start_sessions", {
      agents: [{ profile: "all" }],
      prompt: "FAST nope",
    });
    expect(badAll.isError).toBe(true);

    // Parallel start_sessions calls cannot race past maxAgents: 2
    const [r1, r2, r3] = await Promise.all([
      callTool(handle, orchToken, "start_sessions", {
        agents: [{ profile: "codex" }],
        prompt: "FAST w1",
      }),
      callTool(handle, orchToken, "start_sessions", {
        agents: [{ profile: "agy" }],
        prompt: "FAST w2",
      }),
      callTool(handle, orchToken, "start_sessions", {
        agents: [{ profile: "codex" }],
        prompt: "FAST w3",
      }),
    ]);
    const okCount = [r1, r2, r3].filter((r) => !r.isError).length;
    const errCount = [r1, r2, r3].filter((r) => r.isError).length;
    expect(okCount).toBe(2);
    expect(errCount).toBe(1);

    // Workers ran in isolated git worktrees, and start_sessions printed their cwd
    const workerLines = [r1, r2, r3].filter((r) => !r.isError).map((r) => r.text);
    for (const line of workerLines) {
      expect(line).toContain("worktrees");
    }

    // Grandchild cannot bypass maxAgents or allowedProfiles
    const workerToken = tokenOf(world);
    const grand = await callTool(handle, workerToken, "start_sessions", {
      agents: [{ profile: "codex" }],
      prompt: "FAST grandchild",
    });
    expect(grand.isError).toBe(true);
    expect(grand.text).toContain("maxAgents");

    // Releasing one worker frees a slot
    const workerId = /codex:[^\s)]+/u.exec(workerLines.join("\n"))?.[0] ?? "";
    expect(workerId).toBeTruthy();
    const rel = await callTool(handle, orchToken, "release_session", { session_id: workerId });
    expect(rel.isError).toBe(false);

    const w4 = await callTool(handle, orchToken, "start_sessions", {
      agents: [{ profile: "codex" }],
      prompt: "FAST w4",
    });
    expect(w4.isError).toBe(false);
    await pan.dispose();
  });

  test("wait_sessions handles all/any, waiting prompt + anti-spin, crash reply/error, and cancels on interrupt", async () => {
    const { pan, world, handle } = rig({
      panchestrator: { profile: "claude", maxAgents: 6, worktree: "none" },
    });
    const orch = await pan.orchestrate({ cwd: "/work", text: "SLOW boss" });
    const orchToken = tokenOf(world);

    const fast = await pan.start({
      agents: [{ profile: "codex" }],
      cwd: "/work",
      text: "FAST quick",
      parentId: orch.id,
    });
    const slow = await pan.start({
      agents: [{ profile: "agy" }],
      cwd: "/work",
      text: "SLOW later",
      parentId: orch.id,
    });
    const fastId = fast.sessions[0]?.id ?? "";
    const slowId = slow.sessions[0]?.id ?? "";

    // mode: "any" returns as soon as fast settles
    const anyRes = await pan.wait({ ids: [fastId, slowId], mode: "any", timeoutSec: 5 });
    expect(anyRes.timedOut).toBe(false);
    expect(anyRes.entries.find((e) => e.id === fastId)?.reply).toContain("codex heard: FAST quick");

    // Worker hitting permission prompt settles wait with prompt summary
    const perm = await pan.start({
      agents: [{ profile: "codex" }],
      cwd: "/work",
      text: "PERMIT_SLOW dangerous",
      parentId: orch.id,
    });
    const permId = perm.sessions[0]?.id ?? "";
    const waitingRes = await pan.wait({ ids: [permId], mode: "all", timeoutSec: 5 });
    expect(waitingRes.timedOut).toBe(false);
    expect(waitingRes.entries[0]?.state).toBe("waiting");
    expect(waitingRes.entries[0]?.prompt).toContain("Bash");

    // Anti-spin: calling wait again while ALREADY waiting does not settle on prompt_resolved;
    // it waits for the post-answer turn to finish.
    const secondWait = pan.wait({ ids: [permId], mode: "all", timeoutSec: 5 });
    await Bun.sleep(20);
    const pending = await pan.pending();
    const p = pending.find((x) => x.sessionId === permId);
    expect(p).toBeDefined();
    await pan.answer({ sessionId: permId, promptId: p?.id ?? "", optionId: "allow" });
    const afterAnswer = await secondWait;
    expect(afterAnswer.entries[0]?.state).toBe("idle");
    expect(afterAnswer.entries[0]?.reply).toContain("(allow)");

    // Self-wait rejected; explicit null optional args fall back to defaults
    const selfWait = await callTool(handle, orchToken, "wait_sessions", {
      session_ids: [orch.id],
      mode: null,
      timeout_sec: null,
    });
    expect(selfWait.isError).toBe(true);
    expect(selfWait.text).toContain("own session");

    // Aborting external signal (SSE disconnect) cancels in-flight Pan.wait immediately;
    // a serialized `{}` from remote RPC is ignored rather than throwing.
    const serialized = await pan.wait(
      { ids: [fastId], mode: "all", timeoutSec: 5 },
      {} as unknown as AbortSignal,
    );
    expect(serialized.timedOut).toBe(false);
    const ac = new AbortController();
    const slow2 = await pan.start({
      agents: [{ profile: "codex" }],
      cwd: "/work",
      text: "SLOW abort me",
      parentId: orch.id,
    });
    const waitAborted = pan.wait(
      { ids: [slow2.sessions[0]?.id ?? ""], mode: "all", timeoutSec: 30 },
      ac.signal,
    );
    await Bun.sleep(10);
    ac.abort(new Error("MCP stream disconnected"));
    await expect(waitAborted).rejects.toThrow("MCP stream disconnected");

    // Worker crash preserves error
    const crash = await pan.start({
      agents: [{ profile: "codex" }],
      cwd: "/work",
      text: "CRASH boom",
      parentId: orch.id,
    });
    const crashId = crash.sessions[0]?.id ?? "";
    const crashRes = await pan.wait({ ids: [crashId], mode: "all", timeoutSec: 5 });
    expect(crashRes.entries[0]?.error).toContain("crashed");

    // Interrupting orchestrator immediately cancels its in-flight wait_sessions (no deadlock)
    const stuck = await pan.start({
      agents: [{ profile: "codex" }],
      cwd: "/work",
      text: "SLOW still working",
      parentId: orch.id,
    });
    const stuckId = stuck.sessions[0]?.id ?? "";
    const blocking = callTool(handle, orchToken, "wait_sessions", {
      session_ids: [stuckId],
      mode: "all",
      timeout_sec: 30,
    });
    await Bun.sleep(10);
    await pan.interrupt(orch.id);
    const cancelled = await blocking;
    expect(cancelled.isError).toBe(true);
    await pan.dispose();
  });

  test("cascade interrupt/release, terminal() does not kill workers, and MCP tools forbid self", async () => {
    const { pan, world, handle } = rig({
      panchestrator: { profile: "claude", maxAgents: 4, worktree: "none" },
    });
    const orch = await pan.orchestrate({ cwd: "/work", text: "SLOW orch" });
    const orchToken = tokenOf(world);
    const w1 = await pan.start({
      agents: [{ profile: "codex" }],
      cwd: "/work",
      text: "PERMIT hold",
      parentId: orch.id,
    });
    const w1Id = w1.sessions[0]?.id ?? "";
    await Bun.sleep(20);

    // Self-targeting rejected by MCP interrupt_session / release_session
    expect(
      (await callTool(handle, orchToken, "interrupt_session", { session_id: orch.id })).isError,
    ).toBe(true);
    expect(
      (await callTool(handle, orchToken, "release_session", { session_id: orch.id })).isError,
    ).toBe(true);

    // terminal() on orchestrator releases only orchestrator, NOT workers
    await pan.terminal(orch.id);
    expect(world.alive.has(orch.id)).toBe(false);
    expect(world.alive.has(w1Id)).toBe(true);

    // Resume orchestrator: default interrupt leaves workers running/waiting; cascade: true stops them
    await pan.send({ ids: [orch.id], text: "SLOW back" });
    await pan.interrupt(orch.id);
    expect((await pan.detail(w1Id)).session.state).toBe("waiting");
    expect(world.alive.has(w1Id)).toBe(true);

    await pan.send({ ids: [orch.id], text: "SLOW back again" });
    await pan.interrupt(orch.id, { cascade: true });
    const w1Detail = await pan.detail(w1Id);
    expect(w1Detail.session.state).not.toBe("running");

    await pan.release(orch.id);
    expect(world.alive.has(orch.id)).toBe(false);
    expect(world.alive.has(w1Id)).toBe(false);
    await pan.dispose();
  });

  test("persisted policy survives restart, enforces resume/handoff limits, and rejects empty allowedProfiles", async () => {
    const { pan, drivers, config, world } = rig({
      panchestrator: {
        profile: "claude",
        maxAgents: 4,
        allowedProfiles: ["all"],
        worktree: "none",
      },
    });
    await expect(
      pan.orchestrate({ cwd: "/work", allowedProfiles: [], text: "FAST empty" }),
    ).rejects.toThrow("at least one profile");

    const orch = await pan.orchestrate({
      cwd: "/work",
      maxAgents: 1,
      allowedProfiles: ["codex"],
      text: "FAST persisted",
    });
    await pan.release(orch.id);

    // Fresh Pan instance reloads persisted policy from SQLite (maxAgents: 1, allowedProfiles: ["codex"])
    const pan2 = new Pan({
      config,
      drivers,
      bridge: (token) => ({
        url: "http://127.0.0.1:7433/mcp",
        headers: { "x-pan-session": token },
        instructions: "",
      }),
    });
    await pan2.send({ ids: [orch.id], text: "FAST resumed" });
    const instructions = world.opened.at(-1)?.systemPrompt;
    expect(instructions).toStartWith(config.instructions.orchestrator);
    expect(instructions).toContain("at most 1 live worker(s) at once; allowed profiles: codex.");
    expect(instructions).toEndWith(config.instructions.orchestratorShared);
    expect(world.sent.at(-1)?.text).toBe("FAST resumed");
    const w1 = await pan2.start({
      agents: [{ profile: "codex" }],
      cwd: "/work",
      text: "FAST w1",
      parentId: orch.id,
    });
    const w1Id = w1.sessions[0]?.id ?? "";

    // handoff from worker cannot exceed persisted maxAgents: 1 or allowedProfiles
    await expect(
      pan2.handoff({ from: w1Id, to: "codex", instruction: "FAST over limit" }),
    ).rejects.toThrow("maxAgents");
    await expect(
      pan2.handoff({ from: w1Id, to: "agy", instruction: "FAST disallowed" }),
    ).rejects.toThrow("allowedProfiles");

    // Releasing w1 and starting w2 then resuming w1 cannot bypass maxAgents: 1
    await pan2.release(w1Id);
    await pan2.start({
      agents: [{ profile: "codex" }],
      cwd: "/work",
      text: "FAST w2",
      parentId: orch.id,
    });
    await expect(pan2.send({ ids: [w1Id], text: "FAST resume bypass" })).rejects.toThrow(
      "maxAgents",
    );
    await pan2.dispose();
    await pan.dispose();
  });

  test("live working status updates during a turn and clears when idle", async () => {
    const { pan } = rig();
    const statuses: string[] = [];
    pan.subscribe((event: PanEvent) => {
      if (event.type === "session") {
        statuses.push(`${event.session.state}:${event.session.status}`);
      }
    });
    const started = await pan.start({
      agents: [{ profile: "codex" }],
      cwd: "/work",
      text: "PERMIT work",
    });
    const id = started.sessions[0]?.id ?? "";
    await Bun.sleep(25);
    const waiting = await pan.detail(id);
    expect(waiting.session.state).toBe("waiting");
    expect(waiting.session.status).toContain("Bash");

    const prompt = waiting.prompts[0];
    await pan.answer({ sessionId: id, promptId: prompt?.id ?? "", optionId: "allow" });
    await pan.wait({ ids: [id], mode: "all", timeoutSec: 5 });
    const done = await pan.detail(id);
    expect(done.session.state).toBe("idle");
    expect(done.session.status).toBe("");
    expect(statuses.some((s) => s.startsWith("running:"))).toBe(true);
    await pan.dispose();
  });

  test("a worker update ends with one release hint once a worker can be released", async () => {
    const { pan, world } = rig();
    const parent = await startOne(pan, "FAST parent");
    const update = async (texts: string[]) => {
      const known = updatesTo(world, parent).length;
      await Promise.all(texts.map(async (text) => startOne(pan, text, parent)));
      await Bun.sleep(150);
      expect(updatesTo(world, parent)).toHaveLength(known + 1);
      return updatesTo(world, parent).at(-1)?.split("release_session").length;
    };
    expect(await update(["FAST one", "FAST two"])).toBe(2);
    expect(updatesTo(world, parent)[0]).toMatch(/\n\n\[pan\] Release sessions .*$/u);
    expect(await update(["CRASH"])).toBe(1);
    expect(await update(["PERMIT"])).toBe(1);

    await pan.send({ ids: [parent], text: "PERMIT hold" });
    await Bun.sleep(20);
    const [prompt] = (await pan.pending()).filter((p) => p.sessionId === parent);
    const gone = await startOne(pan, "FAST gone", parent);
    await Bun.sleep(100);
    world.sinks.get(gone)!({ type: "exit", error: null });
    const known = updatesTo(world, parent).length;
    await pan.answer({ sessionId: parent, promptId: prompt!.id, optionId: "allow" });
    await Bun.sleep(150);
    expect(updatesTo(world, parent)).toHaveLength(known + 1);
    expect(updatesTo(world, parent).at(-1)).toContain("(claude, closed)");
    expect(updatesTo(world, parent).at(-1)?.split("release_session").length).toBe(1);
  });

  test("a released session is archived with its idle descendants, and back in the list once resumed", async () => {
    const { pan } = rig({ panchestrator: { profile: "claude", maxAgents: 6, worktree: "none" } });
    const archived = async () => {
      const list = await pan.sessions({ archived: true });
      return list.map((s) => s.id).toSorted();
    };
    const parent = await startOne(pan, "FAST parent");
    const worker = await startOne(pan, "FAST worker", parent);
    const nested = await startOne(pan, "FAST nested", worker);
    await pan.release(worker);
    expect(await archived()).toEqual([worker]);
    await pan.release(nested);
    expect(await archived()).toEqual([worker, nested].toSorted());

    await pan.send({ ids: [worker], text: "FAST more", callerId: parent });
    expect(await archived()).toEqual([nested]);
    await Promise.all([pan.release(worker), pan.send({ ids: [worker], text: "FAST again" })]);
    expect(await archived()).toEqual([nested]);

    const boss = await pan.orchestrate({ cwd: "/work", text: "FAST boss" });
    const helper = await startOne(pan, "FAST helper", boss.id);
    await pan.release(boss.id);
    expect(await archived()).toEqual([nested, boss.id, helper].toSorted());
  });

  test("pushes worker updates on settle (batched when orchestrator is busy, suppressed when waited on)", async () => {
    const { pan, world, handle } = rig({
      panchestrator: { profile: "claude", maxAgents: 6, worktree: "none" },
    });
    const orch = await pan.orchestrate({ cwd: "/work", text: "FAST boss" });
    const orchToken = tokenOf(world);
    const orchSent = () =>
      world.sent.filter(
        (m) => `${m.provider}:${m.nativeId}` === orch.id && m.text.startsWith("[pan]"),
      );

    // Idle orchestrator gets woken when a worker finishes without wait_sessions, with its whole final reply
    const task = `FAST VERBATIM task one\n\n${"- a finding\n".repeat(400)}`;
    const w1 = await callTool(handle, orchToken, "start_sessions", {
      agents: [{ profile: "codex" }],
      prompt: task,
    });
    expect(w1.isError).toBe(false);
    await Bun.sleep(100);
    expect(orchSent()).toHaveLength(1);
    expect(orchSent()[0]?.text).toContain(`codex heard: ${task.trim()}`);
    expect(orchSent()[0]?.text).not.toContain("truncated");

    // Busy orchestrator batches multiple worker updates and receives them once its turn ends
    await pan.send({ ids: [orch.id], text: "SLOW thinking" });
    const w2 = await pan.start({
      agents: [{ profile: "codex" }],
      cwd: "/work",
      text: "FAST batch A",
      parentId: orch.id,
    });
    const w3 = await pan.start({
      agents: [{ profile: "agy" }],
      cwd: "/work",
      text: "PERMIT batch B",
      parentId: orch.id,
    });
    await Bun.sleep(100);
    // Still mid-turn (SLOW_MS = 300): no update pushed yet
    expect(orchSent()).toHaveLength(1);
    await Bun.sleep(320);
    // Orchestrator settled -> single batched update with both workers
    expect(orchSent()).toHaveLength(2);
    expect(orchSent()[1]?.text).toContain(w2.sessions[0]?.id ?? "");
    expect(orchSent()[1]?.text).toContain("batch A");
    expect(orchSent()[1]?.text).toContain(w3.sessions[0]?.id ?? "");
    expect(orchSent()[1]?.text).toContain("waiting on user prompt: Bash");

    // Worker actively waited on via wait_sessions does NOT emit a duplicate push notification
    const w4 = await pan.start({
      agents: [{ profile: "codex" }],
      cwd: "/work",
      text: "SLOW waited",
      parentId: orch.id,
    });
    const w4Id = w4.sessions[0]?.id ?? "";
    const waited = await callTool(handle, orchToken, "wait_sessions", {
      session_ids: [w4Id],
      mode: "all",
      timeout_sec: 5,
    });
    expect(waited.isError).toBe(false);
    await Bun.sleep(100);
    expect(orchSent()).toHaveLength(2);

    // Crashing worker sends a single deduplicated update (not separate turn + exit updates)
    const w5 = await pan.start({
      agents: [{ profile: "codex" }],
      cwd: "/work",
      text: "CRASH boom",
      parentId: orch.id,
    });
    await Bun.sleep(120);
    expect(orchSent()).toHaveLength(3);
    expect(orchSent()[2]?.text).toContain(w5.sessions[0]?.id ?? "");
    expect(orchSent()[2]?.text).toContain("crashed");

    // Releasing a worker does not push an update
    await pan.release(w2.sessions[0]?.id ?? "");
    await Bun.sleep(100);
    expect(orchSent()).toHaveLength(3);
    await pan.dispose();
  });

  test("an ordinary parent is sent the result of work it asked a sub-agent for, not of work the user asked for", async () => {
    const { pan, world, handle } = rig();
    const parent = await startOne(pan, "FAST parent");
    const token = tokenOf(world);
    await callTool(handle, token, "start_sessions", {
      agents: [{ profile: "codex" }],
      prompt: "FAST first job",
    });
    await Bun.sleep(100);
    expect(updatesTo(world, parent)).toHaveLength(1);
    expect(updatesTo(world, parent)[0]).toContain("codex heard: FAST first job");

    const child = (await pan.sessions({})).find((s) => s.parentId === parent)?.id ?? "";
    await pan.send({ ids: [child], text: "FAST from the user" });
    await pan.runCommand({ id: child, name: "review", args: "FAST" });
    await Bun.sleep(100);
    expect(updatesTo(world, parent)).toHaveLength(1);

    // A user message joining the turn the parent asked for leaves the result owed
    await pan.send({ ids: [parent], text: "SLOW busy parent" });
    await callTool(handle, token, "send_to_sessions", { session_ids: [child], text: "SLOW job" });
    await pan.send({ ids: [child], text: "FAST user joins" });
    await Bun.sleep(100);
    expect(updatesTo(world, parent)).toHaveLength(1);
    await Bun.sleep(400);
    expect(updatesTo(world, parent)).toHaveLength(2);
    expect(updatesTo(world, parent)[1]).toContain(child);

    // Releasing the sub-agent within the batch window drops its queued update
    await callTool(handle, token, "send_to_sessions", { session_ids: [child], text: "FAST drop" });
    await pan.release(child);
    await Bun.sleep(100);
    expect(updatesTo(world, parent)).toHaveLength(2);

    await callTool(handle, token, "send_to_sessions", { session_ids: [child], text: "FAST back" });
    await Bun.sleep(100);
    expect(updatesTo(world, parent)).toHaveLength(3);
    await pan.dispose();
  });

  test("a sub-agent woken by its own sub-agent still reports its final answer to its parent", async () => {
    const { pan, world } = rig();
    const top = await startOne(pan, "FAST top");
    const middle = await startOne(pan, "FAST middle", top);
    await Bun.sleep(100);
    const leaf = await startOne(pan, "FAST leaf", middle);
    await Bun.sleep(200);
    expect(updatesTo(world, middle)).toHaveLength(1);
    expect(updatesTo(world, middle)[0]).toContain(leaf);
    expect(updatesTo(world, top)).toHaveLength(2);
    expect(updatesTo(world, top)[1]).toContain("claude heard: [pan] worker update:");
    await pan.dispose();
  });

  test("a user message or failed send to a sub-agent awaiting its own sub-agent keeps its answer owed", async () => {
    const { pan, world } = rig();
    const top = await startOne(pan, "FAST top");
    const middle = await startOne(pan, "FAST middle", top);
    const leaf = await startOne(pan, "SLOW leaf", middle);
    await Bun.sleep(100);
    expect(updatesTo(world, top)).toHaveLength(1);
    await expect(pan.send({ ids: [middle], text: "BADSEND" })).rejects.toThrow("send failed");
    await pan.send({ ids: [middle], text: "FAST user asks" });
    await Bun.sleep(800);
    expect(updatesTo(world, middle)[0]).toContain(leaf);
    expect(updatesTo(world, top).at(-1)).toContain("claude heard: [pan] worker update:");
    await pan.dispose();
  });

  test("a user message sent while a nested result is queued keeps the answer owed", async () => {
    const { pan, world } = rig();
    const top = await startOne(pan, "FAST top");
    const middle = await startOne(pan, "FAST middle", top);
    await Bun.sleep(100);
    await startOne(pan, "FAST leaf", middle);
    await pan.send({ ids: [middle], text: "FAST user asks" });
    await Bun.sleep(300);
    expect(updatesTo(world, middle)).toHaveLength(1);
    expect(updatesTo(world, top).at(-1)).toContain("claude heard: [pan] worker update:");
    await pan.dispose();
  });

  test("a prompt answered before its update is sent does not wake the parent", async () => {
    const { pan, world } = rig();
    const parent = await startOne(pan, "FAST parent");
    const child = await startOne(pan, "PERMIT_SLOW", parent);
    while ((await pan.pending()).length === 0) {
      await Bun.sleep(2);
    }
    await Bun.sleep(20);
    await pan.answer({ sessionId: child, promptId: "p1", optionId: "allow" });
    await Bun.sleep(200);
    expect(updatesTo(world, parent)).toHaveLength(1);
    expect(updatesTo(world, parent)[0]).toContain("PERMIT_SLOW (allow)");
    await pan.dispose();
  });

  test("a sub-agent's process exiting while idle does not repeat its result", async () => {
    const { pan, world } = rig();
    const parent = await startOne(pan, "FAST parent");
    const child = await startOne(pan, "FAST child", parent);
    await Bun.sleep(100);
    world.sinks.get(child)?.({ type: "exit", error: null });
    await Bun.sleep(100);
    expect(updatesTo(world, parent)).toHaveLength(1);
    await pan.dispose();
  });

  test("an update queued before the sub-agent was sent more work says it is running again", async () => {
    const { pan, world, handle } = rig();
    const parent = await startOne(pan, "FAST parent");
    const token = tokenOf(world);
    await pan.send({ ids: [parent], text: "SLOW busy parent" });
    const child = await startOne(pan, "FAST first", parent);
    await Bun.sleep(150);
    await callTool(handle, token, "send_to_sessions", { session_ids: [child], text: "SLOW next" });
    await Bun.sleep(220);
    expect(updatesTo(world, parent)).toHaveLength(1);
    expect(updatesTo(world, parent)[0]).toContain("claude heard: FAST first");
    expect(updatesTo(world, parent)[0]).toContain(`## ${child} (claude, running)`);
    await Bun.sleep(250);
    expect(updatesTo(world, parent)[1]).toContain(`## ${child} (claude, idle)`);
    await pan.dispose();
  });

  test("a panchestrator's worker is sent its own sub-agent's result alongside the panchestrator", async () => {
    const { pan, world } = rig({
      panchestrator: { profile: "claude", maxAgents: 4, worktree: "none" },
    });
    const orch = await pan.orchestrate({ cwd: "/work", text: "FAST boss" });
    const worker = await startOne(pan, "FAST worker", orch.id);
    await Bun.sleep(100);
    const leaf = await startOne(pan, "FAST leaf", worker);
    await Bun.sleep(100);
    expect(updatesTo(world, worker).join("\n")).toContain(leaf);
    expect(updatesTo(world, orch.id).join("\n")).toContain(leaf);
    await pan.dispose();
  });

  test("send() unblocks an in-flight wait_sessions immediately with current worker status", async () => {
    const { pan, world, handle } = rig({
      panchestrator: { profile: "claude", maxAgents: 4, worktree: "none" },
    });
    const orch = await pan.orchestrate({ cwd: "/work", text: "FAST boss" });
    const orchToken = tokenOf(world);
    const worker = await pan.start({
      agents: [{ profile: "codex" }],
      cwd: "/work",
      text: "SLOW long job",
      parentId: orch.id,
    });
    const workerId = worker.sessions[0]?.id ?? "";

    const startedAt = Date.now();
    const waiting = callTool(handle, orchToken, "wait_sessions", {
      session_ids: [workerId],
      mode: "all",
      timeout_sec: 30,
    });
    await Bun.sleep(20);
    await pan.send({ ids: [orch.id], text: "SLOW user interrupts wait" });
    const res = await waiting;
    expect(Date.now() - startedAt).toBeLessThan(250);
    expect(res.isError).toBe(false);
    expect(res.text).toContain(workerId);
    expect(res.text).toContain("interrupted by incoming message");
    await pan.dispose();
  });

  test("start_sessions supports read_only and worktree: none, and release cleans clean orchestrator worktrees", async () => {
    const repo = await gitRepo();
    const { pan, world, handle, config } = rig({
      worktree: "none",
      worktreeCleanup: { release: false, archive: false },
      panchestrator: { profile: "claude", maxAgents: 4, worktree: "worktree" },
    });
    config.instructions.worker = "Report verification results.";
    await pan.orchestrate({ cwd: repo, text: "FAST boss" });
    const orchToken = tokenOf(world);
    expect(world.opened[0]?.systemPrompt).toEndWith(config.instructions.orchestratorWorktree);

    // read_only: true defaults worktree to "none" and opens driver readOnly
    const ro = await callTool(handle, orchToken, "start_sessions", {
      agents: [{ profile: "codex" }],
      prompt: "FAST review",
      read_only: true,
    });
    expect(ro.isError).toBe(false);
    expect(ro.text).toContain(`(${repo})`);
    expect(world.opened.at(-1)?.readOnly).toBe(true);
    expect(world.opened.at(-1)?.systemPrompt).toBe(config.instructions.worker);

    // worktree: "none" runs directly in cwd without readOnly
    const direct = await callTool(handle, orchToken, "start_sessions", {
      agents: [{ profile: "agy" }],
      prompt: "FAST inspect",
      worktree: "none",
    });
    expect(direct.isError).toBe(false);
    expect(direct.text).toContain(`(${repo})`);
    expect(world.opened.at(-1)?.readOnly).toBe(false);
    expect(world.opened.at(-1)?.systemPrompt).toBe(`use pan\n\n${config.instructions.worker}`);

    // Invalid worktree mode is rejected
    const badWt = await callTool(handle, orchToken, "start_sessions", {
      agents: [{ profile: "codex" }],
      prompt: "FAST bad",
      worktree: "bogus",
    });
    expect(badWt.isError).toBe(true);

    // Default worker gets a worktree; releasing a clean orchestrator worker removes it even with worktreeCleanup.release off
    const wt = await callTool(handle, orchToken, "start_sessions", {
      agents: [{ profile: "codex" }],
      prompt: "FAST wt worker",
    });
    expect(wt.isError).toBe(false);
    const wtPath = /\(([^)]+)\)/u.exec(wt.text)?.[1] ?? "";
    const wtId = /codex:[^\s)]+/u.exec(wt.text)?.[0] ?? "";
    expect(wtPath).not.toBe(repo);
    expect(wtPath).toContain("worktrees");
    expect(existsSync(wtPath)).toBe(true);

    // maxAgents error shows worker states so caller knows which are idle
    const wt2 = await callTool(handle, orchToken, "start_sessions", {
      agents: [{ profile: "agy" }],
      prompt: "FAST fill",
    });
    expect(wt2.isError).toBe(false);
    const over = await callTool(handle, orchToken, "start_sessions", {
      agents: [{ profile: "codex" }],
      prompt: "FAST over",
    });
    expect(over.isError).toBe(true);
    expect(over.text).toContain("(idle)");

    // Release clean worker -> worktree directory removed despite worktreeCleanup.release off
    const rel = await callTool(handle, orchToken, "release_session", { session_id: wtId });
    expect(rel.isError).toBe(false);
    expect(existsSync(wtPath)).toBe(false);
    await pan.dispose();
  });

  test("read_only persists across resume and omits MCP bridge; terminal keeps worktree; failed start cleans worktree", async () => {
    const repo = await gitRepo();
    const { pan, world, handle } = rig({
      worktree: "none",
      worktreeCleanup: { release: false, archive: false },
      panchestrator: { profile: "claude", maxAgents: 4, worktree: "worktree" },
    });
    const orch = await pan.orchestrate({ cwd: repo, text: "FAST boss" });
    const orchToken = tokenOf(world);

    // read_only worker gets no MCP bridge and stays readOnly across release + resume
    const ro = await pan.start({
      agents: [{ profile: "codex" }],
      cwd: repo,
      text: "FAST audit",
      parentId: orch.id,
      readOnly: true,
    });
    const roId = ro.sessions[0]?.id ?? "";
    expect(world.opened.at(-1)?.readOnly).toBe(true);
    expect(world.opened.at(-1)?.bridge).toBeNull();
    await pan.release(roId);
    await expect(pan.configure({ id: roId, permissions: "full" })).rejects.toThrow(/read-only/iu);
    await pan.send({ ids: [roId], text: "FAST followup" });
    expect(world.opened.at(-1)?.readOnly).toBe(true);
    expect(world.opened.at(-1)?.bridge).toBeNull();
    expect(world.opened.at(-1)?.systemPrompt).toBe(pan.config.instructions.worker);
    await pan.release(roId);

    // Kept /ask resumes writable
    const asked = await pan.ask({ cwd: repo, text: "FAST quick answer", keep: true });
    expect(asked.id).toBeTruthy();
    await pan.keep(asked.id!);
    expect(world.opened.at(-1)).toMatchObject({ readOnly: false, permissions: "full" });
    await pan.send({ ids: [asked.id!], text: "FAST continue kept ask" });
    expect(world.opened.at(-1)).toMatchObject({
      readOnly: false,
      permissions: pan.config.permissions,
    });
    await pan.release(asked.id!);

    // terminal() on a clean orchestrator worker keeps its worktree for the native CLI
    const wt = await pan.start({
      agents: [{ profile: "codex" }],
      cwd: repo,
      text: "FAST takeover",
      parentId: orch.id,
    });
    const wtSession = wt.sessions[0]!;
    const cmd = await pan.terminal(wtSession.id);
    expect(cmd.cwd).toBe(wtSession.cwd);
    expect(existsSync(wtSession.cwd)).toBe(true);

    // Same-minute worker after clean release gets a distinct branch/path (no collision on resume)
    await pan.send({ ids: [wtSession.id], text: "FAST back" });
    await pan.release(wtSession.id);
    expect(existsSync(wtSession.cwd)).toBe(false);
    const second = await pan.start({
      agents: [{ profile: "codex" }],
      cwd: repo,
      text: "FAST second",
      parentId: orch.id,
    });
    expect(second.sessions[0]?.cwd).not.toBe(wtSession.cwd);
    await pan.release(second.sessions[0]?.id ?? "");

    // Failed firstTurn (BADSEND) cleans up its worktree instead of leaking it
    const bad = await pan.start({
      agents: [{ profile: "codex" }],
      cwd: repo,
      text: "BADSEND fail start",
      parentId: orch.id,
    });
    expect(bad.errors).toHaveLength(1);
    const leaked = world.opened.at(-1)?.cwd ?? "";
    expect(leaked).toContain("worktrees");
    expect(existsSync(leaked)).toBe(false);

    // interrupt_session supports cascade: true
    const w = await pan.start({
      agents: [{ profile: "codex" }],
      cwd: repo,
      text: "PERMIT hold",
      parentId: orch.id,
    });
    const wId = w.sessions[0]?.id ?? "";
    await Bun.sleep(20);
    const res = await callTool(handle, orchToken, "interrupt_session", {
      session_id: wId,
      cascade: true,
    });
    expect(res.isError).toBe(false);
    await pan.dispose();
  });

  test("notifier delivers after orchestrator interrupt/steer, clears on worker release, and failed send does not wake wait", async () => {
    const { pan, world, handle } = rig({
      panchestrator: { profile: "claude", maxAgents: 4, worktree: "none" },
    });
    const orch = await pan.orchestrate({ cwd: "/work", text: "SLOW initial" });
    const orchToken = tokenOf(world);
    const orchNotices = () =>
      world.sent.filter(
        (m) => `${m.provider}:${m.nativeId}` === orch.id && m.text.startsWith("[pan]"),
      );

    // Mid-turn steer + non-cascading interrupt leaves orchestrator in error state; worker update still delivers
    await pan.send({ ids: [orch.id], text: "SLOW mid-turn steer" });
    await pan.interrupt(orch.id);
    expect((await pan.detail(orch.id)).session.state).toBe("error");
    const w1 = await pan.start({
      agents: [{ profile: "codex" }],
      cwd: "/work",
      text: "FAST after interrupt",
      parentId: orch.id,
    });
    await Bun.sleep(100);
    expect(orchNotices()).toHaveLength(1);
    expect(orchNotices()[0]?.text).toContain(w1.sessions[0]?.id ?? "");

    // Releasing a worker within the batch window drops its queued update; terminal() does too
    const w2 = await pan.start({
      agents: [{ profile: "codex" }],
      cwd: "/work",
      text: "FAST drop me",
      parentId: orch.id,
    });
    await pan.release(w2.sessions[0]?.id ?? "");
    const w2b = await pan.start({
      agents: [{ profile: "codex" }],
      cwd: "/work",
      text: "FAST takeover drop",
      parentId: orch.id,
    });
    await pan.terminal(w2b.sessions[0]?.id ?? "");
    await Bun.sleep(100);
    expect(orchNotices()).toHaveLength(1);

    // Invalid wait timeout does not discard queued updates; failed send does not wake active wait
    await pan.send({ ids: [orch.id], text: "SLOW busy" });
    const w3 = await pan.start({
      agents: [{ profile: "codex" }],
      cwd: "/work",
      text: "FAST keep queued",
      parentId: orch.id,
    });
    const badWait = await callTool(handle, orchToken, "wait_sessions", {
      session_ids: [w3.sessions[0]?.id ?? ""],
      timeout_sec: -1,
    });
    expect(badWait.isError).toBe(true);
    await Bun.sleep(360);
    expect(orchNotices()).toHaveLength(2);

    const w4 = await pan.start({
      agents: [{ profile: "codex" }],
      cwd: "/work",
      text: "SLOW waiting target",
      parentId: orch.id,
    });
    const waiting = callTool(handle, orchToken, "wait_sessions", {
      session_ids: [w4.sessions[0]?.id ?? ""],
      timeout_sec: 5,
    });
    await Bun.sleep(20);
    await expect(pan.send({ ids: [orch.id], text: "BADSEND nope" })).rejects.toThrow("send failed");
    const res = await waiting;
    expect(res.text).not.toContain("interrupted by incoming message");
    expect(res.text).toContain("codex heard: SLOW waiting target");
    await pan.dispose();
  });

  test("worker updates, wait_sessions (live and detached), and ask keep only assistant text after the last tool call", async () => {
    const { pan, world, handle } = rig({
      panchestrator: { profile: "claude", maxAgents: 4, worktree: "none" },
    });
    const orch = await pan.orchestrate({ cwd: "/work", text: "FAST boss" });
    const orchToken = tokenOf(world);
    const orchNotices = () =>
      world.sent.filter(
        (m) => `${m.provider}:${m.nativeId}` === orch.id && m.text.startsWith("[pan]"),
      );

    const w1 = await callTool(handle, orchToken, "start_sessions", {
      agents: [{ profile: "codex" }],
      prompt: "FAST STEPS check repo",
    });
    expect(w1.isError).toBe(false);
    await Bun.sleep(100);
    expect(orchNotices()).toHaveLength(1);
    const pushed = orchNotices()[0]?.text ?? "";
    expect(pushed).toContain("codex heard: FAST STEPS check repo\n\npart two");
    expect(pushed).not.toContain("checking files...");
    expect(pushed).not.toContain("running tests...");

    const w2 = await pan.start({
      agents: [{ profile: "codex" }],
      cwd: "/work",
      text: "FAST STEPS wait check",
      parentId: orch.id,
    });
    const w2Id = w2.sessions[0]?.id ?? "";
    const liveWait = await pan.wait({ ids: [w2Id], mode: "all", timeoutSec: 5 });
    expect(liveWait.entries[0]?.reply).toBe("codex heard: FAST STEPS wait check\n\npart two");

    await pan.release(w2Id);
    const detachedWait = await pan.wait({ ids: [w2Id], mode: "all", timeoutSec: 5 });
    expect(detachedWait.entries[0]?.reply).toBe("codex heard: FAST STEPS wait check\n\npart two");

    const asked = await pan.ask({ cwd: "/work", text: "FAST STEPS quick ask" });
    expect(asked.ok).toBe(true);
    expect(asked.text).toContain("codex heard: FAST STEPS quick ask");
    expect(asked.text).toEndWith("\n\npart two");
    expect(asked.text).not.toContain("checking files...");
    expect(asked.text).not.toContain("running tests...");
    await pan.dispose();
  });

  test("failed worker-update send logs to stderr, keeps the batch queued, and retries on next orchestrator settle", async () => {
    const { pan, world } = rig({
      panchestrator: { profile: "claude", maxAgents: 4, worktree: "none" },
    });
    const orch = await pan.orchestrate({ cwd: "/work", text: "FAST boss" });
    const orchNotices = () =>
      world.sent.filter(
        (m) => `${m.provider}:${m.nativeId}` === orch.id && m.text.startsWith("[pan]"),
      );

    const stderrLines: string[] = [];
    const stderrSpy = spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderrLines.push(String(chunk));
      return true;
    });
    try {
      world.failNextSend.add(orch.id);
      const w1 = await pan.start({
        agents: [{ profile: "codex" }],
        cwd: "/work",
        text: "FAST retry me",
        parentId: orch.id,
      });
      const w1Id = w1.sessions[0]?.id ?? "";
      await Bun.sleep(120);
      expect(orchNotices()).toHaveLength(0);
      expect(stderrLines.join("")).toContain(orch.id);
      expect(stderrLines.join("")).toContain("send failed");

      // Does not spin-retry while idle; retries once the orchestrator next settles
      await Bun.sleep(100);
      expect(orchNotices()).toHaveLength(0);
      await pan.send({ ids: [orch.id], text: "FAST next turn" });
      await Bun.sleep(100);
      expect(orchNotices()).toHaveLength(1);
      expect(orchNotices()[0]?.text).toContain(w1Id);
      expect(orchNotices()[0]?.text).toContain("codex heard: FAST retry me");
    } finally {
      stderrSpy.mockRestore();
      await pan.dispose();
    }
  });

  test("handoff from an orchestrator promotes target to an independent root orchestrator and transfers workers and queued updates", async () => {
    const { pan, world, handle } = rig({
      panchestrator: {
        profile: "agy",
        maxAgents: 4,
        allowedProfiles: ["codex", "claude"],
        worktree: "none",
      },
    });
    const orch1 = await pan.orchestrate({ cwd: "/work", text: "SLOW ship release", maxAgents: 2 });
    const wDetached = await pan.start({
      agents: [{ profile: "codex" }],
      cwd: "/work",
      text: "FAST detached worker",
      parentId: orch1.id,
    });
    const wDetachedId = wDetached.sessions[0]?.id ?? "";
    await pan.release(wDetachedId);

    const wLive = await pan.start({
      agents: [{ profile: "codex" }],
      cwd: "/work",
      text: "SLOW still running",
      parentId: orch1.id,
    });
    const wLiveId = wLive.sessions[0]?.id ?? "";

    // wQueued finishes while orch1 is still mid-turn (SLOW_MS = 300), so its update queues in WorkerNotifier
    const wQueued = await pan.start({
      agents: [{ profile: "claude" }],
      cwd: "/work",
      text: "FAST queued update",
      parentId: orch1.id,
    });
    const wQueuedId = wQueued.sessions[0]?.id ?? "";
    await Bun.sleep(20);

    // Handoff from orch1 succeeds even while maxAgents (2) is full, and targets a profile outside allowedProfiles ("agy") or inside ("claude")
    const orch2 = await pan.handoff({
      from: orch1.id,
      to: "claude",
      instruction: "FAST continue coordinating",
    });
    const orch2Token = tokenOf(world);
    expect(orch2.orchestrator).toBe(true);
    expect(orch2.parentId).toBeNull();
    expect(orch2.name).toBe(orch1.name);

    const orch2Prompt =
      world.sent.find((m) => `${m.provider}:${m.nativeId}` === orch2.id)?.text ?? "";
    const instructions = world.opened.at(-1)?.systemPrompt;
    expect(instructions).toBe(world.opened[0]?.systemPrompt);
    expect(instructions).toContain(
      "at most 2 live worker(s) at once; allowed profiles: codex, claude.",
    );
    expect(orch2Prompt).not.toContain("<orchestrator>");
    expect(orch2Prompt).not.toContain(pan.config.instructions.orchestrator);
    expect(orch2Prompt).toEndWith("Your task now: FAST continue coordinating");
    expect(orch2Prompt).toContain("<previous_conversation>");
    expect(orch2Prompt).toContain(wLiveId);
    expect(orch2Prompt).toContain(wQueuedId);

    // Live and detached workers reparented to orch2
    expect((await pan.detail(wLiveId)).session.parentId).toBe(orch2.id);
    expect((await pan.detail(wQueuedId)).session.parentId).toBe(orch2.id);
    expect((await pan.detail(wDetachedId)).session.parentId).toBe(orch2.id);

    // Policy (maxAgents: 2, allowedProfiles) enforced on orch2 including transferred live workers
    const over = await callTool(handle, orch2Token, "start_sessions", {
      agents: [{ profile: "codex" }],
      prompt: "FAST over limit",
    });
    expect(over.isError).toBe(true);
    expect(over.text).toContain("maxAgents");

    // Queued update for wQueued and subsequent completion of wLive route to orch2, not orch1
    await Bun.sleep(360);
    const noticesFor = (id: string) =>
      world.sent.filter((m) => `${m.provider}:${m.nativeId}` === id && m.text.startsWith("[pan]"));
    expect(noticesFor(orch1.id)).toHaveLength(0);
    const orch2Text = noticesFor(orch2.id)
      .map((m) => m.text)
      .join("\n");
    expect(orch2Text).toContain(wQueuedId);
    expect(orch2Text).toContain(wLiveId);

    // Releasing orch1 does not touch orch2 or transferred workers; releasing orch2 cascades to them
    await pan.release(orch1.id);
    expect(world.alive.has(orch1.id)).toBe(false);
    expect(world.alive.has(orch2.id)).toBe(true);
    expect(world.alive.has(wLiveId)).toBe(true);
    expect(world.alive.has(wQueuedId)).toBe(true);

    // Disallowed profile rejected on orch2 after freeing a slot
    await pan.release(wQueuedId);
    const badProfile = await callTool(handle, orch2Token, "start_sessions", {
      agents: [{ profile: "agy" }],
      prompt: "FAST disallowed",
    });
    expect(badProfile.isError).toBe(true);
    expect(badProfile.text).toContain("allowedProfiles");

    await pan.release(orch2.id);
    expect(world.alive.has(orch2.id)).toBe(false);
    expect(world.alive.has(wLiveId)).toBe(false);

    // Failed send on orchestrator handoff cleans up without transferring workers
    const orch3 = await pan.orchestrate({ cwd: "/work", text: "FAST keep workers" });
    const keepW = await pan.start({
      agents: [{ profile: "codex" }],
      cwd: "/work",
      text: "FAST stay",
      parentId: orch3.id,
    });
    const keepWId = keepW.sessions[0]?.id ?? "";
    await expect(
      pan.handoff({ from: orch3.id, to: "claude", instruction: "BADSEND fail" }),
    ).rejects.toThrow("send failed");
    expect((await pan.detail(keepWId)).session.parentId).toBe(orch3.id);
    expect(world.alive.size).toBe(2);
    await pan.dispose();
  });
});

test("a worker handoff opening during an orchestrator transfer follows its new parent", async () => {
  const { pan, drivers } = rig();
  try {
    const parent = await pan.orchestrate({ cwd: "/work", text: "FAST coordinate" });
    const worker = await startOne(pan, "FAST work", parent.id);
    const open = drivers.codex.open;
    let replacement = "";
    drivers.codex.open = async (opts, sink) => {
      const next = await pan.handoff({ from: parent.id, to: "agy", instruction: "FAST lead" });
      replacement = next.id;
      return open(opts, sink);
    };
    const next = await pan.handoff({ from: worker, to: "codex", instruction: "FAST continue" });
    expect(next.parentId).toBe(replacement);
    await pan.release(next.id);
    expect((await pan.detail(next.id)).session.parentId).toBe(replacement);
  } finally {
    await pan.dispose();
  }
});

test("a failed handoff of a released worker cleans its restored worktree", async () => {
  const { pan } = rig();
  try {
    const cwd = await gitRepo();
    const parent = await pan.orchestrate({ cwd, text: "FAST coordinate" });
    const { sessions } = await pan.start({
      agents: [{ profile: "claude" }],
      cwd,
      parentId: parent.id,
      text: "FAST work",
      worktree: "worktree",
    });
    const worker = sessions[0]!;
    expect(worker.cwd).not.toBe(cwd);
    await pan.release(worker.id);
    await expect(
      pan.handoff({ from: worker.id, to: "codex", instruction: "BADSEND" }),
    ).rejects.toThrow("send failed");
    expect(existsSync(worker.cwd)).toBe(false);
  } finally {
    await pan.dispose();
  }
});

test("releasing an orchestrator stops a worker still opening before its first prompt", async () => {
  const { pan, drivers, world } = rig();
  const gate = pauseOpen(drivers.codex);
  try {
    const root = await pan.orchestrate({ cwd: "/work", text: "FAST root" });
    const starting = pan.start({
      agents: [{ profile: "codex" }],
      cwd: "/work",
      text: "late worker",
      worktree: "none",
      parentId: root.id,
    });
    await gate.opening;
    const token = tokenOf(world);
    await pan.release(root.id);
    gate.resume();
    const result = await starting;
    expect(result.sessions).toEqual([]);
    expect(result.errors[0]).toContain("releas");
    expect(world.sent.some((m) => m.text === "late worker")).toBe(false);
    expect(world.alive.size).toBe(0);
    expect(pan.tokenInfo(token)).toBeNull();
  } finally {
    gate.resume();
    await pan.dispose();
  }
});

for (const delivery of ["queue", "steer"] as const) {
  test(`${delivery} wakes wait_sessions on enqueue while the orchestrator keeps its turn`, async () => {
    const { pan, world, handle } = rig({
      panchestrator: { profile: "claude", maxAgents: 4, worktree: "none" },
    });
    try {
      const root = await pan.orchestrate({ cwd: "/work", text: "PERMIT boss" });
      const token = tokenOf(world);
      const worker = await startOne(pan, "SLOW job", root.id);
      const waiting = callTool(handle, token, "wait_sessions", {
        session_ids: [worker],
        timeout_sec: 2,
      });
      await Bun.sleep(20);
      await pan.send({ ids: [root.id], text: "next", delivery });
      const result = await waiting;
      expect(result.text).toContain("interrupted by incoming message");
      expect(result.text).toContain("running");
      const detail = await pan.detail(root.id);
      expect(detail.prompts).toHaveLength(1);
      expect(detail.followups?.messages.map((m) => m.text)).toEqual(["next"]);
      expect(world.sent.map((m) => m.text)).toEqual(["PERMIT boss", "SLOW job"]);
    } finally {
      await pan.dispose();
    }
  });
}

test("cascade interrupts a worker still configuring its first prompt", async () => {
  const { pan, drivers, world } = rig();
  const { open } = drivers.codex;
  let resume!: () => void;
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  let configured!: () => void;
  const configuring = new Promise<void>((resolve) => {
    configured = resolve;
  });
  drivers.codex.open = async (options, sink) => {
    const handle = await open(options, sink);
    handle.configure = async () => {
      configured();
      await gate;
    };
    return handle;
  };
  try {
    const root = await pan.orchestrate({ cwd: "/work", text: "FAST root" });
    const starting = pan.start({
      agents: [{ profile: "codex", model: "worker-model" }],
      cwd: "/work",
      text: "initial worker",
      worktree: "none",
      parentId: root.id,
    });
    await configuring;
    await pan.interrupt(root.id, { cascade: true });
    resume();
    const result = await starting;
    expect(result.sessions).toEqual([]);
    expect(result.errors.join(" ")).toContain("interrupt");
    expect(world.sent.map((m) => m.text)).toEqual(["FAST root"]);
  } finally {
    resume();
    await pan.dispose();
  }
});

test("orchestrator handoff with workers='same-profile' migrates matching live workers, swaps allowedProfiles, preserves worktrees, and rolls back on failure", async () => {
  const { pan, world, handle } = rig({
    panchestrator: {
      profile: "claude",
      maxAgents: 3,
      allowedProfiles: ["claude", "codex"],
      worktree: "none",
    },
  });
  try {
    const cwd = await gitRepo();
    const orch1 = await pan.orchestrate({ cwd, text: "SLOW ship release" });

    // Finished worker released earlier: must NOT be migrated
    const done = await pan.start({
      agents: [{ profile: "claude" }],
      cwd,
      text: "FAST finished earlier",
      parentId: orch1.id,
      worktree: "none",
    });
    const doneId = done.sessions[0]!.id;
    await pan.release(doneId);

    // Live claude worker in a git worktree with an uncommitted file
    const wt = await pan.start({
      agents: [{ profile: "claude" }],
      cwd,
      text: "FAST build terrain",
      parentId: orch1.id,
      worktree: "worktree",
    });
    const wtWorker = wt.sessions[0]!;
    const dirtyFile = path.join(wtWorker.cwd, "wip.txt");
    await Bun.write(dirtyFile, "uncommitted terrain work");

    // Second live claude worker whose reply queues while orch1 is mid-turn (stale update must not leak to orch2)
    const w2 = await pan.start({
      agents: [{ profile: "claude" }],
      cwd,
      text: "FAST build sky",
      parentId: orch1.id,
      worktree: "none",
    });
    const w2Id = w2.sessions[0]!.id;

    // Live codex worker: different profile, stays untouched and reparented
    const kept = await pan.start({
      agents: [{ profile: "codex" }],
      cwd,
      text: "SLOW parity check",
      parentId: orch1.id,
      worktree: "none",
    });
    const keptId = kept.sessions[0]!.id;
    await Bun.sleep(20);

    // Failed send rolls back cleanly without releasing old workers or mutating their parentId
    await expect(
      pan.handoff({
        from: orch1.id,
        to: "agy",
        instruction: "BADSEND fail transfer",
        workers: "same-profile",
      }),
    ).rejects.toThrow("send failed");
    expect(world.alive.has(wtWorker.id)).toBe(true);
    expect(world.alive.has(w2Id)).toBe(true);
    expect(world.alive.has(keptId)).toBe(true);
    expect((await pan.detail(wtWorker.id)).session.parentId).toBe(orch1.id);
    expect(existsSync(dirtyFile)).toBe(true);

    // Full transfer: claude -> agy with workers: "same-profile" (3/3 slots full!)
    const orch2 = await pan.handoff({
      from: orch1.id,
      to: "agy",
      instruction: "FAST continue on agy",
      workers: "same-profile",
    });
    const orch2OpenIndex = world.opened.findLastIndex((o) =>
      o.systemPrompt?.includes("allowed profiles: agy, codex."),
    );
    expect(orch2OpenIndex).toBeGreaterThan(-1);
    const orch2Token = tokenOf(world, orch2OpenIndex);

    // Old claude workers were released and stay under orch1; kept codex worker stays live under orch2
    expect(world.alive.has(wtWorker.id)).toBe(false);
    expect(world.alive.has(w2Id)).toBe(false);
    expect(world.alive.has(keptId)).toBe(true);
    expect((await pan.detail(wtWorker.id)).session.parentId).toBe(orch1.id);
    expect((await pan.detail(w2Id)).session.parentId).toBe(orch1.id);
    expect((await pan.detail(keptId)).session.parentId).toBe(orch2.id);

    // Two new agy workers created under orch2 (not the finished worker)
    const children = (await pan.sessions()).filter((s) => s.parentId === orch2.id && s.attached);
    const migrated = children.filter((s) => s.profile === "agy");
    expect(migrated).toHaveLength(2);
    const migratedWt = migrated.find((s) => s.cwd === wtWorker.cwd);
    expect(migratedWt).toBeDefined();
    expect(existsSync(dirtyFile)).toBe(true);
    expect(await Bun.file(dirtyFile).text()).toBe("uncommitted terrain work");

    // Orchestrator prompt names kept codex worker and old->new mappings for migrated workers
    const orch2Prompt =
      world.sent.find((m) => `${m.provider}:${m.nativeId}` === orch2.id)?.text ?? "";
    expect(orch2Prompt).toContain(keptId);
    for (const w of migrated) {
      expect(orch2Prompt).toContain(w.id);
    }
    expect(orch2Prompt).toContain(`replaced ${wtWorker.id}`);
    expect(orch2Prompt).toContain(`replaced ${w2Id}`);
    expect(orch2Prompt).not.toContain(doneId);

    // Migrated workers deliver updates to orch2; stale queued update from old w2 does NOT
    await Bun.sleep(360);
    const orch2Notices = world.sent
      .filter((m) => `${m.provider}:${m.nativeId}` === orch2.id && m.text.startsWith("[pan]"))
      .map((m) => m.text)
      .join("\n");
    for (const w of migrated) {
      expect(orch2Notices).toContain(w.id);
    }
    expect(orch2Notices).toContain(keptId);
    expect(orch2Notices).not.toContain(w2Id);

    // Swapped policy allows agy and refuses old claude profile once a slot frees
    await pan.release(migrated[0]!.id);
    const disallowed = await callTool(handle, orch2Token, "start_sessions", {
      agents: [{ profile: "claude" }],
      prompt: "FAST blocked",
    });
    expect(disallowed.isError).toBe(true);
    expect(disallowed.text).toContain("allowedProfiles");

    const allowed = await callTool(handle, orch2Token, "start_sessions", {
      agents: [{ profile: "agy" }],
      prompt: "FAST ok",
    });
    expect(allowed.isError).toBe(false);
  } finally {
    await pan.dispose();
  }
});

test("orchestrator handoff with workers='all' migrates live workers across all profiles", async () => {
  const { pan, world } = rig({
    panchestrator: {
      profile: "claude",
      maxAgents: 3,
      allowedProfiles: ["claude", "codex"],
      worktree: "none",
    },
  });
  try {
    const orch1 = await pan.orchestrate({ cwd: "/work", text: "FAST coordinate" });
    const wClaude = (
      await pan.start({
        agents: [{ profile: "claude" }],
        cwd: "/work",
        text: "FAST claude task",
        parentId: orch1.id,
      })
    ).sessions[0]!;
    const wCodex = (
      await pan.start({
        agents: [{ profile: "codex" }],
        cwd: "/work",
        text: "FAST codex task",
        parentId: orch1.id,
      })
    ).sessions[0]!;
    await Bun.sleep(20);

    const orch2 = await pan.handoff({
      from: orch1.id,
      to: "agy",
      instruction: "FAST move everyone",
      workers: "all",
    });

    expect(world.alive.has(wClaude.id)).toBe(false);
    expect(world.alive.has(wCodex.id)).toBe(false);
    const active = (await pan.sessions()).filter((s) => s.parentId === orch2.id && s.attached);
    expect(active).toHaveLength(2);
    expect(active.every((s) => s.profile === "agy")).toBe(true);
  } finally {
    await pan.dispose();
  }
});

test("failed orchestrator handoff settles pending migrated-worker sends and clears rollback metadata", async () => {
  const { pan, drivers, world } = rig({
    panchestrator: {
      profile: "claude",
      maxAgents: 3,
      allowedProfiles: ["claude", "codex"],
      worktree: "none",
    },
  });
  try {
    const orch1 = await pan.orchestrate({ cwd: "/work", text: "FAST root" });
    await pan.rename({ id: orch1.id, name: "ship-it" });
    const w1 = (
      await pan.start({
        agents: [{ profile: "claude" }],
        cwd: "/work",
        text: "FAST w1",
        parentId: orch1.id,
      })
    ).sessions[0]!;
    await pan.rename({ id: w1.id, name: "worker-one" });
    await Bun.sleep(80);

    const { open } = drivers.codex;
    const opened: string[] = [];
    let pendingSend: Promise<PromiseSettledResult<void>[]> | undefined;
    drivers.codex.open = async (opts, sink) => {
      const handle = await open(opts, sink);
      const id = `codex:${handle.nativeId}`;
      opened.push(id);
      world.saved.set(id, {
        session: {
          nativeId: handle.nativeId,
          cwd: opts.cwd,
          title: id,
          lastMessage: "",
          updatedAt: Date.now(),
          model: null,
          effort: null,
          context: null,
          busyElsewhere: false,
        },
        items: [],
      });
      if (opened.length === 2) {
        pendingSend = Promise.allSettled([pan.send({ ids: [id], text: "FAST raced" })]);
      }
      return handle;
    };

    await expect(
      pan.handoff({
        from: orch1.id,
        to: "codex",
        instruction: "BADSEND abort",
        workers: "same-profile",
      }),
    ).rejects.toThrow("send failed");
    expect(pendingSend).toBeDefined();
    expect((await pendingSend!)[0]).toMatchObject({
      status: "rejected",
      reason: { message: expect.stringContaining("session migration cancelled") },
    });

    const all = await pan.sessions();
    expect(all.filter((s) => s.name === "ship-it").map((s) => s.id)).toEqual([orch1.id]);
    expect(all.filter((s) => s.name === "worker-one").map((s) => s.id)).toEqual([w1.id]);
    expect(all.filter((s) => s.orchestrator).map((s) => s.id)).toEqual([orch1.id]);
  } finally {
    await pan.dispose();
  }
});

test("orchestrator handoff pauses old-root updates during open and gates multi-worker sends until started", async () => {
  const { pan, drivers, world } = rig({
    panchestrator: {
      profile: "claude",
      maxAgents: 4,
      allowedProfiles: ["claude", "codex"],
      worktree: "none",
    },
  });
  try {
    const orch1 = await pan.orchestrate({ cwd: "/work", text: "FAST root" });
    await pan.start({
      agents: [{ profile: "claude" }],
      cwd: "/work",
      text: "SLOW worker-one",
      parentId: orch1.id,
    });
    await pan.start({
      agents: [{ profile: "claude" }],
      cwd: "/work",
      text: "SLOW worker-two",
      parentId: orch1.id,
    });

    const { open } = drivers.codex;
    let codexCount = 0;
    let firstWorkerId = "";
    let earlySend: Promise<void> | undefined;
    drivers.codex.open = async (opts, sink) => {
      codexCount += 1;
      if (codexCount === 1) {
        // Hold new orchestrator open past SLOW_MS + NOTIFY_BATCH_MS so workers finish during open()
        await Bun.sleep(420);
      }
      if (codexCount === 3) {
        // Send to worker 1 while worker 2 is still opening
        earlySend = pan.send({ ids: [firstWorkerId], text: "FAST follow-up" });
        await Bun.sleep(40);
      }
      const handle = await open(opts, sink);
      if (codexCount === 2) {
        firstWorkerId = `codex:${handle.nativeId}`;
      }
      return handle;
    };

    const orch2 = await pan.handoff({
      from: orch1.id,
      to: "codex",
      instruction: "FAST take over",
      workers: "same-profile",
    });
    await earlySend;
    await Bun.sleep(100);

    const oldRootMsgs = world.sent
      .filter((m) => `${m.provider}:${m.nativeId}` === orch1.id)
      .map((m) => m.text);
    expect(oldRootMsgs.some((t) => t.includes("[pan] worker update:"))).toBe(false);

    const worker1Msgs = world.sent
      .filter((m) => `${m.provider}:${m.nativeId}` === firstWorkerId)
      .map((m) => m.text);
    expect(worker1Msgs[0]).toContain("handed off");
    expect(worker1Msgs[1]).toBe("FAST follow-up");

    const active = (await pan.sessions()).filter((s) => s.parentId === orch2.id && s.attached);
    expect(active).toHaveLength(2);
  } finally {
    await pan.dispose();
  }
});

test("orchestrator handoff skips workers that exit during async migration prep", async () => {
  const { pan, drivers, world } = rig({
    panchestrator: {
      profile: "claude",
      maxAgents: 3,
      allowedProfiles: ["claude", "codex"],
      worktree: "none",
    },
  });
  try {
    const orch1 = await pan.orchestrate({ cwd: "/work", text: "FAST root" });
    const w1 = (
      await pan.start({
        agents: [{ profile: "claude" }],
        cwd: "/work",
        text: "FAST w1",
        parentId: orch1.id,
      })
    ).sessions[0]!;
    await Bun.sleep(60);

    const { open } = drivers.codex;
    let codexCount = 0;
    drivers.codex.open = async (opts, sink) => {
      codexCount += 1;
      if (codexCount === 2) {
        // Release old worker while its replacement is opening
        await pan.release(w1.id);
      }
      return open(opts, sink);
    };

    const orch2 = await pan.handoff({
      from: orch1.id,
      to: "codex",
      instruction: "FAST continue",
      workers: "same-profile",
    });
    await Bun.sleep(80);

    const orch2Prompt = world.sent.find((m) => `${m.provider}:${m.nativeId}` === orch2.id)?.text;
    expect(orch2Prompt).not.toContain("<active_workers>");
    const children = (await pan.sessions()).filter((s) => s.parentId === orch2.id && s.attached);
    expect(children).toHaveLength(0);
  } finally {
    await pan.dispose();
  }
});

test("configure updates an orchestrator's allowedProfiles mid-session, persists across resume, and rejects non-orchestrators", async () => {
  const { pan, handle, world, config, drivers } = rig({
    panchestrator: {
      profile: "claude",
      maxAgents: 3,
      allowedProfiles: ["claude"],
      worktree: "none",
    },
  });
  const events: PanEvent[] = [];
  pan.subscribe((e) => events.push(e));
  try {
    const orch = await pan.orchestrate({ cwd: "/work", text: "FAST root" });
    expect(orch.allowedProfiles).toEqual(["claude"]);
    const token = tokenOf(world);

    const blocked = await callTool(handle, token, "start_sessions", {
      agents: [{ profile: "codex" }],
      text: "FAST try",
    });
    expect(blocked.isError).toBe(true);
    expect(blocked.text).toContain("not in allowedProfiles");

    await pan.configure({ id: orch.id, allowedProfiles: ["claude", "codex"] });
    expect((await pan.detail(orch.id)).session.allowedProfiles).toEqual(["claude", "codex"]);
    expect(
      events.some(
        (e) =>
          e.type === "session" &&
          e.session.id === orch.id &&
          JSON.stringify(e.session.allowedProfiles) === JSON.stringify(["claude", "codex"]),
      ),
    ).toBe(true);

    const allowed = await callTool(handle, token, "start_sessions", {
      agents: [{ profile: "codex" }],
      text: "FAST now works",
    });
    expect(allowed.isError).toBe(false);

    // Rejects unknown profiles and non-orchestrators.
    await expect(pan.configure({ id: orch.id, allowedProfiles: ["nope"] })).rejects.toThrow(
      "unknown allowedProfiles",
    );
    const plain = await startOne(pan, "FAST plain");
    await expect(pan.configure({ id: plain, allowedProfiles: ["codex"] })).rejects.toThrow(
      "not an orchestrator",
    );

    // Works on a detached orchestrator too and expands "all".
    await pan.release(orch.id);
    await pan.configure({ id: orch.id, allowedProfiles: ["all"] });
    expect((await pan.detail(orch.id)).session.allowedProfiles).toEqual(["claude", "codex", "agy"]);

    const pan2 = new Pan({ config, drivers });
    try {
      expect((await pan2.detail(orch.id)).session.allowedProfiles).toEqual([
        "claude",
        "codex",
        "agy",
      ]);
    } finally {
      await pan2.dispose();
    }
  } finally {
    await pan.dispose();
  }
});
