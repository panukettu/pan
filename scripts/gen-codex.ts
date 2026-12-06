import { rm } from "node:fs/promises";

const OUT = "src/providers/codex/protocol";

await rm(OUT, { recursive: true, force: true });
const proc = Bun.spawn(["codex", "app-server", "generate-ts", "--out", OUT], {
  stdout: "inherit",
  stderr: "inherit",
});
if ((await proc.exited) !== 0) throw new Error("codex app-server generate-ts failed");
