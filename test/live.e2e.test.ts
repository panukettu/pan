import { expect, test } from "bun:test";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";

import { loadConfig } from "../src/core/config.ts";
import { Pan } from "../src/core/pan.ts";
import { tempHome } from "./fake-driver.ts";

const live = process.env["PAN_LIVE"] === "1";
test.if(live)("all three agents read a local file", readFile, 180_000);

async function readFile() {
  using work = mkdtempDisposableSync(tmpdir() + "/pan-live-");
  await Bun.write(work.path + "/note.txt", "the secret word is MANGO\n");
  const config = { ...(await loadConfig()), home: tempHome(), bridge: false };
  const pan = new Pan({ config });
  try {
    const { sessions, errors } = await pan.start({
      agents: [{ profile: "claude" }, { profile: "codex" }, { profile: "agy" }],
      cwd: work.path,
      text: "Read note.txt and reply with only the secret word.",
      permissions: "auto",
      worktree: "none",
    });
    expect(errors).toEqual([]);
    const ids = sessions.map((s) => s.id);
    const { entries } = await pan.wait({ ids, timeoutSec: 150 });
    expect(entries).toHaveLength(3);
    for (const entry of entries) expect(entry.reply).toContain("MANGO");
  } finally {
    await pan.dispose();
  }
}
