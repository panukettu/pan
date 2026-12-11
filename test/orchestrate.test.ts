import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import path from "node:path";

import { Pan } from "../src/core/pan.ts";
import { mcpHttpHandler } from "../src/mcp/server.ts";
import { wire } from "../src/shared/wire.ts";
import type { Config, PanEvent } from "../src/types.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";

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

async function gitRepo() {
  const dir = path.join(tempHome(), "repo");
  mkdirSync(dir, { recursive: true });
  for (const args of [
    ["git", "init", "-b", "main"],
    ["git", "config", "user.email", "test@example.com"],
    ["git", "config", "user.name", "Test"],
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
    const session = await pan.orchestrate({ cwd: "/work", text: "FAST ship panchestrator" });
    expect(session.orchestrator).toBe(true);
    expect(session.name).toBe("FAST ship panchestrator");
    expect(session.profile).toBe("claude");
    expect(session.model).toBe("claude-opus-4-6");
    expect(session.effort).toBe("high");
    expect(world.sent[0]?.text).toContain("<orchestrator>");
    expect(world.sent[0]?.text).toContain("FAST ship panchestrator");

    await pan.release(session.id);
    const pan2 = new Pan({ config, drivers });
    await pan2.send({ ids: [session.id], text: "FAST continue" });
    const resumed = await pan2.detail(session.id);
    expect(resumed.session.orchestrator).toBe(true);
    expect(resumed.session.name).toBe("FAST ship panchestrator");
    await pan2.dispose();
    await pan.dispose();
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

    // Resume orchestrator, verify cascade interrupt stops waiting/running workers, then release cascades
    await pan.send({ ids: [orch.id], text: "SLOW back" });
    await pan.interrupt(orch.id);
    const w1Detail = await pan.detail(w1Id);
    expect(w1Detail.session.state).not.toBe("running");

    await pan.release(orch.id);
    expect(world.alive.has(orch.id)).toBe(false);
    expect(world.alive.has(w1Id)).toBe(false);
    await pan.dispose();
  });

  test("persisted policy survives restart, enforces resume/handoff limits, and rejects empty allowedProfiles", async () => {
    const { pan, drivers, config } = rig({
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
      }),
    });
    await pan2.send({ ids: [orch.id], text: "FAST resumed" });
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
});
