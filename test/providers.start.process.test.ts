import { expect, test } from "bun:test";

import type { Pan } from "../src/core/pan.ts";
import { agyDriver } from "../src/providers/agy/index.ts";
import { claudeDriver } from "../src/providers/claude/index.ts";
import { codexDriver } from "../src/providers/codex/index.ts";
import type { PanEvent, ProviderId } from "../src/types.ts";
import { fakeCli, isAlive, panOn, until } from "./fakes/harness.ts";

const drivers = {
  claude: (dir: string) => claudeDriver([dir]),
  codex: (dir: string) => codexDriver({ codexHome: dir }),
  agy: (dir: string) => agyDriver({ summaries: dir + "/summaries.db" }),
};

async function exercise(profile: ProviderId, denial: string) {
  const cli = fakeCli(profile);
  const pan = panOn(drivers[profile](cli.root));
  const events: PanEvent[] = [];
  pan.subscribe((e) => events.push(e));
  try {
    const agents = [{ profile }];
    const { sessions, errors } = await pan.start({ agents, cwd: cli.root, text: "rm build" });
    expect(errors).toEqual([]);
    const { id, nativeId } = sessions[0]!;
    const ids = [id];
    await deny(pan, id, events, denial);
    await pan.interrupt(id);
    expect((await pan.wait({ ids, timeoutSec: 2 })).timedOut).toBeFalse();
    await pan.send({ ids, text: "crash" });
    await until(() => events.some((e) => e.type === "session" && e.session.state === "error"));
    expect((await pan.wait({ ids })).entries).toMatchObject([
      { attached: false, error: expect.stringContaining("17") },
    ]);
    await pan.send({ ids, text: "continue" });
    const resumed = await pan.wait({ ids });
    expect(resumed.entries).toMatchObject([{ reply: "resumed " + nativeId, error: null }]);
    const { items } = await pan.detail(id);
    expect(items[0]).toMatchObject({ kind: "user", text: "rm build" });
  } finally {
    await pan.dispose();
    cli.remove();
  }
  const pids = await Bun.file(cli.root + "/pids").text();
  await until(() => !pids.trim().split("\n").map(Number).some(isAlive));
}

test("each agent honors a denial, stops on interrupt and resumes the same session after a crash", async () => {
  await exercise("claude", "deny");
  await exercise("codex", "decline");
  await exercise("agy", "reject");
}, 15000);

async function deny(pan: Pan, id: string, events: PanEvent[], denial: string) {
  const { prompt } = await until(() => events.find((e) => e.type === "prompt"));
  expect(prompt).toMatchObject({ sessionId: id, kind: "permission", detail: "rm build" });
  const optionId = prompt.options.find((o) => o.kind === "deny")!.id;
  await pan.answer({ sessionId: id, promptId: prompt.id, optionId });
  await until(() => events.filter((e) => e.type === "delta").length >= 2);
  const { items, prompts } = await pan.detail(id);
  expect(prompts).toEqual([]);
  expect(items.filter((i) => i.kind === "tool")).toMatchObject([{ summary: "rm build" }]);
  const replies = items.filter((i) => i.kind === "assistant");
  expect(replies).toMatchObject([{ text: "decision " + denial }]);
}

test("agents that refuse initialization report the failure and leave no running process", async () => {
  for (const profile of ["agy", "codex"] as const) {
    const cli = fakeCli(profile);
    const pan = panOn(drivers[profile](cli.root));
    const pid = cli.root + "/pid";
    const env = { FAKE_INIT: "fail", FAKE_PID_FILE: pid };
    pan.config.profiles.push({ id: "broken", provider: profile, env });
    try {
      const agents = [{ profile: "broken" }];
      const result = await pan.start({ agents, cwd: cli.root, text: "hello" });
      expect(result.sessions).toEqual([]);
      expect(result.errors[0]).toContain("initialize refused");
      expect(isAlive(Number(await Bun.file(pid).text()))).toBeFalse();
    } finally {
      await pan.dispose();
      cli.remove();
    }
  }
});
