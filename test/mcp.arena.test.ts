import { expect, test } from "bun:test";

import { Pan } from "../src/core/pan.ts";
import { mcpHttpHandler } from "../src/mcp/server.ts";
import { wire } from "../src/shared/wire.ts";
import type { ArenaRun } from "../src/types.ts";
import { arenaRepo } from "./arena-fixture.ts";
import { fakeDrivers, tempHome, testConfig } from "./fake-driver.ts";

async function call(pan: Pan, token: string, name?: string, args: object = {}) {
  const request = new Request("http://localhost/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id: 1,
      method: name ? "tools/call" : "tools/list",
      params: { name, arguments: args },
    }),
  });
  const res = await mcpHttpHandler(pan)(request, token);
  const { result } = wire<{ result: { content: [{ text: string }]; tools: unknown } }>(
    await res.json(),
  );
  return String(name ? result.content[0].text : JSON.stringify(result.tools));
}

async function checkDiscovery(pan: Pan, token: string) {
  expect(await call(pan, token)).not.toContain("start_arena");
  await pan.settings({ "experimental.arena": true });
  const tools = await call(pan, token);
  for (const tool of ["start_arena", "read_arena", "pick_arena", "stop_arena"]) {
    expect(tools).toContain(tool);
  }
}

async function checkProfiles(pan: Pan, token: string) {
  const agent = { profile: "work", model: "fake-opus" };
  const start = { prompt: "FAST", agents: [agent, agent] };
  const refusal = await call(pan, token, "start_arena", {
    ...start,
    agents: [agent, { profile: "agy" }],
  });
  expect(refusal).toContain("allowedProfiles");
  expect(refusal).not.toMatch(/work|agy|claude:/);
  return start;
}

test("MCP arena respects discovery, slot reservations, profiles and permissions and never reports blind workers", async () => {
  const config = testConfig(tempHome());
  const { world, drivers } = fakeDrivers();
  const pan = new Pan({
    config,
    drivers,
    bridge: (token) => ({ url: "http://localhost", headers: { token }, instructions: "" }),
  });
  try {
    const cwd = await arenaRepo();
    await pan.orchestrate({
      cwd,
      text: "FAST",
      maxAgents: 2,
      allowedProfiles: ["work"],
      permissions: "auto",
    });
    const token = world.opened[0]!.bridge!.headers["token"]!;
    await checkDiscovery(pan, token);
    const start = await checkProfiles(pan, token);
    const raw = await call(pan, token, "start_arena", start);
    expect(raw).not.toMatch(/work|fake-|claude:/);
    const run: ArenaRun = JSON.parse(raw);
    expect(world.opened.slice(1).every((o) => o.permissions === "auto" && !o.bridge)).toBe(true);
    const limit = await call(pan, token, "start_sessions", start);
    expect(limit).toContain("maxAgents");
    expect(limit).not.toContain("claude:");
    const request = { arena_id: run.id };
    expect(await call(pan, token, "read_arena", request)).not.toMatch(/work|fake-|claude:/);
    await Bun.sleep(200);
    expect(world.sent).toHaveLength(3);
    expect(await call(pan, token, "pick_arena", { ...request, winner: "A" })).toContain(
      "fake-opus",
    );
  } finally {
    await pan.dispose();
  }
});

test("MCP callers can only list and operate on their own open and finished arenas", async () => {
  const { world, drivers } = fakeDrivers();
  const pan = new Pan({
    config: testConfig(tempHome()),
    drivers,
    bridge: (token) => ({ url: "http://localhost", headers: { token }, instructions: "" }),
  });
  try {
    await pan.settings({ "experimental.arena": true });
    const cwd = await arenaRepo();
    const agents = [{ profile: "claude" }, { profile: "codex" }];
    await pan.start({ cwd, agents, text: "FAST" });
    const [owner, other] = world.opened.map((o) => o.bridge!.headers["token"]!);
    const own: ArenaRun = JSON.parse(
      await call(pan, owner!, "start_arena", { agents, prompt: "FAST owned" }),
    );
    const user = await pan.arena({ action: "start", agents, cwd, prompt: "FAST private" });
    expect(await pan.arenas()).toHaveLength(2);
    expect(await call(pan, owner!, "read_arena")).toContain(own.id);
    expect(await call(pan, owner!, "read_arena")).not.toContain("private");
    expect(await call(pan, other!, "read_arena")).toBe("[]");
    for (const name of ["read_arena", "stop_arena", "pick_arena"]) {
      const missing = await call(pan, other!, name, { arena_id: "missing", winner: "B" });
      expect(await call(pan, other!, name, { arena_id: own.id, winner: "B" })).toBe(missing);
      expect(await call(pan, owner!, name, { arena_id: user.id, winner: "B" })).toBe(missing);
    }
    await pan.arena({ action: "pick", id: own.id, winner: "B" });
    expect(await call(pan, owner!, "read_arena", { arena_id: own.id })).toContain("FAST owned");
    expect(await call(pan, other!, "read_arena", { arena_id: own.id })).not.toContain("owned");
    await pan.arena({ action: "stop", id: user.id });
  } finally {
    await pan.dispose();
  }
});
