/**
 * Drives the real `claude`, `codex` and `agy` CLIs with tiny prompts. Spends a little quota, so it only runs with
 * PAN_LIVE=1:  PAN_LIVE=1 bun test test/live.e2e.test.ts
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { loadConfig } from "../src/core/config.ts";
import { Pan } from "../src/core/pan.ts";
import type { PanEvent } from "../src/types.ts";

const live = process.env["PAN_LIVE"] === "1";
const work = mkdtempSync(path.join(tmpdir(), "pan-live-"));
writeFileSync(path.join(work, "note.txt"), "the secret word is MANGO\n");

const config = {
  ...(await loadConfig()),
  home: mkdtempSync(path.join(tmpdir(), "pan-home-")),
  bridge: false,
};
const pan = new Pan({ config });
const events: PanEvent[] = [];
pan.subscribe((event) => events.push(event));

afterAll(async () => {
  await pan.dispose();
  rmSync(work, { recursive: true, force: true });
  rmSync(config.home, { recursive: true, force: true });
});

async function untilEnded(ids: string[], timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  const ended = () =>
    ids.every((id) =>
      events.some((e) => e.type === "turn" && e.phase === "ended" && e.sessionId === id),
    );
  while (!ended()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await Bun.sleep(200);
  }
}

describe.if(live)("real provider CLIs", () => {
  test("three agents read a file in parallel, then answer a group follow-up", async () => {
    const result = await pan.start({
      agents: [{ profile: "claude" }, { profile: "codex" }, { profile: "agy" }],
      cwd: work,
      text: "Read note.txt and reply with only the secret word.",
      permissions: "auto",
    });
    expect(result.errors).toEqual([]);
    const ids = result.sessions.map((s) => s.id);
    await untilEnded(ids, 150_000);
    for (const id of ids)
      expect((await pan.detail(id)).items.findLast((i) => i.kind === "assistant")).toMatchObject({
        text: expect.stringContaining("MANGO"),
      });
    events.length = 0;
    await pan.send({ ids, text: "Repeat that word in lowercase only." });
    await untilEnded(ids, 120_000);
    for (const id of ids)
      expect((await pan.detail(id)).items.findLast((i) => i.kind === "assistant")).toMatchObject({
        text: expect.stringContaining("mango"),
      });
  }, 300_000);

  test("usage is reported for each provider", async () => {
    const usage = await pan.usage(true);
    for (const source of ["claude", "codex", "agy"])
      expect(usage.find((u) => u.source === source)?.error).toBeNull();
  }, 60_000);

  test("listing finds sessions from every provider", async () => {
    const sessions = await pan.sessions({ limit: 500 });
    expect(new Set(sessions.map((s) => s.provider))).toEqual(new Set(["claude", "codex", "agy"]));
  }, 60_000);
});
