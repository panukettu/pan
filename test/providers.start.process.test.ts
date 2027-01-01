import { expect, test } from "bun:test";
import path from "node:path";

import { Pan } from "../src/core/pan.ts";
import { agyDriver } from "../src/providers/agy/index.ts";
import { claudeDriver } from "../src/providers/claude/index.ts";
import { codexDriver } from "../src/providers/codex/index.ts";
import { tempHome, testConfig } from "./fake-driver.ts";
import { fakeCli, until } from "./fakes/harness.ts";

test("the first reply from each provider uses its launch model and effort", async () => {
  const home = tempHome();
  const clis = [fakeCli("claude"), fakeCli("codex"), fakeCli("agy")];
  const pan = new Pan({
    config: testConfig(home),
    drivers: {
      claude: claudeDriver([]),
      codex: codexDriver(),
      agy: agyDriver({ summaries: path.join(home, "conversation_summaries.db") }),
    },
  });
  const agents = [
    { profile: "claude", model: "fake-opus", effort: "max" },
    { profile: "codex", model: "gpt-other", effort: "low" },
    { profile: "agy", model: "gemini-other", effort: "low" },
  ];
  try {
    const ended = new Set<string>();
    pan.subscribe((e) => {
      if (e.type === "turn" && e.phase === "ended") ended.add(e.sessionId);
    });
    const { sessions, errors } = await pan.start({ agents, cwd: home, text: "SETTINGS" });
    expect(errors).toEqual([]);
    await until(() => ended.size === agents.length);
    const replies = [];
    for (const { id } of sessions) {
      const { items } = await pan.detail(id);
      replies.push(...items.flatMap((i) => (i.kind === "assistant" ? [i.text] : [])));
    }
    expect(replies).toEqual([
      "fake-opus max default",
      "gpt-other low untrusted workspace-write",
      "gemini-other low default",
    ]);
  } finally {
    await pan.dispose();
    for (const cli of clis.reverse()) cli.remove();
  }
});
